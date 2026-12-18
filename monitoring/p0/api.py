from datetime import datetime, timezone
import hashlib
import json
import os
import time
from contextlib import asynccontextmanager
from hmac import compare_digest, new as hmac
from typing import Annotated, Literal
from uuid import UUID

from fastapi import Depends, FastAPI, Header, HTTPException, Path, Request
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.responses import Response

from fixtures import start_scenario
from collector_incidents import change_incident, schedule_maintenance
from application_health import application_health, update_objectives
from agent_ingestion import extract, ingest_agent_spans
from agent_monitor import monitor_snapshot, session_runs
from agent_registry import change_version, draft_version, observe_identity, register_agent
from agent_runtime import schedule_triage
from knowledge import MAX_DATASET_BYTES, list_datasets, parse_dataset, set_dataset_enabled, store_dataset
import needle_mobile
import field_assist
import reliability
import needle_training
import network_copilot
import fleet
import observation_history
import platform_health
import scrape_status
import device_access
from device_policy import DeviceCheck
from network_lab import DEVICES, utc_now
from network_operations import WINDOWS, operations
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
internal_pilot = os.getenv("PULSE_INTERNAL_PILOT") == "1"


@app.middleware("http")
async def observe_api(request: Request, call_next):
    started = time.monotonic()
    response = None
    try:
        response = await call_next(request)
        return response
    finally:
        if not internal_pilot and request.url.path not in ("/health", "/metrics"):
            platform_health.observe(started, response.status_code if response is not None else 500)

if internal_pilot:
    if not all(os.getenv(key) for key in ("PULSE_DATABASE_URL", "PULSE_VIEWER_KEY", "PULSE_FIELD_ASSIST_TOKEN")):
        raise RuntimeError("The internal pilot requires database, viewer and ingestion credentials.")

    @app.middleware("http")
    async def pilot_routes(request: Request, call_next):
        path = request.url.path
        read = request.method == "GET" and (path == "/health" or path == prefix + "/field-assist"
                                            or path.startswith(prefix + "/field-assist/needle"))
        ingest = request.method == "POST" and path in (
            "/api/v1/internal/field-assist/requests", "/api/v1/internal/field-assist/needle")
        if not (read or ingest):
            return Response(status_code=404)
        return await call_next(request)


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


class DatasetUpload(Input):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
    filename: Annotated[str, Field(min_length=1, max_length=160)]
    content: Annotated[str, Field(max_length=MAX_DATASET_BYTES)]


class DatasetAvailability(Input):
    enabled: Annotated[bool, Field(strict=True)]


def sign(payload):
    return hmac(os.environ["PULSE_SESSION_KEY"].encode(), payload.encode(), hashlib.sha256).hexdigest()


def actor(authorization: Annotated[str | None, Header()] = None):
    if authorization and authorization.startswith("Bearer "):
        token = authorization[7:]
        if compare_digest(token.encode(), os.environ["PULSE_VIEWER_KEY"].encode()):
            return "viewer"
        parts = token.split(".")
        if not internal_pilot and len(parts) == 3:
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


def needle_worker_identity(authorization: Annotated[str | None, Header()] = None):
    expected = "Bearer " + sign("needle-worker-v1")
    if not authorization or not compare_digest(authorization.encode(), expected.encode()):
        raise HTTPException(401, "The local Needle worker identity is required.")


def field_assist_identity(request: Request, authorization: Annotated[str | None, Header()] = None):
    token = os.getenv("PULSE_FIELD_ASSIST_TOKEN") or sign("field-assist-api-v1")
    provided = (authorization or "").encode()
    if compare_digest(provided, f"Bearer {token}".encode()):
        return "server"
    if (request.url.path.endswith("/needle") and os.getenv("PULSE_INTERNAL_PILOT") != "1"
            and compare_digest(provided, ("Bearer " + sign("field-assist-needle-mobile-v1")).encode())):
        return "simulator"
    raise HTTPException(401, "The Field Assist telemetry identity is required.")


async def read_observation(request, schema, limit):
    payload = bytearray()
    async for chunk in request.stream():
        if len(payload) + len(chunk) > limit:
            raise HTTPException(413, "The telemetry payload is too large.")
        payload.extend(chunk)
    try:
        return schema.model_validate_json(payload)
    except ValidationError:
        raise HTTPException(422, "Invalid Field Assist telemetry.") from None


@app.post("/api/v1/internal/field-assist/needle", status_code=202)
async def observe_mobile_needle(request: Request, source: Annotated[str, Depends(field_assist_identity)]):
    event = await read_observation(request, needle_mobile.MobileCall, needle_mobile.MAX_CALL_BYTES)
    if source != "simulator" and (event.details is not None or event.platform == "macos-test"):
        raise HTTPException(422, "The shared pilot accepts metadata only.")
    return await run_in_threadpool(persist_observation, needle_mobile.accept, event)


@app.post("/api/v1/internal/field-assist/requests", status_code=202, dependencies=[Depends(field_assist_identity)])
async def observe_field_request(request: Request):
    event = await read_observation(request, field_assist.Observation, 8192)
    return await run_in_threadpool(persist_observation, field_assist.accept, event)


