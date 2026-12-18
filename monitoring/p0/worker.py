import json
import logging
import os
import sys
import time
from datetime import datetime, timezone
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen
from uuid import uuid4

from psycopg import sql
from psycopg.types.json import Jsonb

from agent_runtime import schedule_triage, triage_once
from alert_delivery import queue_alert
from application_health import observe_dependencies, objectives
from checkout_telemetry import metric_sample, post_checkout, span_id, unavailable_log
from fixtures import ingest_fixture_event
from independent_application import independent_probe_once
from storage import TENANT, audit, connect, stable
from workflow import CHECKOUT_RUNBOOK, allowed_payload

logger = logging.getLogger("p0-worker")


class NoTelemetryRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


telemetry_http = build_opener(NoTelemetryRedirect())


def send_telemetry(payloads):
    endpoint = os.environ["PULSE_OTLP_URL"].rstrip("/")
    headers = {"Content-Type": "application/json"}
    if os.getenv("PULSE_OTLP_TOKEN"):
        if not endpoint.startswith("https://"):
            raise ValueError("Authenticated telemetry requires HTTPS.")
        headers["Authorization"] = "Bearer " + os.environ["PULSE_OTLP_TOKEN"]
    for signal, payload in payloads.items():
        request = Request(f"{endpoint}/v1/{signal}", data=json.dumps(payload).encode(),
                          headers=headers, method="POST")
        with telemetry_http.open(request, timeout=4) as response:
            data = json.loads(response.read(65_536) or "{}")
            partial = data.get("partialSuccess") or {}
            if any(value not in (0, "0", "", None) for value in partial.values()):
                raise RuntimeError(f"SigNoz partially accepted {signal}.")


def publish_once(table_name, id_name, keep_payload):
    table = sql.Identifier(table_name)
    identity = sql.Identifier(id_name)
    with connect() as db:
        row = db.execute(
            sql.SQL("""SELECT {identity} AS id,payloads,attempts FROM {table}
                       WHERE tenant_id=%s AND delivered_at IS NULL AND next_attempt<=now()
                       ORDER BY next_attempt LIMIT 1 FOR UPDATE SKIP LOCKED""").format(identity=identity, table=table),
            (TENANT,),
        ).fetchone()
        if not row:
            return False
        try:
            send_telemetry(row["payloads"])
        except (OSError, ValueError, RuntimeError):
            db.execute(
                sql.SQL("""UPDATE {table} SET attempts=attempts+1,
                           next_attempt=now() + %s * interval '1 second', last_error='Collector batch failed'
                           WHERE tenant_id=%s AND {identity}=%s""").format(table=table, identity=identity),
                (min(30, 2 ** min(row["attempts"], 5)), TENANT, row["id"]),
            )
        else:
            db.execute(
                sql.SQL("""UPDATE {table} SET attempts=attempts+1, delivered_at=now(), last_error=NULL,
                           payloads=CASE WHEN %s THEN payloads ELSE '{{}}'::jsonb END
                           WHERE tenant_id=%s AND {identity}=%s""").format(table=table, identity=identity),
                (keep_payload, TENANT, row["id"]),
            )
    return True


