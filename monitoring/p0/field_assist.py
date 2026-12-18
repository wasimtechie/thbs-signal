"""Bounded, content-free Field Assist observations for the internal pilot."""

from datetime import datetime, timezone
from time import time
from typing import Annotated, Literal
from uuid import UUID

from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field, field_validator

from checkout_telemetry import attribute, resource, span, span_id
from storage import TENANT

SERVICE = "field-assist-api"
SCOPE = {"name": "signal.field-assist.api"}
Journey = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
Duration = Annotated[int, Field(strict=True, ge=1, le=1_800_000_000)]


class Dependency(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    operation: Literal["postgres.query", "postgres.read", "postgres.write", "client.save"]
    offset_us: Annotated[int, Field(ge=0, le=1_800_000_000)]
    duration_us: Duration
    failed: bool


class Observation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: UUID
    started_ms: int
    duration_us: Duration
    operation: Literal["health", "visit.submit", "visit.list", "visit.open", "report.submit",
                       "session", "sync", "device", "assistant", "dashboard", "api"]
    method: Literal["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"]
    channel: Literal["bearer", "browser", "direct"]
    status: Annotated[int, Field(ge=100, le=599)]
    dependencies: Annotated[list[Dependency], Field(max_length=32)]
    omitted: Annotated[int, Field(ge=0, le=100000)]
    journey: Journey | None = None

    @field_validator("id")
    @classmethod
    def validate_id(cls, value):
        if value.version != 4:
            raise ValueError("Expected a random request ID")
        return value

    @field_validator("started_ms")
    @classmethod
    def validate_time(cls, value):
        if not -2100 <= value / 1000 - time() <= 60:
            raise ValueError("Observation outside the ingestion window")
        return value


def signals(event):
    trace = event.id.hex
    start = event.started_ms * 1_000_000
    end = start + event.duration_us * 1000
    root = span_id()
    failed = event.status >= 400
    fields = {"http.request.method": event.method, "http.response.status_code": event.status,
              "field_assist.operation": event.operation, "field_assist.channel": event.channel,
              "field_assist.omitted_spans": event.omitted}
    spans = []

    def measured(service, name, current, parent, begin, finish, kind, error, **attrs):
        section = span(service, name, trace, current, parent, begin, kind, error, **attrs)
        scope = section["scopeSpans"][0]
        scope["scope"] = SCOPE
        scope["spans"][0]["endTimeUnixNano"] = str(finish)
        spans.append(section)

    measured(SERVICE, f"{event.method} {event.operation}", root, None, start, end, 2, failed, **fields)
    for dep in event.dependencies:
        service = "field-assist-client" if dep.operation == "client.save" else "field-assist-postgres"
        begin = start + dep.offset_us * 1000
        measured(service, dep.operation, span_id(), root, begin, begin + dep.duration_us * 1000, 3, dep.failed)
    log = {"timeUnixNano": str(end), "traceId": trace, "spanId": root,
           "severityNumber": 17 if failed else 9, "severityText": "ERROR" if failed else "INFO",
           "body": {"stringValue": f"{event.method} {event.operation} returned HTTP {event.status}"},
           "attributes": [attribute(key, value) for key, value in fields.items()]}
    dimensions = [attribute("field_assist.operation", event.operation),
                  attribute("http.response.status_class", f"{event.status // 100}xx")]
    metrics = [{"name": "field_assist.http." + name, "unit": unit, "gauge": {"dataPoints": [
        {"timeUnixNano": str(end), "asDouble": value, "attributes": dimensions},
    ]}} for name, unit, value in [("duration", "ms", event.duration_us / 1000), ("failed", "1", float(failed))]]
    return {
        "traces": {"resourceSpans": spans},
        "logs": {"resourceLogs": [{"resource": resource(SERVICE), "scopeLogs": [{"scope": SCOPE, "logRecords": [log]}]}]},
        "metrics": {"resourceMetrics": [{"resource": resource(SERVICE), "scopeMetrics": [{"scope": SCOPE, "metrics": metrics}]}]},
    }


def accept(db, event):
    db_calls = sum(dep.operation.startswith("postgres.") for dep in event.dependencies)
    row = db.execute(
        """INSERT INTO field_assist_requests
           (tenant_id,id,started_at,operation,method,channel,status,duration_us,db_calls,omitted,journey)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
           ON CONFLICT DO NOTHING RETURNING id""",
        (TENANT, event.id, datetime.fromtimestamp(event.started_ms / 1000, timezone.utc),
         event.operation, event.method, event.channel, event.status, event.duration_us,
         db_calls, event.omitted, event.journey),
    ).fetchone()
    if row:
        db.execute("INSERT INTO network_telemetry_outbox (tenant_id,id,payloads) VALUES (%s,%s,%s)",
                   (TENANT, event.id, Jsonb(signals(event))))
    return {"trace_id": event.id.hex}


def journey_summary(events):
    """Derive delivery from this visit's API evidence, independent of arrival order.

    A mobile receipt proves extraction activity only. A later unrelated HTTP
    success cannot confirm submission or repair a failed supervisor read.
    """
    submissions = []
    reads = []
    calls = 0
    for event in events:
        operation = event["operation"]
        if operation == "visit.submit":
            submissions.append(event)
        elif operation == "visit.open":
            reads.append(event)
        elif operation in ("visit.test", "visit.outcome"):
            calls += 1

    # In a millisecond tie, prefer a failure over a success. Only a later
    # successful submit can clear a failed submit for the same journey.
    def order(event):
        return event["started_at"], int(event["outcome"]), event.get("trace_id", "")

    submit = max(submissions, key=order, default=None)
    read = max(reads, key=order, default=None)
    submitted_at = verified_at = None
    state = "pending" if calls and not reads else "unknown"
    if submit:
        status = int(submit["outcome"])
        if 200 <= status < 300:
            state = "accepted"
            submitted_at = submit["started_at"]
            if read and read["started_at"] >= submitted_at:
                read_status = int(read["outcome"])
                if 200 <= read_status < 300:
                    verified_at = read["started_at"]
                    state = "verified"
                elif read_status >= 400:
                    state = "read_failed"
        else:
            state = "submit_failed" if status >= 400 else "unknown"
    return {
        "state": state, "submitted_at": submitted_at, "verified_at": verified_at,
        "attempts": len(submissions), "calls": calls,
        "failures": sum(int(event["outcome"]) >= 400 for event in submissions),
        "submit_trace_id": submit.get("trace_id") if submit else None,
        "read_trace_id": read.get("trace_id") if read else None,
    }


def overview(db, selected=None):
    delivery = db.execute(
        """SELECT count(*) AS pending, count(*) FILTER (WHERE attempts > 0) AS retrying
           FROM network_telemetry_outbox o
           WHERE o.tenant_id=%s AND o.delivered_at IS NULL AND (
             EXISTS (SELECT FROM field_assist_requests r WHERE r.tenant_id=o.tenant_id AND r.id=o.id)
             OR EXISTS (SELECT FROM needle_mobile_calls c WHERE c.tenant_id=o.tenant_id AND c.id=o.id)
           )""", (TENANT,),
    ).fetchone()
    totals = db.execute(
        """SELECT count(*) AS requests, count(*) FILTER (WHERE status >= 400) AS errors,
                  count(*) FILTER (WHERE status >= 500) AS server_errors,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_us / 1000.0) AS p95_ms,
                  count(DISTINCT journey) FILTER (WHERE operation='visit.submit' AND status BETWEEN 200 AND 299) AS visits
           FROM field_assist_requests WHERE tenant_id=%s AND operation <> 'health'
             AND started_at >= now() - interval '15 minutes'""", (TENANT,),
    ).fetchone()
    rows = db.execute(
        """SELECT replace(r.id::text,'-','') AS trace_id, r.operation,r.method,r.channel,r.status,
                  r.duration_us,r.db_calls,r.omitted,r.started_at,o.delivered_at,r.journey
           FROM field_assist_requests r JOIN network_telemetry_outbox o USING(tenant_id,id)
           WHERE r.tenant_id=%s AND r.operation <> 'health' AND r.started_at >= now() - interval '24 hours'
           ORDER BY r.started_at DESC LIMIT 30""", (TENANT,),
    ).fetchall()
    health = db.execute(
        """SELECT replace(r.id::text,'-','') AS trace_id,r.status,r.started_at,r.duration_us,r.db_calls,o.delivered_at,
                  r.started_at >= now() - interval '90 seconds' AS fresh
           FROM field_assist_requests r JOIN network_telemetry_outbox o USING(tenant_id,id)
           WHERE r.tenant_id=%s AND r.operation='health' ORDER BY r.started_at DESC LIMIT 1""", (TENANT,),
    ).fetchone()
    # Select active visits from either source, including extractions that
    # have not reached the submission endpoint. Bound the timeline per visit
    # so a single retry storm cannot hide every other visit or its evidence.
    events = db.execute(
        """WITH activity AS (
             SELECT journey, started_at FROM field_assist_requests
             WHERE tenant_id=%s AND journey IS NOT NULL AND started_at >= now() - interval '24 hours'
             UNION ALL
             SELECT journey, received_at FROM needle_mobile_calls
             WHERE tenant_id=%s AND journey IS NOT NULL AND received_at >= now() - interval '24 hours'
           ), recent AS (
             SELECT journey, max(started_at) AS latest FROM activity
             GROUP BY journey ORDER BY (journey=%s) DESC,latest DESC, journey LIMIT 8
           ), events AS (
             SELECT id,tenant_id,journey,operation,started_at,duration_us,status::text AS outcome,
                    NULL::float AS confidence,NULL::text AS platform
             FROM field_assist_requests WHERE tenant_id=%s AND journey IN (SELECT journey FROM recent)
             UNION ALL
             SELECT id,tenant_id,journey,operation,received_at,duration_us,outcome,confidence,platform
             FROM needle_mobile_calls WHERE tenant_id=%s AND journey IN (SELECT journey FROM recent)
           ), ranked AS (
             SELECT *, row_number() OVER (PARTITION BY journey ORDER BY started_at DESC,id DESC) AS position,
                    row_number() OVER (PARTITION BY journey,operation ORDER BY started_at DESC,outcome DESC,id DESC) AS step,
                    count(*) OVER visit AS event_count,
                    count(*) FILTER (WHERE operation='visit.submit') OVER visit AS attempts,
                    count(*) FILTER (WHERE operation='visit.submit' AND outcome >= '400') OVER visit AS failures,
                    count(*) FILTER (WHERE operation IN ('visit.outcome','visit.test')) OVER visit AS calls
             FROM events WINDOW visit AS (PARTITION BY journey)
           )
           SELECT replace(e.id::text,'-','') AS trace_id, e.journey,e.operation,e.started_at,e.platform,
                  e.duration_us,e.outcome,e.confidence,o.delivered_at,e.event_count,e.attempts,e.failures,e.calls
           FROM ranked e LEFT JOIN network_telemetry_outbox o USING(tenant_id,id)
           JOIN recent r USING(journey)
           WHERE position<=12 OR (step=1 AND operation IN ('visit.submit','visit.open','visit.test','visit.outcome'))
           ORDER BY r.latest DESC,e.journey,e.position""",
        (TENANT, TENANT, selected, TENANT, TENANT),
    ).fetchall()
    grouped = {}
    counts = {}
    for event in events:
        key = event["journey"]
        grouped.setdefault(key, []).append(event)
        counts[key] = {k: event.pop(k) for k in ("event_count", "attempts", "failures", "calls")}
    journeys = {key: {**journey_summary(items), **counts[key]} for key, items in grouped.items()}
    return {"totals": totals, "requests": rows, "health": health, "events": events,
            "journeys": journeys, "delivery": delivery}


# Each bucket is relative to the selected end time, including the entire first and last buckets.
# Aggregate the persisted request receipts rather than averaging sampled latency gauges.
TRAFFIC_WINDOWS = {"15m": (900, 60), "1h": (3600, 60), "6h": (21600, 120),
                   "24h": (86400, 600), "7d": (604800, 3600)}


def traffic(db, window):
    duration, step = TRAFFIC_WINDOWS[window]
    end = int(time() * 1000)
    start = end - duration * 1000
    rows = db.execute("""WITH requests AS (
        SELECT floor((extract(epoch FROM started_at) * 1000 - %s) / %s)::int AS bucket,
               status, duration_us FROM field_assist_requests
        WHERE tenant_id=%s AND operation<>'health'
        AND started_at>=to_timestamp(%s / 1000.0) AND started_at<to_timestamp(%s / 1000.0))
        SELECT bucket, count(*) AS total, count(*) FILTER (WHERE status>=400) AS errors,
               percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_us / 1000.0) AS latency
        FROM requests GROUP BY GROUPING SETS ((bucket), ()) ORDER BY bucket NULLS LAST""",
        (start, step * 1000, TENANT, start, end)).fetchall()

    def rates(row, seconds):
        count = row["total"]
        return {"requests": count / seconds if count else None,
                "errors": 100 * row["errors"] / count if count else None, "latency": row["latency"]}

    summary = rows.pop()
    return {"start": start, "end": end, "step": step, "total": summary["total"],
            "points": [{"time": start + (row["bucket"] + .5) * step * 1000, **rates(row, step)} for row in rows],
            "summary": rates(summary, duration)}