def persist_observation(accept, event):
    with connect() as db:
        result = accept(db, event)
        if not internal_pilot and accept is field_assist.accept:
            reliability.on_visit(db, event)
        return result


@app.get(f"{prefix}/field-assist")
def field_assist_monitor(_role: Actor, case: UUID | None = None, journey: field_assist.Journey | None = None):
    with connect() as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        data = field_assist.overview(db, journey)
        if not internal_pilot:
            data["reliability"] = reliability.snapshot(db, field_only=True, selected=case)
            data["role"] = _role
        return data


class ProbeReport(Input):
    ready: Annotated[bool, Field(strict=True)]
    at: Annotated[int, Field(strict=True, ge=1)]
    duration_ms: Annotated[int, Field(strict=True, ge=0, le=60000)]


@app.post("/api/v1/internal/field-assist/probe", status_code=202)
def field_probe(body: ProbeReport, authorization: Annotated[str | None, Header()] = None):
    if not compare_digest((authorization or "").encode(), ("Bearer " + sign("field-probe-v1")).encode()):
        raise HTTPException(401, "A local probe identity is required.")
    if abs(body.at - int(time.time() * 1000)) > 15000:
        raise HTTPException(422, "Probe timestamp is outside the reporting interval.")
    with connect() as db:
        reliability.observe(db, datetime.fromtimestamp(body.at / 1000, timezone.utc), body.ready, body.duration_ms)
    return {"accepted": True}


@app.get(f"{prefix}/reliability")
def inbox(role: Actor, case: UUID | None = None, window: Literal['15m','1h','6h','24h','7d'] | None = None):
    with connect() as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        result = {"role": role, "reliability": reliability.snapshot(db, selected=case)}
        if window:
            result["traffic"] = field_assist.traffic(db, window)
        return result


@app.post(f"{prefix}/field-assist/cases/{{case_id}}/acknowledge")
@app.post(f"{prefix}/reliability/cases/{{case_id}}/acknowledge")
def acknowledge_case(case_id: UUID, role: Actor, request: Request):
    operator(role)
    with connect() as db:
        result = db.execute("""UPDATE reliability_cases SET acknowledged_at=coalesce(acknowledged_at,now()),
            acknowledged_by=coalesce(acknowledged_by,%s) WHERE tenant_id=%s AND id=%s AND recovered_at IS NULL
            AND (NOT %s OR kind<>'poll') RETURNING id,acknowledged_at""",
            (role,TENANT,case_id,"/field-assist/" in request.url.path)).fetchone()
        if not result:
            raise HTTPException(409, "The case is no longer active or was not found.")
        return result


@app.post("/api/v1/internal/needle/claim", dependencies=[Depends(needle_worker_identity)])
def claim_needle_run():
    with connect() as db:
        return needle_training.claim(db)


@app.post("/api/v1/internal/needle/{run}/finish", dependencies=[Depends(needle_worker_identity)])
def finish_needle_run(run: UUID, body: needle_training.FinishInput):
    with connect() as db:
        return needle_training.finish(db, run, body)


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


@app.post("/api/v1/internal/network/targets", dependencies=[Depends(collector_identity)])
def scheduled_targets():
    return fleet.targets()


@app.post("/api/v1/internal/network/sample", dependencies=[Depends(collector_identity)])
def scheduled_sample(body: fleet.Target):
    return fleet.sample(body)


@app.post(f"{prefix}/monitoring")
def configure_monitoring(body: fleet.Policy, role: Actor):
    operator(role)
    return fleet.configure(body, role)


@app.get(f"{prefix}/network")
def network(_role: Actor):
    with connect() as db:
        return network_snapshot(db)


@app.get(f"{prefix}/operations")
def network_report(_role: Actor, minutes: int = 30, device: str | None = None,
                   replay: AwareDatetime | None = None,
                   view: Literal["overview", "performance", "events", "changes", "alarms", "causes",
                                 "incidents", "devices", "topology"] | None = None):
    if minutes not in WINDOWS:
        raise HTTPException(422, "Select a supported window and a lab device.")
    if replay is not None and (view != "incidents" or device not in DEVICES or
                               not 0 <= (utc_now() - replay).total_seconds() <= 31 * 86400):
        raise HTTPException(422, "Select a simulator fault from the last 31 days.")
    with connect() as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        result = operations(db, minutes, device, view=view, physical=_role=="operator", replay=replay)
        if device and replay is None and not any(r["name"]==device for r in result.get("devices", ())):
            raise HTTPException(422,"Select a monitored device.")
        return result


@app.get(f"{prefix}/history")
def network_history(role: Actor, query: observation_history.History = Depends()):
    return observation_history.read(query,role)


@app.get(f"{prefix}/device-access")
def device_inventory(role: Actor):
    return device_access.snapshot(role)


@app.post(f"{prefix}/device-access")
def device_check(body: DeviceCheck, role: Actor):
    operator(role)
    return device_access.run(body, role)


