"""Approval and audit for local runtimes and registered telemetry producers."""

from uuid import uuid4

from fastapi import HTTPException

from agent_runtime import DELEGATE_POLICY, POLICY, TOOL
from storage import AGENT, DELEGATE, TENANT, stable

AGENT_ID = stable(AGENT)
REGISTRY = {AGENT_ID: (AGENT, POLICY), stable(DELEGATE): (DELEGATE, DELEGATE_POLICY)}
OBSERVE_POLICY = "p0-observe-only-v1"
TRANSITIONS = {
    "submit": ("operator", ("draft", "suspended"), "pending approval"),
    "activate": ("approver", ("pending approval",), "active"),
    "suspend": ("approver", ("active",), "suspended"),
    "retire": ("approver", ("suspended", "draft", "pending approval"), "retired"),
}


def write_audit(db, event_id, agent, version, actor, action, reason):
    db.execute(
        """INSERT INTO agent_audit (tenant_id,id,agent_id,agent_version,actor,action,reason)
           VALUES (%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
        (TENANT, event_id, agent, version, actor, action, reason),
    )


def registered_agent(db, agent_id):
    if agent_id in REGISTRY:
        name, policy = REGISTRY[agent_id]
        return name, policy, "Demo network operations", [TOOL]
    row = db.execute("SELECT name,owner FROM agent_profiles WHERE tenant_id=%s AND agent_id=%s",
                     (TENANT, agent_id)).fetchone()
    if not row:
        raise HTTPException(404, "Registered agent was not found.")
    return row["name"], OBSERVE_POLICY, row["owner"], []


def register_agent(db, body):
    if body.name in (AGENT, DELEGATE):
        raise HTTPException(409, "The agent name is reserved.")
    agent_id = uuid4()
    accepted = db.execute(
        """INSERT INTO agent_profiles (tenant_id,agent_id,name,owner,runtime,deployment,model_provider,model_name,risk,loop_limit)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING agent_id""",
        (TENANT, agent_id, body.name, body.owner, body.runtime, body.deployment, body.model_provider,
         body.model_name, body.risk, body.loop_limit),
    ).fetchone()
    if not accepted:
        raise HTTPException(409, "This agent name is already registered.")
    return draft_version(db, body, agent_id)


def draft_version(db, request, agent_id=AGENT_ID):
    name, policy, owner, scopes = registered_agent(db, agent_id)
    row = db.execute(
        """INSERT INTO agent_versions
           (tenant_id,agent_id,version,name,owner,status,tool_scopes,policy_version,description)
           VALUES (%s,%s,%s,%s,%s,'draft',%s,%s,%s)
           ON CONFLICT DO NOTHING RETURNING *""",
        (TENANT, agent_id, request.version, name, owner, scopes, policy, request.description),
    ).fetchone()
    if not row:
        raise HTTPException(409, "This agent version already exists.")
    write_audit(db, uuid4(), agent_id, request.version, "operator", "Version drafted", "Registered local runtime.")
    return row


def change_version(db, version, request, actor, agent_id=AGENT_ID):
    _, policy, _, _ = registered_agent(db, agent_id)
    allowed_actor, allowed_states, status = TRANSITIONS[request.operation]
    if actor != allowed_actor:
        raise HTTPException(403, "This transition requires a different demo role.")
    db.execute("SELECT pg_advisory_xact_lock(421711)")
    row = db.execute(
        """SELECT * FROM agent_versions WHERE tenant_id=%s AND agent_id=%s AND version=%s AND policy_version=%s
           FOR UPDATE""", (TENANT, agent_id, version, policy),
    ).fetchone()
    if not row:
        raise HTTPException(404, "Local runtime version was not found.")
    if row["status"] not in allowed_states or row["status"] != request.expected_status:
        raise HTTPException(409, "The registry version changed or this transition is unavailable.")
    if status == "active":
        previous = db.execute(
            """UPDATE agent_versions SET status='suspended'
               WHERE tenant_id=%s AND agent_id=%s AND policy_version=%s AND status='active'
               RETURNING version""", (TENANT, agent_id, policy),
        ).fetchone()
        if previous:
            write_audit(db, uuid4(), agent_id, previous["version"], actor, "Version suspended",
                        f"Replaced by version {version}.")
    row = db.execute(
        """UPDATE agent_versions SET status=%s WHERE tenant_id=%s AND agent_id=%s AND version=%s
           RETURNING *""", (status, TENANT, agent_id, version),
    ).fetchone()
    write_audit(db, uuid4(), agent_id, version, actor, f"Version {status}", request.reason)
    return row


def observe_identity(db, request):
    version = db.execute(
        """SELECT status FROM agent_versions WHERE tenant_id=%s AND agent_id=%s AND version=%s""",
        (TENANT, request.agent_id, request.version),
    ).fetchone()
    if not version or version["status"] != "active":
        outcome = "Unknown agent telemetry" if not version else "Inactive agent telemetry"
        write_audit(db, request.event_id, request.agent_id, request.version, "workload", outcome,
                    "Identity differs from an active registry version.")
        return {"flagged": True, "state": "unknown" if not version else version["status"]}
    return {"flagged": False, "state": "active"}
