import hashlib
import json
import os
import time
from contextlib import asynccontextmanager
from hmac import compare_digest, new as hmac
from typing import Annotated, Literal
from uuid import UUID

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from starlette.concurrency import run_in_threadpool

from fixtures import start_scenario
from collector_incidents import change_incident, schedule_maintenance
from application_health import application_health, update_objectives
from agent_ingestion import extract, ingest_agent_spans
from agent_registry import change_version, draft_version, observe_identity, register_agent
from agent_runtime import schedule_triage
from network_ingest import Batch, Heartbeat, accept_batch, network_snapshot, store_heartbeat
from independent_application import queue_application_failure
from storage import SERVICE, TENANT, connect, initialize, stable
from workflow import change_job, request_job


@asynccontextmanager
async def lifespan(_):
    initialize()
    yield


app = FastAPI(title="Network Pulse P0", version="0.1.0", lifespan=lifespan)
prefix = "/api/v1/p0"


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SessionInput(Input):
    role: Literal["operator", "approver"]
    password: Annotated[str, Field(min_length=1, max_length=128)]


class ScenarioInput(Input):
    request_id: UUID
    kind: Literal["fixture", "independent application"] = "fixture"


class RecoveryInput(Input):
    scenario_id: UUID
    force_postcheck_failure: bool = False


class HashInput(Input):
    payload_hash: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


Version = Annotated[str, Field(pattern=r"^[0-9]{1,4}\.[0-9]{1,4}$")]


class MaintenanceInput(Input):
    device_id: UUID
    request_id: UUID
    minutes: Annotated[int, Field(ge=1, le=120)]
    reason: Annotated[str, StringConstraints(min_length=1, max_length=200, strip_whitespace=True)]


class AgentVersionInput(Input):
    version: Version
    description: Annotated[str, Field(min_length=1, max_length=200)]


Label = Annotated[str, StringConstraints(min_length=1, max_length=100, strip_whitespace=True)]


class AgentRegistrationInput(AgentVersionInput):
    name: Label
    owner: Label
    runtime: Label
    deployment: Label
    model_provider: Label
    model_name: Label
    risk: Literal["low", "medium", "high"]
    loop_limit: Annotated[int, Field(ge=2, le=30)]


class ObjectiveInput(Input):
    window_minutes: Annotated[int, Field(ge=5, le=60)]
    latency_limit_ms: Annotated[int, Field(ge=50, le=5000)]
    target_percent: Annotated[float, Field(ge=50, le=100)]
    inference_ttl_minutes: Annotated[int, Field(ge=1, le=1440)]
    evidence_window_minutes: Annotated[int, Field(ge=1, le=60)]


class AgentTransitionInput(Input):
    operation: Literal["submit", "activate", "suspend", "retire"]
    expected_status: Literal["draft", "pending approval", "active", "suspended"]
    reason: Annotated[str, Field(min_length=1, max_length=200)]


class AgentIdentityInput(Input):
    event_id: UUID
    agent_id: UUID
    version: Version


def sign(payload):
    return hmac(os.environ["PULSE_SESSION_KEY"].encode(), payload.encode(), hashlib.sha256).hexdigest()


def actor(authorization: Annotated[str | None, Header()] = None):
    if authorization and authorization.startswith("Bearer "):
        token = authorization[7:]
        if compare_digest(token.encode(), os.environ["PULSE_VIEWER_KEY"].encode()):
            return "viewer"
        parts = token.split(".")
        if len(parts) == 3:
            role, expires, signature = parts
            if (role in ("operator", "approver") and expires.isascii() and expires.isdecimal()
                    and len(expires) <= 12 and int(expires) > time.time()
                    and compare_digest(sign(f"{role}.{expires}").encode(), signature.encode())):
                return role
    raise HTTPException(401, "A local demo session is required.")


Actor = Annotated[str, Depends(actor)]


def operator(role):
    if role != "operator":
        raise HTTPException(403, "This action requires the operator role.")


def collector_identity(authorization: Annotated[str | None, Header()] = None):
    expected = f"Bearer {os.environ['PULSE_COLLECTOR_KEY']}"
    if not authorization or not compare_digest(authorization.encode(), expected.encode()):
        raise HTTPException(401, "The local collector identity is required.")


def workload_identity(authorization: Annotated[str | None, Header()] = None):
    expected = f"Bearer {os.environ['PULSE_WORKLOAD_KEY']}"
    if not authorization or not compare_digest(authorization.encode(), expected.encode()):
        raise HTTPException(401, "The local workload identity is required.")


@app.post("/api/v1/internal/agents/observe", dependencies=[Depends(workload_identity)])
def observe_agent(body: AgentIdentityInput):
    with connect() as db:
        return observe_identity(db, body)