def probe_once():
    with connect() as db:
        probe = db.execute(
            """SELECT p.*,s.trace_id FROM checkout_probes p JOIN scenarios s
                 ON (s.tenant_id,s.id)=(p.tenant_id,p.scenario_id)
               WHERE p.tenant_id=%s AND p.completed_at IS NULL AND p.next_attempt<=now()
               ORDER BY p.next_attempt LIMIT 1 FOR UPDATE OF p SKIP LOCKED""", (TENANT,),
        ).fetchone()
        if not probe:
            return
        scenario, trace = probe["scenario_id"], probe["trace_id"]
        try:
            status, result = post_checkout("checkout-edge", f"/checkout/{scenario}", trace, span_id(),
                                           os.environ["PULSE_WORKLOAD_KEY"])
        except (OSError, ValueError):
            db.execute(
                """UPDATE checkout_probes SET attempts=attempts+1,last_error='Checkout probe unavailable',
                   next_attempt=now() + %s * interval '1 second' WHERE tenant_id=%s AND scenario_id=%s""",
                (min(30, 2 ** min(probe["attempts"], 5)), TENANT, scenario),
            )
            return
        checkout_span = result["spans"][1]["scopeSpans"][0]["spans"][0]["spanId"]
        schedule_triage(db, scenario, stable("triage-job", scenario), checkout_span)
        settings = objectives(db)
        observe_dependencies(db, result["spans"], trace, settings["inference_ttl_minutes"])
        if status >= 400 or result["duration_ms"] > settings["latency_limit_ms"]:
            queue_alert(db, scenario, "checkout.degraded", datetime.now(timezone.utc))
        db.execute("INSERT INTO telemetry_outbox (tenant_id,scenario_id,payloads) VALUES (%s,%s,%s)",
                   (TENANT, scenario, Jsonb(application_signals(result, status))))
        db.execute(
            """UPDATE checkout_probes SET completed_at=now(),attempts=attempts+1,last_error=NULL,
               http_status=%s,latency_ms=%s,active_requests=%s,concurrency_limit=%s
               WHERE tenant_id=%s AND scenario_id=%s""",
            (status, result["duration_ms"], result["active_requests"], result["concurrency_limit"], TENANT, scenario),
        )
        audit(db, stable("checkout-incident", scenario), "checkout-probe", "Live checkout probe captured",
              detail=f"HTTP {status} in {result['duration_ms']:.1f} ms across the local edge, checkout and PostgreSQL.")


def application_signals(result, status):
    return {
        "traces": {"resourceSpans": result["spans"]},
        "logs": {"resourceLogs": [result["log"]]},
        "metrics": metric_sample(result["duration_ms"], status, result["active_requests"], result["concurrency_limit"]),
    }


def periodic_probe():
    trace = uuid4().hex
    started = time.monotonic()
    try:
        status, result = post_checkout("checkout-edge", "/probe/checkout", trace, span_id(),
                                       os.environ["PULSE_WORKLOAD_KEY"])
    except (OSError, ValueError):
        logger.warning("Scheduled checkout sample unavailable.")
        result = None
        status, active, limit = 0, 0, 0
        duration_ms = (time.monotonic() - started) * 1000
        payloads = {"logs": unavailable_log(), "metrics": metric_sample(duration_ms, status, active, limit)}
    else:
        duration_ms, active, limit = result["duration_ms"], result["active_requests"], result["concurrency_limit"]
        payloads = application_signals(result, status)
    with connect() as db:
        if result:
            observe_dependencies(db, result["spans"], trace, objectives(db)["inference_ttl_minutes"])
        db.execute(
            """INSERT INTO checkout_health_samples
               (tenant_id,id,http_status,latency_ms,active_requests,concurrency_limit,payloads)
               VALUES (%s,%s,%s,%s,%s,%s,%s)""",
            (TENANT, trace, status, duration_ms, active, limit, Jsonb(payloads)),
        )


class PostcheckFailed(Exception):
    pass


