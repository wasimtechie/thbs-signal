"""Normalize agent identity and behavior from authenticated OTLP JSON traces."""

import re
from time import time_ns
from types import SimpleNamespace
from uuid import UUID

from psycopg.types.json import Jsonb

from agent_registry import observe_identity, write_audit
from checkout_telemetry import SCOPE, attribute, resource
from storage import TENANT, stable

ACTIONS = {"model.call", "tool.inspect", "tool.repeat", "run.complete"}
VERSION = re.compile(r"[0-9]{1,4}\.[0-9]{1,4}")
TRACE_ID = re.compile(r"[0-9a-f]{32}")
SPAN_ID = re.compile(r"[0-9a-f]{16}")


def fields(values):
    return {entry["key"]: entry["value"]["stringValue"] for entry in values
            if isinstance(entry, dict) and isinstance(entry.get("key"), str) and isinstance(entry.get("value"), dict)
            and isinstance(entry["value"].get("stringValue"), str)}


def extract(payload):
    for entry in payload["resourceSpans"]:
        identity = fields(entry["resource"].get("attributes", []))
        if not identity.get("agent.id"):
            continue
        agent = UUID(identity["agent.id"])
        version = identity["agent.version"]
        if not VERSION.fullmatch(version):
            raise ValueError("Invalid agent version")
        for scope in entry["scopeSpans"]:
            for span in scope["spans"]:
                trace, span_id = span["traceId"], span["spanId"]
                if not TRACE_ID.fullmatch(trace) or not SPAN_ID.fullmatch(span_id) or not int(trace, 16) or not int(span_id, 16):
                    raise ValueError("Invalid OTLP trace identity")
                selected = fields(span.get("attributes", []))
                run = UUID(selected["agent.run.id"]) if "agent.run.id" in selected else None
                action = selected.get("agent.action")
                yield agent, version, run, action if action in ACTIONS else "other", trace, span_id


def report(db, event_id, agent, version, run, action, trace, kind, threshold=None):
    label = "Agent loop threshold reached" if kind == "loop" else "Agent telemetry observed"
    record = {"timeUnixNano": str(time_ns()), "severityNumber": 13, "severityText": "WARN",
              "body": {"stringValue": label},
              "attributes": [attribute("agent.id", agent), attribute("agent.version", version),
                             attribute("agent.action", action), attribute("agent.observation", kind),
                             attribute("agent.run.id", run or "unavailable"),
                             attribute("agent.source.trace_id", trace)]}
    if threshold is not None:
        record["attributes"].append(attribute("agent.loop.threshold", threshold))
    logs = {"resourceLogs": [{"resource": resource("pulse-agent-observer"),
                             "scopeLogs": [{"scope": SCOPE, "logRecords": [record]}]}]}
    db.execute(
        "INSERT INTO network_telemetry_outbox (tenant_id,id,payloads) VALUES (%s,%s,%s) ON CONFLICT DO NOTHING",
        (TENANT, event_id, Jsonb({"logs": logs})),
    )


def count_action(db, agent, version, run, action, trace):
    threshold = db.execute("SELECT loop_limit FROM agent_profiles WHERE tenant_id=%s AND agent_id=%s",
                           (TENANT, agent)).fetchone()
    limit = threshold["loop_limit"] if threshold else 5
    count = db.execute(
        """SELECT count(*) AS total FROM agent_observations WHERE tenant_id=%s AND agent_id=%s
           AND agent_version=%s AND run_id=%s AND action=%s AND identity_state='active'""",
        (TENANT, agent, version, run, action),
    ).fetchone()["total"]
    if count < limit:
        return False
    event_id = stable(f"agent-loop:{agent}:{version}:{action}", run)
    if not db.execute(
        """INSERT INTO agent_loop_alerts (tenant_id,id,agent_id,agent_version,run_id,action,threshold,trace_id)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id""",
        (TENANT, event_id, agent, version, run, action, limit, trace),
    ).fetchone():
        return False
    write_audit(db, event_id, agent, version, "telemetry", "Agent loop alert",
                f"The repeated tool action reached the configured threshold of {limit}.")
    report(db, event_id, agent, version, run, action, trace, "loop", limit)
    return True


def ingest_agent_spans(db, batch):
    db.execute("SELECT pg_advisory_xact_lock(421712)")
    counts = {"accepted": 0, "duplicates": 0, "flagged": 0, "loop_alerts": 0}
    for agent, version, run, action, trace, span in batch:
        event_id = stable(f"agent-observation:{trace}:{span}")
        if db.execute("SELECT 1 FROM agent_observations WHERE tenant_id=%s AND event_id=%s",
                      (TENANT, event_id)).fetchone():
            counts["duplicates"] += 1
            continue
        identity = observe_identity(db, SimpleNamespace(event_id=event_id, agent_id=agent, version=version))
        db.execute(
            """INSERT INTO agent_observations (tenant_id,event_id,agent_id,agent_version,run_id,action,
                                                trace_id,span_id,identity_state)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
            (TENANT, event_id, agent, version, run, action, trace, span, identity["state"]),
        )
        counts["accepted"] += 1
        if identity["flagged"]:
            counts["flagged"] += 1
            report(db, event_id, agent, version, run, action, trace, identity["state"])
        elif run and action.startswith("tool."):
            counts["loop_alerts"] += int(count_action(db, agent, version, run, action, trace))
    return counts