@app.post("/api/v1/internal/agents/v1/traces", dependencies=[Depends(workload_identity)])
async def observe_agent_traces(request: Request):
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 65_536:
            raise HTTPException(413, "The trace batch is too large.")
    try:
        batch = list(extract(json.loads(body)))
    except (ValueError, KeyError, AttributeError, TypeError, RecursionError):
        raise HTTPException(422, "Invalid agent OTLP JSON trace batch.") from None
    if len(batch) > 60:
        raise HTTPException(413, "The trace batch has too many agent spans.")
    return await run_in_threadpool(persist_agent_traces, batch)


def persist_agent_traces(batch):
    with connect() as db:
        return ingest_agent_spans(db, batch)

@app.post("/api/v1/internal/network/heartbeat", dependencies=[Depends(collector_identity)])
def network_heartbeat(body: Heartbeat):
    with connect() as db:
        store_heartbeat(db, body)
    return {"status": "ok"}


@app.post("/api/v1/internal/network/observations", dependencies=[Depends(collector_identity)])
def network_observations(body: Batch):
    with connect() as db:
        return accept_batch(db, body)


@app.get(f"{prefix}/network")
def network(_role: Actor):
    with connect() as db:
        return network_snapshot(db)


@app.post(f"{prefix}/maintenance", status_code=201)
def maintain(body: MaintenanceInput, role: Actor):
    operator(role)
    with connect() as db:
        return schedule_maintenance(db, body, role)


@app.post(f"{prefix}/agents/versions", status_code=201)
def create_agent_version(body: AgentVersionInput, role: Actor):
    operator(role)
    with connect() as db:
        return draft_version(db, body)


@app.post(f"{prefix}/agents", status_code=201)
def create_agent(body: AgentRegistrationInput, role: Actor):
    operator(role)
    with connect() as db:
        return register_agent(db, body)


@app.post(f"{prefix}/agents/versions/{{version}}/transition")
def transition_agent_version(version: Version, body: AgentTransitionInput, role: Actor):
    with connect() as db:
        return change_version(db, version, body, role)


@app.post(f"{prefix}/agents/{{agent_id}}/versions", status_code=201)
def create_runtime_version(agent_id: UUID, body: AgentVersionInput, role: Actor):
    operator(role)
    with connect() as db:
        return draft_version(db, body, agent_id)


@app.post(f"{prefix}/agents/{{agent_id}}/versions/{{version}}/transition")
def transition_runtime_version(agent_id: UUID, version: Version, body: AgentTransitionInput, role: Actor):
    with connect() as db:
        return change_version(db, version, body, role, agent_id)


@app.get(f"{prefix}/applications")
def applications(_role: Actor):
    with connect() as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        return application_health(db)


@app.post(f"{prefix}/applications/objective")
def change_objective(body: ObjectiveInput, role: Actor):
    operator(role)
    with connect() as db:
        return update_objectives(db, body, role)


@app.get("/health")
def health():
    with connect() as db:
        db.execute("SELECT 1")
    return {"status": "ok"}


@app.post(f"{prefix}/session")
def session(body: SessionInput):
    expected = os.environ[f"PULSE_{body.role.upper()}_PASSWORD"]
    if not compare_digest(expected.encode(), body.password.encode()):
        raise HTTPException(401, "The demo password is incorrect.")
    payload = f"{body.role}.{int(time.time()) + 14400}"
    return {"role": body.role, "token": f"{payload}.{sign(payload)}"}