def execute_once(job_id=None):
    with connect() as db:
        job = db.execute(
            """SELECT j.*,i.scenario_id,s.source FROM remediations j JOIN incidents i
                 ON (i.tenant_id,i.id)=(j.tenant_id,j.incident_id)
               JOIN scenarios s ON (s.tenant_id,s.id)=(i.tenant_id,i.scenario_id)
               WHERE j.tenant_id=%s AND j.status IN ('queued','executing') AND j.next_attempt_at<=now()
                 AND (%s::uuid IS NULL OR j.id=%s)
               ORDER BY (j.status='executing') DESC,j.created_at LIMIT 1 FOR UPDATE OF j SKIP LOCKED""",
            (TENANT, job_id, job_id),
        ).fetchone()
        if not job:
            return False
        incident = job["incident_id"]
        now = datetime.now(timezone.utc)
        if ((job["status"] == "queued" and job["expires_at"] <= now) or job["approver"] != "approver" or
                not allowed_payload(job, job["source"])):
            db.execute("UPDATE remediations SET status='expired' WHERE tenant_id=%s AND id=%s", (TENANT, job["id"]))
            db.execute("UPDATE incidents SET status='investigating', updated_at=now() WHERE tenant_id=%s AND id=%s",
                       (TENANT, incident))
            audit(db, incident, "sandbox-worker", "Execution rejected", detail="Scope or authorization failed at execution.")
            return True

        if job["payload"]["runbook"] == CHECKOUT_RUNBOOK:
            if job["status"] == "queued":
                db.execute("UPDATE remediations SET status='executing' WHERE tenant_id=%s AND id=%s",
                           (TENANT, job["id"]))
                audit(db, incident, "sandbox-worker", "Precheck completed", detail="Approved checkout scope verified.")
                audit(db, incident, "sandbox-worker", "Sandbox recovery executing", payload_hash=job["payload_hash"])
            else:
                resume_checkout(db, job)
            return True

        alarms = db.execute(
            "SELECT id,status FROM alarms WHERE tenant_id=%s AND incident_id=%s ORDER BY parent_id NULLS FIRST FOR UPDATE",
            (TENANT, incident),
        ).fetchall()
        audit(db, incident, "sandbox-worker", "Precheck completed",
              detail="Captured the synthetic alarm state before applying the fixture change.", alarms=len(alarms))
        audit(db, incident, "sandbox-worker", "Sandbox recovery executing", payload_hash=job["payload_hash"])
        try:
            with db.transaction():
                for alarm in alarms:
                    ingest_fixture_event(db, alarm["id"], stable(str(job["id"]), alarm["id"]), now,
                                         "clear", {"schema_version": 1, "source": "sandbox postcheck"})
                open_alarm = db.execute(
                    "SELECT 1 FROM alarms WHERE tenant_id=%s AND incident_id=%s AND status='open' LIMIT 1",
                    (TENANT, incident),
                ).fetchone()
                if not alarms or open_alarm or job["payload"]["force_postcheck_failure"]:
                    raise PostcheckFailed
        except PostcheckFailed:
            status, incident_status = "rolled back", "investigating"
            message = "Postcheck failed. The synthetic change was rolled back and the original faults remain open."
        else:
            status, incident_status = "succeeded", "recovered"
            message = "Postcheck confirmed the matching synthetic faults cleared. The unrelated West incident remains open."
        audit(db, incident, "sandbox-worker", "Sandbox postcheck finished", outcome=status, detail=message)
        db.execute("UPDATE remediations SET status=%s,result=%s WHERE tenant_id=%s AND id=%s",
                   (status, Jsonb({"summary": message}), TENANT, job["id"]))
        db.execute("UPDATE incidents SET status=%s, updated_at=now() WHERE tenant_id=%s AND id=%s",
                   (incident_status, TENANT, incident))
        return True


def reserve_effect(job):
    request = Request(f"http://sandbox-service:8000/recovery/receipts/{job['id']}", method="PUT",
                      data=json.dumps({"payload_hash": job["payload_hash"]}).encode(), headers={
                          "Authorization": f"Bearer {os.environ['PULSE_RECOVERY_KEY']}",
                          "Content-Type": "application/json",
                      })
    with urlopen(request, timeout=4) as response:
        receipt = json.load(response)
    if receipt.get("receipt_id") != str(job["id"]) or type(receipt.get("replayed")) is not bool:
        raise ValueError("Unexpected sandbox effect receipt")
    return receipt


