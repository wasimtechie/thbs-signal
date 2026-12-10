"""Queue and capture an independent synthetic application failure."""

import os

from fastapi import HTTPException
from psycopg.types.json import Jsonb

from checkout_telemetry import post_checkout, span_id
from storage import CATALOGUE, TENANT, audit, connect, stable


def queue_application_failure(db, scenario):
    trace = stable("catalogue-failure", scenario).hex
    accepted = db.execute(
        """INSERT INTO scenarios (tenant_id,id,trace_id,source) VALUES (%s,%s,%s,'application')
           ON CONFLICT DO NOTHING RETURNING id""", (TENANT, scenario, trace),
    ).fetchone()
    if accepted:
        db.execute("INSERT INTO independent_app_probes (tenant_id,scenario_id) VALUES (%s,%s)", (TENANT, scenario))
        incident = stable("checkout-incident", scenario)
        db.execute(
            """INSERT INTO incidents (tenant_id,id,scenario_id,resource_id,title,status,candidate)
               VALUES (%s,%s,%s,%s,'Independent catalogue probe','new',%s)""",
            (TENANT, incident, scenario, stable(CATALOGUE), Jsonb({
                "summary": "Waiting for the independent application probe.",
                "confidence": "Awaiting evidence", "reason": "The sandbox worker has queued the probe.", "path": [],
            })),
        )
    elif not db.execute(
        "SELECT 1 FROM independent_app_probes WHERE tenant_id=%s AND scenario_id=%s", (TENANT, scenario),
    ).fetchone():
        raise HTTPException(409, "This request ID belongs to a different scenario.")


def independent_probe_once():
    with connect() as db:
        probe = db.execute(
            """SELECT p.scenario_id,s.trace_id FROM independent_app_probes p
               JOIN scenarios s ON (s.tenant_id,s.id)=(p.tenant_id,p.scenario_id)
               WHERE p.tenant_id=%s AND p.completed_at IS NULL AND p.next_attempt_at<=now()
               ORDER BY p.created_at LIMIT 1 FOR UPDATE OF p SKIP LOCKED""", (TENANT,),
        ).fetchone()
        if not probe:
            return
        scenario, trace = probe["scenario_id"], probe["trace_id"]
        try:
            status, signal = post_checkout("sandbox-service", "/catalogue/failure", trace, span_id(),
                                           os.environ["PULSE_WORKLOAD_KEY"])
            if status != 503:
                raise ValueError("Unexpected sandbox catalogue result")
        except (OSError, ValueError):
            db.execute(
                """UPDATE independent_app_probes SET next_attempt_at=now()+interval '5 seconds'
                   WHERE tenant_id=%s AND scenario_id=%s""", (TENANT, scenario),
            )
            return
        incident = stable("checkout-incident", scenario)
        db.execute(
            """UPDATE incidents SET title='Independent catalogue failure',candidate=%s,updated_at=now()
               WHERE tenant_id=%s AND id=%s""",
            (Jsonb({
                "summary": "The independent catalogue application returned HTTP 503.",
                "confidence": "Measured application failure",
                "reason": "The trace has no verified network dependency shared with checkout. Timing alone is insufficient.",
                "path": [], "rule_version": "p0-evidence-v2",
            }), TENANT, incident),
        )
        db.execute(
            """UPDATE independent_app_probes SET completed_at=clock_timestamp(),http_status=%s
               WHERE tenant_id=%s AND scenario_id=%s""", (status, TENANT, scenario),
        )
        db.execute("INSERT INTO telemetry_outbox (tenant_id,scenario_id,payloads) VALUES (%s,%s,%s)", (TENANT, scenario,
                    Jsonb({"traces": {"resourceSpans": signal["spans"]}, "logs": {"resourceLogs": [signal["log"]]}})))
        audit(db, incident, "catalogue-probe", "Independent application failure observed", http_status=status,
              trace_id=trace, detail="The failure is recorded separately from the North checkout incident.")