@app.get(f"{prefix}/workspace")
def workspace(role: Actor, scenario: UUID | None = None):
    with connect() as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        resources = db.execute(
            "SELECT id,name,kind,site,profile FROM resources WHERE tenant_id=%s ORDER BY name",
            (TENANT,),
        ).fetchall()
        dependencies = db.execute(
            """SELECT source.name AS source, target.name AS target,d.relation,d.provenance,d.confidence,d.verified_at
               FROM dependencies d
               JOIN resources source ON (source.tenant_id,source.id)=(d.tenant_id,d.source_id)
               JOIN resources target ON (target.tenant_id,target.id)=(d.tenant_id,d.target_id)
               WHERE d.tenant_id=%s ORDER BY source.name""", (TENANT,),
        ).fetchall()
        versions = db.execute(
            """SELECT v.*,p.runtime,p.deployment,p.model_provider,p.model_name,p.risk,p.loop_limit
               FROM agent_versions v LEFT JOIN agent_profiles p ON (p.tenant_id,p.agent_id)=(v.tenant_id,v.agent_id)
               WHERE v.tenant_id=%s ORDER BY (p.agent_id IS NOT NULL),v.name,v.version""", (TENANT,),
        ).fetchall()
        agent_audit = db.execute(
            """SELECT agent_id,agent_version,actor,action,reason,at FROM agent_audit
               WHERE tenant_id=%s ORDER BY at DESC LIMIT 12""", (TENANT,),
        ).fetchall()
        agent_alerts = db.execute(
            """SELECT id,agent_id,agent_version,run_id,action,threshold,trace_id,created_at FROM agent_loop_alerts
               WHERE tenant_id=%s ORDER BY created_at DESC LIMIT 12""", (TENANT,),
        ).fetchall()
        recent = db.execute(
            """SELECT s.id,s.created_at,s.source,i.title,i.status,i.resource_id
               FROM scenarios s JOIN incidents i ON (i.tenant_id,i.scenario_id)=(s.tenant_id,s.id)
               WHERE s.tenant_id=%s
               AND (s.source<>'fixture' OR i.resource_id=%s)
               ORDER BY s.created_at DESC,s.id DESC LIMIT 15""",
            (TENANT, stable(SERVICE)),
        ).fetchall()
        workspace = {"role": role, "resources": resources, "dependencies": dependencies, "agents": versions,
                     "agent_audit": agent_audit, "agent_alerts": agent_alerts,
                     "scenarios": recent, "scenario": None}
        if scenario is None and not recent:
            return workspace
        preferred = next((item for item in recent if item["source"] == "collector" and
                          item["resource_id"] == stable(SERVICE) and item["status"] != "resolved"), None)
        scenario = scenario or (preferred or recent[0])["id"]
        current = db.execute(
            """SELECT s.id,s.trace_id,s.created_at,s.source,o.delivered_at,o.attempts,
                      coalesce(o.last_error,p.last_error) AS last_error,
                      p.scenario_id IS NOT NULL AS has_probe,coalesce(p.http_status,a.http_status) AS http_status,p.latency_ms
               FROM scenarios s LEFT JOIN telemetry_outbox o ON (o.tenant_id,o.scenario_id)=(s.tenant_id,s.id)
               LEFT JOIN checkout_probes p ON (p.tenant_id,p.scenario_id)=(s.tenant_id,s.id)
               LEFT JOIN independent_app_probes a ON (a.tenant_id,a.scenario_id)=(s.tenant_id,s.id)
               WHERE s.tenant_id=%s AND s.id=%s""", (TENANT, scenario),
        ).fetchone()
        if not current:
            raise HTTPException(404, "Scenario was not found.")
        incident = stable("checkout-incident", scenario)
        current.update({
            "incident": db.execute("SELECT * FROM incidents WHERE tenant_id=%s AND id=%s", (TENANT, incident)).fetchone(),
            "unrelated": db.execute("SELECT * FROM incidents WHERE tenant_id=%s AND id=%s",
                                    (TENANT, stable("west-incident", scenario))).fetchone(),
            "source_event": db.execute(
                """SELECT c.opened_event_id,c.transition_count,n.observed_at,r.name AS device
                   FROM collector_incidents c JOIN network_observations n
                     ON (n.tenant_id,n.id)=(c.tenant_id,c.opened_event_id)
                   JOIN resources r ON (r.tenant_id,r.id)=(c.tenant_id,c.resource_id)
                   WHERE c.tenant_id=%s AND c.incident_id=%s""", (TENANT, incident),
            ).fetchone(),
            "alarms": db.execute(
                """SELECT a.*,r.name AS resource FROM alarms a JOIN resources r
                   ON (r.tenant_id,r.id)=(a.tenant_id,a.resource_id)
                   JOIN incidents i ON (i.tenant_id,i.id)=(a.tenant_id,a.incident_id)
                   WHERE a.tenant_id=%s AND i.scenario_id=%s ORDER BY a.parent_id NULLS FIRST,r.name""",
                (TENANT, scenario),
            ).fetchall(),
            "audit": db.execute(
                """SELECT actor,action,detail,at FROM audit_events WHERE tenant_id=%s AND incident_id=%s
                   ORDER BY sequence""", (TENANT, incident),
            ).fetchall(),
            "job": db.execute(
                """SELECT * FROM remediations WHERE tenant_id=%s AND incident_id=%s
                   ORDER BY created_at DESC,id DESC LIMIT 1""", (TENANT, incident),
            ).fetchone(),
            "alert_deliveries": db.execute(
                """SELECT id,event_type,destination,status,attempts,last_http_status,last_error,created_at,delivered_at
                   FROM alert_deliveries WHERE tenant_id=%s AND scenario_id=%s ORDER BY created_at""", (TENANT, scenario),
            ).fetchall(),
            **agent_activity(db, scenario),
        })
        workspace["scenario"] = current
        return workspace


