"""Signal local incident lifecycle. Store evidence IDs, never visit text or request bodies."""
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from psycopg.types.json import Jsonb

from alert_delivery import SANDBOX_URL, route_hash
from field_assist import journey_summary
from storage import TENANT, stable

PROBE_WAIT = timedelta(seconds=50)
EXPORT_WAIT = timedelta(seconds=90)
TEAM = {"poll": "Network operations", "telemetry": "Monitoring team", "probe": "Monitoring team",
        "visit": "Field Assist support", "availability": "Field Assist support"}


def alert(db, case, phase):
    event_type = "case." + phase
    key = stable(event_type, case["id"])
    stamp = case["opened_at"] if phase == "opened" else case["recovered_at"]
    body = {"schema_version": 1, "event_id": str(key), "incident_id": str(case["id"]),
            "event_type": event_type, "service": "network" if case["kind"] == "poll" else "field-assist",
            "severity": "warning" if phase == "opened" else "info", "owner": case["owner"],
            "summary": case["reason"] if phase == "opened" else case["verification"],
            "environment": "p0-sandbox", "observed_at": stamp.isoformat()}
    db.execute("""INSERT INTO alert_deliveries
        (tenant_id,id,case_id,event_type,destination,route_hash,payload)
        VALUES (%s,%s,%s,%s,'Sandbox webhook',%s,%s) ON CONFLICT DO NOTHING""",
        (TENANT, key, case["id"], event_type, route_hash(SANDBOX_URL), Jsonb(body)))


def open_case(db, kind, scope, at, reason, trace=None, case_id=None):
    case = db.execute("""INSERT INTO reliability_cases
        (tenant_id,id,kind,scope,owner,state,opened_at,reason,first_trace)
        VALUES (%s,%s,%s,%s,%s,'open',%s,%s,%s) ON CONFLICT DO NOTHING RETURNING *""",
        (TENANT, case_id or uuid4(), kind, scope, TEAM[kind], at, reason, trace)).fetchone()
    if case:
        alert(db, case, "opened")


def recover(db, kind, scope, at, verification, trace=None, case_id=None):
    case = db.execute("""UPDATE reliability_cases SET state='recovered', recovered_at=%s,
        verification=%s, final_trace=%s WHERE tenant_id=%s AND kind=%s AND scope=%s
        AND recovered_at IS NULL AND opened_at<=%s AND id=coalesce(%s::uuid,id) RETURNING *""",
        (at, verification, trace, TENANT, kind, scope, at, case_id)).fetchone()
    if case:
        alert(db, case, "recovered")


def on_poll(db, item, incident, opened):
    if opened:
        open_case(db, "poll", item.device, item.at, "Device missed its configured poll threshold.",
                  case_id=incident)
    else:
        recover(db, "poll", item.device, item.at, "Device met its configured consecutive reply threshold.", case_id=incident)


def on_visit(db, event):
    if not event.journey or event.operation not in ("visit.submit", "visit.open"):
        return
    journey = event.journey
    # Process overlapping retries serially. This read follows the ingestion insert in READ COMMITTED.
    db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 1))", (journey,))
    events = db.execute("""SELECT replace(id::text,'-','') AS trace_id,operation,
        started_at,status::text AS outcome FROM field_assist_requests
        WHERE tenant_id=%s AND journey=%s AND operation IN ('visit.submit','visit.open')
        ORDER BY started_at DESC,id DESC""", (TENANT, journey)).fetchall()
    summary = journey_summary(events)
    if summary["state"] in ("submit_failed", "read_failed"):
        operation = "visit.submit" if summary["state"] == "submit_failed" else "visit.open"
        failed = next((row for row in events if row["operation"] == operation and int(row["outcome"]) >= 400), None)
        if failed:
            label = "Visit submission" if operation == "visit.submit" else "Supervisor read"
            open_case(db, "visit", journey, failed["started_at"],
                      f"{label} returned HTTP {failed['outcome']}.", failed["trace_id"])
    if summary["submitted_at"] or summary["state"] == "submit_failed":
        db.execute("""UPDATE reliability_cases SET accepted_at=%s,state=%s
            WHERE tenant_id=%s AND kind='visit' AND scope=%s AND recovered_at IS NULL""",
            (summary["submitted_at"], "open" if summary["state"] in ("read_failed","submit_failed") else "verifying",
             TENANT, journey))
    if summary["state"] == "verified":
        recover(db, "visit", journey, summary["verified_at"],
                "Supervisor opened the submitted visit successfully.", summary["read_trace_id"])


