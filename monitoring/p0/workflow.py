import hashlib
import json
from datetime import datetime, timedelta, timezone
from hmac import compare_digest
from uuid import uuid4

from fastapi import HTTPException
from psycopg.types.json import Jsonb

from storage import DEVICE, SERVICE, TENANT, audit, stable

RUNBOOK = "restore-simulated-circuit"
CHECKOUT_RUNBOOK = "enable-sandbox-checkout-fallback"
RUNBOOK_VERSION = "1"
POLICY_VERSION = "p0-sandbox-v1"


def payload_hash(payload):
    return hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def request_job(db, scenario, actor, force_failure):
    incident = stable("checkout-incident", scenario)
    row = db.execute(
        """SELECT i.status,s.source,p.http_status FROM incidents i
           JOIN scenarios s ON (s.tenant_id,s.id)=(i.tenant_id,i.scenario_id)
           LEFT JOIN checkout_probes p ON (p.tenant_id,p.scenario_id)=(i.tenant_id,i.scenario_id)
           WHERE i.tenant_id=%s AND i.id=%s FOR UPDATE OF i""", (TENANT, incident),
    ).fetchone()
    if not row:
        raise HTTPException(404, "Scenario incident was not found.")
    if row["status"] not in ("new", "acknowledged", "investigating"):
        raise HTTPException(409, "This incident is not in an investigable state.")
    if row["source"] == "application":
        raise HTTPException(409, "No recovery runbook is approved for this application.")
    if row["source"] == "collector" and row["http_status"] != 503:
        raise HTTPException(409, "A failed checkout probe is required for this recovery.")
    target, runbook = (SERVICE, CHECKOUT_RUNBOOK) if row["source"] == "collector" else (DEVICE, RUNBOOK)
    payload = {
        "incident_id": str(incident), "target_id": str(stable(target)), "target": target,
        "scope": "local simulation", "runbook": runbook, "runbook_version": RUNBOOK_VERSION,
        "policy_version": POLICY_VERSION, "force_postcheck_failure": force_failure,
    }
    job = db.execute(
        """INSERT INTO remediations (tenant_id,id,incident_id,status,payload,payload_hash,requester,expires_at)
           VALUES (%s,%s,%s,'awaiting approval',%s,%s,%s,%s) RETURNING *""",
        (TENANT, uuid4(), incident, Jsonb(payload), payload_hash(payload), actor,
         datetime.now(timezone.utc) + timedelta(minutes=15)),
    ).fetchone()
    db.execute(
        "UPDATE incidents SET status='awaiting approval', updated_at=now() WHERE tenant_id=%s AND id=%s",
        (TENANT, incident),
    )
    audit(db, incident, actor, "Recovery requested", payload_hash=job["payload_hash"], target=target)
    return job


def reject(db, job, actor, status, message):
    audit(db, job["incident_id"], actor, "Recovery action denied", reason=message)
    db.commit()
    raise HTTPException(status, message)


def allowed_payload(job, source):
    if source not in ("fixture", "collector"):
        return False
    payload = job["payload"]
    target, runbook = (SERVICE, CHECKOUT_RUNBOOK) if source == "collector" else (DEVICE, RUNBOOK)
    return (
        compare_digest(job["payload_hash"], payload_hash(payload))
        and payload == {
            "target_id": str(stable(target)), "target": target, "incident_id": str(job["incident_id"]),
            "scope": "local simulation", "runbook": runbook, "runbook_version": RUNBOOK_VERSION,
            "policy_version": POLICY_VERSION, "force_postcheck_failure": payload.get("force_postcheck_failure"),
        }
        and isinstance(payload.get("force_postcheck_failure"), bool)
    )


def change_job(db, job_id, actor, digest, operation):
    job = db.execute(
        """SELECT j.*,s.source FROM remediations j JOIN incidents i
             ON (i.tenant_id,i.id)=(j.tenant_id,j.incident_id)
           JOIN scenarios s ON (s.tenant_id,s.id)=(i.tenant_id,i.scenario_id)
           WHERE j.tenant_id=%s AND j.id=%s FOR UPDATE OF j""", (TENANT, job_id),
    ).fetchone()
    if not job:
        raise HTTPException(404, "Recovery request was not found.")
    if operation == "approve" and actor == job["requester"]:
        reject(db, job, actor, 403, "The requester cannot approve their own recovery.")
    if actor != ("approver" if operation == "approve" else "operator"):
        reject(db, job, actor, 403, "This action requires a different demo role.")
    if not allowed_payload(job, job["source"]) or not compare_digest(job["payload_hash"], digest):
        reject(db, job, actor, 409, "The approved payload hash does not match the requested scope.")

    if operation in ("cancel", "escalate"):
        state = "cancelled" if operation == "cancel" else "escalated"
        if job["status"] == state:
            return job
        eligible = ("awaiting approval", "approved", "queued") if operation == "cancel" else ("rolled back",)
        if job["status"] not in eligible:
            reject(db, job, actor, 409, "This execution is not eligible for that terminal action.")
        summary = ("The operator cancelled recovery before its effects started." if operation == "cancel" else
                   "The operator escalated the rolled-back recovery for manual review.")
        row = db.execute(
            """UPDATE remediations SET status=%s,result=%s WHERE tenant_id=%s AND id=%s RETURNING *""",
            (state, Jsonb({"summary": summary}), TENANT, job_id),
        ).fetchone()
        db.execute("UPDATE incidents SET status='investigating',updated_at=now() WHERE tenant_id=%s AND id=%s",
                   (TENANT, job["incident_id"]))
        audit(db, job["incident_id"], actor, f"Recovery {state}", detail=summary, payload_hash=digest)
        return row

    now = datetime.now(timezone.utc)
    if job["status"] in ("awaiting approval", "approved") and job["expires_at"] <= now:
        db.execute("UPDATE remediations SET status='expired' WHERE tenant_id=%s AND id=%s", (TENANT, job_id))
        db.execute("UPDATE incidents SET status='investigating',updated_at=now() WHERE tenant_id=%s AND id=%s",
                   (TENANT, job["incident_id"]))
        reject(db, job, actor, 409, "The approval window has expired.")

    if operation == "approve" and job["status"] == "awaiting approval":
        db.execute("UPDATE remediations SET status='approved', approver=%s WHERE tenant_id=%s AND id=%s",
                   (actor, TENANT, job_id))
        audit(db, job["incident_id"], actor, "Exact recovery scope approved", payload_hash=digest)
    elif operation == "execute" and job["status"] == "approved":
        db.execute("UPDATE remediations SET status='queued' WHERE tenant_id=%s AND id=%s", (TENANT, job_id))
        db.execute("UPDATE incidents SET status='remediating', updated_at=now() WHERE tenant_id=%s AND id=%s",
                   (TENANT, job["incident_id"]))
        audit(db, job["incident_id"], actor, "Recovery queued", payload_hash=digest)
    elif operation == "execute" and job["status"] in ("queued", "executing", "succeeded", "rolled back"):
        return job
    else:
        reject(db, job, actor, 409, "The recovery request is not in the required state.")
    return db.execute("SELECT * FROM remediations WHERE tenant_id=%s AND id=%s", (TENANT, job_id)).fetchone()