def agent_activity(db, scenario):
    job = db.execute(
        """SELECT j.id,j.status,j.created_at,j.completed_at,o.delivered_at,o.last_error FROM agent_jobs j
           LEFT JOIN agent_telemetry_outbox o ON (o.tenant_id,o.id)=(j.tenant_id,j.id)
           WHERE j.tenant_id=%s AND j.scenario_id=%s ORDER BY j.created_at DESC LIMIT 1""", (TENANT, scenario),
    ).fetchone()
    root = db.execute(
        """SELECT * FROM agent_runs WHERE tenant_id=%s AND scenario_id=%s AND parent_run_id IS NULL
           ORDER BY created_at DESC,id DESC LIMIT 1""", (TENANT, scenario),
    ).fetchone()
    if root and root["session_id"]:
        runs = db.execute(
            """SELECT r.*,v.name FROM agent_runs r JOIN agent_versions v
                 ON (v.tenant_id,v.agent_id,v.version)=(r.tenant_id,r.agent_id,r.agent_version)
               WHERE r.tenant_id=%s AND r.session_id=%s ORDER BY r.parent_run_id NULLS FIRST,r.created_at""",
            (TENANT, root["session_id"]),
        ).fetchall()
        calls = db.execute(
            """SELECT c.run_id,c.span_id,c.provider,c.model,c.status,c.duration_ms,c.input_tokens,
                      c.output_tokens,c.price_version,c.estimated_cost_usd,c.at
               FROM agent_model_calls c JOIN agent_runs r ON (r.tenant_id,r.id)=(c.tenant_id,c.run_id)
               WHERE c.tenant_id=%s AND r.session_id=%s ORDER BY c.at""", (TENANT, root["session_id"]),
        ).fetchall()
        for run in runs:
            run["model_calls"] = [call for call in calls if call["run_id"] == run["id"]]
    else:
        runs = [root] if root else []
    return {"agent_run": root, "agent_runs": runs, "agent_job": job}


@app.post(f"{prefix}/incidents/{{scenario}}/triage", status_code=202)
def enqueue_triage(scenario: UUID, body: ScenarioInput, role: Actor):
    operator(role)
    with connect() as db:
        source = db.execute(
            """SELECT o.payloads FROM checkout_probes p JOIN telemetry_outbox o
                 ON (o.tenant_id,o.scenario_id)=(p.tenant_id,p.scenario_id)
               WHERE p.tenant_id=%s AND p.scenario_id=%s AND p.completed_at IS NOT NULL""",
            (TENANT, scenario),
        ).fetchone()
        if not source:
            raise HTTPException(404, "A completed live checkout probe was not found.")
        for entry in source["payloads"].get("traces", {}).get("resourceSpans", []):
            if any(item["key"] == "service.name" and item["value"].get("stringValue") == SERVICE
                   for item in entry["resource"]["attributes"]):
                checkout_span = entry["scopeSpans"][0]["spans"][0]["spanId"]
                if result := schedule_triage(db, scenario, body.request_id, checkout_span):
                    return result
                previous = db.execute(
                    "SELECT id,status FROM agent_jobs WHERE tenant_id=%s AND id=%s AND scenario_id=%s",
                    (TENANT, body.request_id, scenario),
                ).fetchone()
                if previous:
                    return previous
                raise HTTPException(409, "A triage run is already queued or this request ID is in use.")
        raise HTTPException(409, "The checkout trace does not include a service span.")


@app.post(f"{prefix}/incidents/{{scenario}}/{{operation}}")
def update_incident(scenario: UUID, operation: Literal["acknowledge", "investigate", "resolve"], role: Actor):
    operator(role)
    with connect() as db:
        return change_incident(db, scenario, operation, role)


@app.post(f"{prefix}/scenarios", status_code=201)
def create_scenario(body: ScenarioInput, role: Actor):
    operator(role)
    with connect() as db:
        if body.kind == "independent application":
            queue_application_failure(db, body.request_id)
        else:
            start_scenario(db, body.request_id, role)
    return {"id": body.request_id}


@app.post(f"{prefix}/remediations", status_code=201)
def create_recovery(body: RecoveryInput, role: Actor):
    operator(role)
    with connect() as db:
        return request_job(db, body.scenario_id, role, body.force_postcheck_failure)


@app.post(f"{prefix}/remediations/{{job_id}}/approve")
def approve(job_id: UUID, body: HashInput, role: Actor):
    with connect() as db:
        return change_job(db, job_id, role, body.payload_hash, "approve")


@app.post(f"{prefix}/remediations/{{job_id}}/execute", status_code=202)
def execute(job_id: UUID, body: HashInput, role: Actor):
    with connect() as db:
        return change_job(db, job_id, role, body.payload_hash, "execute")


@app.post(f"{prefix}/remediations/{{job_id}}/{{operation}}")
def conclude_recovery(job_id: UUID, operation: Literal["cancel", "escalate"], body: HashInput, role: Actor):
    with connect() as db:
        return change_job(db, job_id, role, body.payload_hash, operation)