def observe(db, at, ready, duration):
    # Discard repeated or delayed reports. A long monitoring gap breaks both streaks.
    db.execute("SELECT pg_advisory_xact_lock(421719)")
    last = watch(db)
    if last and last["observed_at"] >= at:
        return
    continuous = last and at - last["observed_at"] <= PROBE_WAIT
    successes = (last["successes"] if continuous else 0) + 1 if ready else 0
    failures = (last["failures"] if continuous else 0) + 1 if not ready else 0
    first = (last["first_failure"] if failures > 1 else at) if not ready else None
    db.execute("""INSERT INTO field_watch
        (tenant_id,started_at,observed_at,last_success,first_failure,successes,failures,duration_ms)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT(tenant_id) DO UPDATE SET
        observed_at=excluded.observed_at, last_success=coalesce(excluded.last_success,field_watch.last_success),
        first_failure=excluded.first_failure,successes=excluded.successes, failures=excluded.failures,
        duration_ms=excluded.duration_ms""", (TENANT, at, at, at if ready else None, first, successes, failures, duration))
    if failures >= 2:
        open_case(db, "availability", "api", first, "Two consecutive API and database health checks failed.")
    if successes >= 2:
        recover(db, "availability", "api", at, "Two consecutive API and database checks passed.")
    recover(db, "probe", "watch", at, "The independent health check is reporting again.")


def watch(db):
    return db.execute("SELECT * FROM field_watch WHERE tenant_id=%s", (TENANT,)).fetchone()


def last_export(db):
    row = db.execute("""SELECT r.started_at FROM field_assist_requests r JOIN network_telemetry_outbox o
        USING (tenant_id,id) WHERE r.tenant_id=%s AND r.operation='health' AND o.delivered_at IS NOT NULL
        ORDER BY r.started_at DESC LIMIT 1""", (TENANT,)).fetchone()
    return row and row["started_at"]


def sweep(db, now):
    # Run from the separate local alert worker, even when nobody has Signal open.
    db.execute("SELECT pg_advisory_xact_lock(421719)")
    current = watch(db)
    if not current:
        return
    if now - current["observed_at"] > PROBE_WAIT:
        open_case(db, "probe", "watch", now, "No health check report for over 50 seconds.")
        return
    exported = last_export(db)
    if exported and now - exported <= EXPORT_WAIT:
        recover(db, "telemetry", "health", now, "Fresh Field Assist telemetry reached the local collector.")
    elif current["successes"] >= 2 and now - current["started_at"] > EXPORT_WAIT:
        open_case(db, "telemetry", "health", now, "API reachable but health telemetry is over 90 seconds late.")


def snapshot(db, *, field_only=False, selected=None):
    now = datetime.now(timezone.utc)
    current = watch(db)
    exported = last_export(db)
    state = "unknown"
    if current and now - current["observed_at"] <= PROBE_WAIT:
        state = "reachable" if current["successes"] else ("unreachable" if current["failures"] >= 2 else "checking")
    telemetry = "fresh" if exported and now - exported <= EXPORT_WAIT else "stale" if exported else "unknown"
    cases = db.execute("""SELECT c.id,c.kind,c.state,c.owner,c.reason,c.verification,c.first_trace,c.final_trace,
        c.opened_at,c.acknowledged_at,c.acknowledged_by,c.accepted_at,c.recovered_at,
        CASE WHEN c.kind='visit' THEN c.scope END AS journey,
        CASE WHEN c.kind='poll' THEN c.scope END AS device,
        (SELECT coalesce(json_agg(json_build_object('id',a.id,'phase',split_part(a.event_type,'.',2),
        'status',a.status,'attempts',a.attempts,'delivered_at',a.delivered_at,'error',a.last_error)
        ORDER BY a.created_at),'[]') FROM alert_deliveries a WHERE a.tenant_id=c.tenant_id AND a.case_id=c.id) AS alerts
        FROM reliability_cases c WHERE c.tenant_id=%s AND (NOT %s OR c.kind<>'poll')
        ORDER BY (c.id IS NOT DISTINCT FROM %s::uuid) DESC,(c.recovered_at IS NULL) DESC,c.opened_at DESC
        LIMIT 50""", (TENANT, field_only, selected)).fetchall()
    counts = db.execute("""SELECT count(*) FILTER (WHERE recovered_at IS NULL) AS active,
        count(*) FILTER (WHERE recovered_at IS NULL AND acknowledged_at IS NULL) AS unacknowledged
        FROM reliability_cases WHERE tenant_id=%s AND (NOT %s OR kind<>'poll')""", (TENANT, field_only)).fetchone()
    if current:
        current.pop("tenant_id", None)
    stats = db.execute("""SELECT count(*) FILTER (WHERE started_at >= now()-interval '15 minutes') AS requests,
        max(started_at) FILTER (WHERE operation='visit.open' AND status BETWEEN 200 AND 299 AND
        (SELECT s.status FROM field_assist_requests s WHERE s.tenant_id=r.tenant_id AND s.journey=r.journey
        AND s.operation='visit.submit' AND s.started_at<=r.started_at
        ORDER BY s.started_at DESC,s.status DESC LIMIT 1) BETWEEN 200 AND 299) AS last_verified
        FROM field_assist_requests r WHERE tenant_id=%s AND operation<>'health'
        AND started_at >= now()-interval '24 hours'""", (TENANT,)).fetchone()
    return {"probe": current, "status": state, **stats, "telemetry": telemetry, "last_export": exported,
            "cases": cases, **counts}