def resume_checkout(db, job):
    attempts = job["effect_attempts"] + 1
    try:
        receipt = reserve_effect(job)
    except (OSError, ValueError):
        status = "executing" if attempts < 3 else "escalated"
        detail = ("Sandbox receipt unavailable. Retrying the same idempotency key." if status == "executing" else
                  "Sandbox receipt could not be confirmed. Checkout fallback requires manual review.")
        db.execute(
            """UPDATE remediations SET status=%s,effect_attempts=%s,result=%s,
                 next_attempt_at=now()+%s * interval '1 second' WHERE tenant_id=%s AND id=%s""",
            (status, attempts, Jsonb({"summary": detail}), 2 ** attempts, TENANT, job["id"]),
        )
        if status == "escalated":
            db.execute("UPDATE incidents SET status='investigating',updated_at=now() WHERE tenant_id=%s AND id=%s",
                       (TENANT, job["incident_id"]))
        audit(db, job["incident_id"], "sandbox-worker", "Sandbox effect " + status, attempts=attempts, detail=detail)
        return
    db.execute("UPDATE remediations SET effect_attempts=%s WHERE tenant_id=%s AND id=%s",
               (attempts, TENANT, job["id"]))
    audit(db, job["incident_id"], "sandbox-worker", "Sandbox effect confirmed", **receipt)
    recover_checkout(db, job, receipt)


def recover_checkout(db, job, receipt):
    incident, scenario = job["incident_id"], job["scenario_id"]
    try:
        with db.transaction():
            db.execute("INSERT INTO checkout_protection VALUES (%s,%s) ON CONFLICT DO NOTHING",
                       (TENANT, scenario))
            ready = db.execute(
                """SELECT 1 FROM checkout_protection p JOIN checkout_orders o ON o.tenant_id=p.tenant_id
                   WHERE p.tenant_id=%s AND p.scenario_id=%s AND o.reference='P0-001' AND o.state='ready'""",
                (TENANT, scenario),
            ).fetchone()
            if not ready or job["payload"]["force_postcheck_failure"]:
                raise PostcheckFailed
    except PostcheckFailed:
        status, incident_status = "rolled back", "investigating"
        message = "The checkout fallback failed its postcheck and the change was rolled back."
    else:
        status, incident_status = "succeeded", "recovered"
        message = "The checkout fallback passed its data postcheck. The physical-link alarm follows the collector."
        if db.execute(
            "SELECT 1 FROM alert_deliveries WHERE tenant_id=%s AND scenario_id=%s AND event_type='checkout.degraded'",
            (TENANT, scenario),
        ).fetchone():
            queue_alert(db, scenario, "checkout.recovered", datetime.now(timezone.utc))
    db.execute("UPDATE remediations SET status=%s,result=%s WHERE tenant_id=%s AND id=%s",
               (status, Jsonb({"summary": message, **receipt}), TENANT, job["id"]))
    db.execute("UPDATE incidents SET status=%s,updated_at=now() WHERE tenant_id=%s AND id=%s",
               (incident_status, TENANT, incident))
    audit(db, incident, "sandbox-worker", "Sandbox postcheck finished", outcome=status, detail=message)


def operational_worker():
    next_probe = 0
    while True:
        try:
            execute_once()
            probe_once()
            independent_probe_once()
            if time.monotonic() >= next_probe:
                next_probe = time.monotonic() + 15
                periodic_probe()
            publish_once("telemetry_outbox", "scenario_id", keep_payload=True)
            for _ in range(12):
                if not publish_once("network_telemetry_outbox", "id", keep_payload=False):
                    break
            publish_once("checkout_health_samples", "id", keep_payload=False)
        except Exception:
            logger.exception("The local worker will retry pending jobs.")
        time.sleep(1)


def agent_worker():
    while True:
        try:
            with urlopen("http://model:8080/health", timeout=2):
                pass
            break
        except OSError:
            time.sleep(2)
    while True:
        try:
            triage_once()
            publish_once("agent_telemetry_outbox", "id", keep_payload=False)
        except Exception:
            logger.exception("The model triage worker will retry pending work.")
        time.sleep(1)


def telemetry_worker():
    while True:
        try:
            if not publish_once("network_telemetry_outbox", "id", keep_payload=False):
                time.sleep(0.5)
        except Exception:
            logger.error("Telemetry delivery unavailable. Retrying.")
            time.sleep(2)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    if sys.argv[1:] == ["telemetry"]:
        telemetry_worker()
    elif sys.argv[1:] == ["agents"]:
        agent_worker()
    else:
        operational_worker()