@app.get(f"{prefix}/platform")
def platform(_role: Actor):
    streams = scrape_status.read()
    with connect() as db:
        sizes = db.execute("""SELECT datname AS name,pg_database_size(datname) AS bytes FROM pg_database
            WHERE datallowconn AND NOT datistemplate AND has_database_privilege(datname,'CONNECT') ORDER BY datname""").fetchall()
        return {"stream": streams, "databases": sizes, **platform_health.current(db), **{k: v for k, v in network_snapshot(db).items()
                                                if k in ("collector", "exports")}}


@app.get("/metrics")
def platform_metrics(authorization: Annotated[str | None, Header()] = None):
    metrics_key = os.getenv("PULSE_METRICS_KEY")
    if not metrics_key or not compare_digest((authorization or "").encode(), ("Bearer " + metrics_key).encode()):
        actor(authorization)
    with connect() as db:
        return Response(platform_health.prometheus(platform_health.current(db)),
                        media_type="text/plain; version=0.0.4")


class CopilotQuestion(Input):
    question: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=280)]
    minutes: int = 30


@app.post(f"{prefix}/copilot")
def advisory(body: CopilotQuestion, _role: Actor):
    if body.minutes not in WINDOWS or len(body.question.encode()) > 512:
        raise HTTPException(422, "Choose a supported window and keep the question under 512 bytes.")
    return network_copilot.ask(body.question, body.minutes, physical=_role=="operator")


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


@app.get("/ready")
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


@app.get(f"{prefix}/agent-monitor")
def agent_monitor(role: Actor):
    with connect() as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        return monitor_snapshot(db)


@app.get(f"{prefix}/field-assist/needle")
def field_assist_needle_monitor(role: Actor):
    with connect() as db:
        if internal_pilot:
            return {"calls": needle_mobile.recent(db)}
        return {"calls": needle_mobile.recent(db), "needle": needle_training.snapshot(db)}


@app.get(f"{prefix}/field-assist/needle/{{trace_id}}")
def field_assist_needle_trace(trace_id: Annotated[str, Path(pattern=r"^[0-9a-f]{32}$")], role: Actor):
    with connect() as db:
        call = needle_mobile.trace_details(db, UUID(trace_id))
    if call is None:
        raise HTTPException(404, "The linked Field Assist call was not found.")
    if internal_pilot:
        return {"confidence": call["confidence"], "details": None}
    return call


@app.get(f"{prefix}/knowledge")
def knowledge_datasets(role: Actor):
    with connect() as db:
        return {"role": role, "datasets": list_datasets(db), "needle": needle_training.snapshot(db)}


@app.post(f"{prefix}/knowledge", status_code=201)
async def upload_dataset(request: Request, role: Actor):
    operator(role)
    body = await read_dataset_upload(request)
    return await run_in_threadpool(import_dataset, body)


async def read_dataset_upload(request):
    payload = bytearray()
    async for chunk in request.stream():
        if len(payload) + len(chunk) > 6 * MAX_DATASET_BYTES + 4096:
            raise HTTPException(413, "The dataset upload is too large.")
        payload.extend(chunk)
    try:
        body = DatasetUpload.model_validate_json(payload)
    except ValidationError:
        raise HTTPException(422, "Provide a dataset name, filename and contents.") from None
    if any(ord(char) < 32 for char in body.name + body.filename) or "/" in body.filename or "\\" in body.filename:
        raise HTTPException(422, "Provide a valid dataset name and filename.")
    return body


def import_dataset(body):
    entries = parse_dataset(body.filename, body.content)
    with connect() as db:
        return store_dataset(db, body.name, body.filename, entries)


@app.post(f"{prefix}/knowledge/{{dataset}}/availability")
def dataset_availability(dataset: UUID, body: DatasetAvailability, role: Actor):
    operator(role)
    with connect() as db:
        return set_dataset_enabled(db, dataset, body.enabled)


@app.post(f"{prefix}/knowledge/needle", status_code=201)
async def upload_needle_dataset(request: Request, role: Actor):
    operator(role)
    body = await read_dataset_upload(request)
    return await run_in_threadpool(import_needle_dataset, body)


def import_needle_dataset(body):
    with connect() as db:
        return needle_training.upload(db, body.name, body.filename, body.content)


@app.post(f"{prefix}/knowledge/needle/{{dataset}}/train", status_code=202)
def queue_needle_training(dataset: UUID, role: Actor):
    operator(role)
    with connect() as db:
        return needle_training.queue(db, dataset)


@app.get(f"{prefix}/workspace")
def workspace(role: Actor, scenario: UUID | None = None):
    with connect() as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        resources = db.execute(
            "SELECT id,name,kind,site,profile FROM resources WHERE tenant_id=%s AND kind<>'network device' ORDER BY name",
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
           AND session_id IS NOT DISTINCT FROM %s::uuid
           ORDER BY created_at DESC,id DESC LIMIT 1""", (TENANT, scenario, job["id"] if job else None),
    ).fetchone()
    if root and root["session_id"]:
        runs = session_runs(db, [root["session_id"]])[root["session_id"]]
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
