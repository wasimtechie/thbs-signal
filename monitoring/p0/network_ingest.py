"""Normalize the lab collector's durable reports and prepare SigNoz exports."""

from datetime import timedelta
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import HTTPException
from psycopg.types.json import Jsonb
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator

from collector_incidents import correlate
from reachability import record_poll
from reliability import on_poll
from network_lab import (
    NOTICES, COLLECTOR_STALE_AFTER, DEVICE_INTERFACES, DEVICES, LINK_DOWN, LINK_UP, POLL_STALE_AFTER, safe_syslog, utc_now,
)
from storage import TENANT, stable

NonNegative = Annotated[int, Field(ge=0)]
Counter = Annotated[int, Field(ge=0, le=2**64 - 1)]


class NetworkInput(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Reading(NetworkInput):
    latency_us: NonNegative | None = None
    upstream: str | None = None
    remote_port: Annotated[str, Field(pattern=r"^port-[0-9]{1,2}$")] | None = None

    @field_validator("upstream")
    @classmethod
    def neighbor(cls, value):
        if value is not None and value not in DEVICES:
            raise ValueError("Unknown simulated neighbour")
        return value

    interface_state: Literal["up", "down", "unknown"]
    interface: str | None = Field(default=None, max_length=64)
    uptime_ticks: Annotated[int, Field(ge=0, le=2**32 - 1)] | None
    in_octets: Counter | None
    out_octets: Counter | None
    in_errors: Annotated[int, Field(ge=0, le=2**32 - 1)] | None


class Position(NetworkInput):
    topic: Literal["signal.events","signal.polls"]
    partition: NonNegative
    offset: NonNegative


class ProbeResult(NetworkInput):
    icmp_status: Literal["reachable","timeout","unavailable"]
    icmp_ms: float | None = Field(default=None, ge=0, le=10000)
    snmp_status: Literal["reachable","timeout","failed"]


class Observation(NetworkInput):
    id: UUID
    device: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,47}$")
    at: AwareDatetime
    position: Position | None = None

    @field_validator("at")
    @classmethod
    def event_time(cls, value):
        if value > utc_now() + timedelta(seconds=30):
            raise ValueError("Future-dated simulator observation")
        return value


class Poll(Observation):
    source: Literal["poll"]
    reading: Reading | None
    probe: ProbeResult | None = None


class Notification(Observation):
    message: Annotated[str, Field(min_length=1, max_length=256)]
    severity: Annotated[int, Field(ge=1, le=24)]


class Trap(Notification):
    source: Literal["trap"]
    trap_oid: str = Field(pattern=r"^[0-9]+(\.[0-9]+)+$",max_length=128)
    interface_state: Literal["up", "down"] | None = Field(default=None,validate_default=True)

    @field_validator("interface_state")
    @classmethod
    def consistent_link_state(cls, value, info):
        expected = {LINK_UP: "up", LINK_DOWN: "down"}.get(info.data.get("trap_oid"))
        if value != expected:
            raise ValueError("Trap OID and link state disagree")
        return value


class Syslog(Notification):
    source: Literal["syslog"]
    facility: Annotated[int, Field(ge=0, le=23)]


class Batch(NetworkInput):
    items: Annotated[list[Annotated[Poll | Trap | Syslog, Field(discriminator="source")]], Field(min_length=1, max_length=60)]


class Heartbeat(NetworkInput):
    transport: Literal["kafka", "direct"] = "direct"
    kafka_acked: NonNegative = 0
    kafka_failures: NonNegative = 0
    icmp_status: Literal["reachable", "waiting", "unresolved", "timeout", "invalid", "unavailable"] = "waiting"
    icmp_ms: Annotated[float, Field(ge=0, allow_inf_nan=False)] | None = None
    last_poll_at: AwareDatetime | None
    last_ack: AwareDatetime | None
    poll_duration_ms: NonNegative | None
    poll_ok: Annotated[int, Field(ge=0, le=len(DEVICES))]
    spool_depth: Annotated[int, Field(ge=0, le=2048)]
    traps_received: NonNegative
    syslog_received: NonNegative
    parse_errors: NonNegative
    spool_dropped: NonNegative


def attr(key, value):
    return {"key": key, "value": {"stringValue": str(value)}}


def metric_payload(item, resource):
    def integer(name, value, unit="1"):
        return {
            "name": f"pulse.network.snmp.{name}", "unit": unit,
            "gauge": {"dataPoints": [{"timeUnixNano": nanos, "asInt": str(value)}]},
        }

    nanos = str(int(item.at.timestamp() * 1000) * 1_000_000)
    reading = item.reading
    metrics = [integer("poll.success", int(reading is not None))]
    if reading:
        if reading.latency_us is not None:
            metrics.append(integer("poll.latency", reading.latency_us, "us"))
        if reading.interface_state != "unknown":
            metrics.append(integer("if.oper_up", int(reading.interface_state == "up")))
        for key, value, unit in (("device.uptime_ticks", reading.uptime_ticks, "1"),
                                 ("if.in_octets", reading.in_octets,"By"),("if.out_octets",reading.out_octets,"By"),
                                 ("if.in_errors",reading.in_errors,"{errors}")):
            if value is not None:
                metrics.append(integer(key,value,unit))
    if item.probe and item.probe.icmp_ms is not None:
        ping = integer("icmp.latency",round(item.probe.icmp_ms*1000),"us")
        ping["name"]="pulse.network.icmp.latency"
        metrics.append(ping)
    return {"resource": resource, "scopeMetrics": [{"scope": {"name": "network-pulse.snmp"}, "metrics": metrics}]}


def log_payload(item, resource, message):
    nanos = str(int(item.at.timestamp() * 1000) * 1_000_000)
    fields = [attr("network.source", item.source), attr("event.id", item.id)]
    if isinstance(item, Trap):
        fields.append(attr("snmp.trap.oid", item.trap_oid))
    else:
        fields.append(attr("syslog.facility", item.facility))
    label = "ERROR" if item.severity >= 17 else "WARN" if item.severity >= 13 else "INFO" if item.severity >= 9 else "DEBUG"
    record = {
        "timeUnixNano": nanos, "severityNumber": item.severity, "severityText": label,
        "body": {"stringValue": message}, "attributes": fields,
    }
    return {"resource": resource, "scopeLogs": [{"scope": {"name": f"network-pulse.{item.source}"},
                                                  "logRecords": [record]}]}


def apply_trap(db, item, device_id):
    previous = db.execute(
        "SELECT state,last_event_at FROM network_link_alarms WHERE tenant_id=%s AND resource_id=%s",
        (TENANT, device_id),
    ).fetchone()
    if previous and item.at <= previous["last_event_at"]:
        return
    state = "open" if item.trap_oid == LINK_DOWN else "cleared"
    occurrence_sql = """INSERT INTO network_link_alarms VALUES (%s,%s,%s,%s,%s,1)
        ON CONFLICT (tenant_id,resource_id) DO UPDATE SET
          state=excluded.state,last_event_id=excluded.last_event_id,last_event_at=excluded.last_event_at,
          occurrence_count=CASE
            WHEN excluded.state='cleared' THEN network_link_alarms.occurrence_count
            WHEN network_link_alarms.state='open' THEN network_link_alarms.occurrence_count+1 ELSE 1 END"""
    db.execute(occurrence_sql, (TENANT, device_id, state, item.id, item.at))
    correlate(db, item, device_id, previous["state"] if previous else None)


def accept_batch(db, batch):
    metrics, logs = [], []
    if any(isinstance(item, (Trap, Poll)) for item in batch.items):
        db.execute("SELECT pg_advisory_xact_lock(421710)")
    for item in sorted(batch.items, key=lambda observation: observation.at):
        device_id = stable(item.device)
        interface = DEVICE_INTERFACES.get(item.device)
        origin = "simulator"
        if item.device not in DEVICES:
            target = db.execute("""SELECT m.origin,r.profile->>'interface' AS interface FROM monitored_devices m
                JOIN resources r ON (m.tenant_id,m.resource_id)=(r.tenant_id,r.id)
                WHERE m.tenant_id=%s AND m.resource_id=%s""",(TENANT,device_id)).fetchone()
            if not target or not isinstance(item,Poll) or not item.probe:
                raise HTTPException(422,"Unregistered observation.")
            interface,origin = target["interface"],target["origin"]
        detail = item.model_dump(mode="json", exclude={"id", "device", "source", "at", "position"},exclude_none=True)
        if isinstance(item,Poll) and not item.reading:
            detail["reading"]=None
        pos = item.position
        if pos and pos.topic != ("signal.polls" if isinstance(item,Poll) else "signal.events"):
            raise HTTPException(422,"Topic mismatch.")
        if isinstance(item, Trap):
            if item.interface_state:
                detail["message"] = f"SNMP link {item.interface_state}"
            else:
                detail["category"],detail["message"] = NOTICES.get(item.trap_oid,("other","Unclassified notification"))
        elif isinstance(item, Syslog):
            detail["message"] = safe_syslog(item.device, item.message)
        accepted = db.execute(
            """INSERT INTO network_observations (tenant_id,id,resource_id,source,observed_at,detail,kafka_topic,kafka_partition,kafka_offset)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id""",
            (TENANT, item.id, device_id, item.source, item.at, Jsonb(detail),pos and pos.topic,pos and pos.partition,pos and pos.offset),
        ).fetchone()
        if not accepted:
            match = db.execute("""SELECT id FROM network_observations WHERE tenant_id=%s AND id=%s AND resource_id=%s
                AND source=%s AND observed_at=%s AND detail=%s AND NOT EXISTS
                (SELECT 1 FROM network_observations WHERE tenant_id=%s AND kafka_topic=%s AND kafka_partition=%s
                AND kafka_offset=%s AND id<>%s)""",
                (TENANT,item.id,device_id,item.source,item.at,Jsonb(detail),TENANT,pos and pos.topic,
                 pos and pos.partition,pos and pos.offset,item.id)).fetchone()
            if not match:
                raise HTTPException(409,"Conflicting observation or Kafka position.")
            continue
        resource = {"attributes": [
            attr("service.name", "pulse-network-collector"), attr("device.name", item.device),
            attr("device.id", device_id), attr("interface.name", interface),
            attr("deployment.environment.name", "p0-sandbox" if origin=="simulator" else "internal"),
        ]}
        if isinstance(item, Poll):
            record_poll(db, item, device_id, notify=on_poll)
            metrics.append(metric_payload(item, resource))
        else:
            if isinstance(item, Trap) and item.interface_state:
                apply_trap(db, item, device_id)
            logs.append(log_payload(item, resource, detail["message"]))
    payloads = {}
    if metrics:
        payloads["metrics"] = {"resourceMetrics": metrics}
    if logs:
        payloads["logs"] = {"resourceLogs": logs}
    if payloads:
        db.execute("INSERT INTO network_telemetry_outbox (tenant_id,id,payloads) VALUES (%s,%s,%s)",
                   (TENANT, uuid4(), Jsonb(payloads)))
    return {"accepted": len(metrics) + len(logs), "duplicates": len(batch.items) - len(metrics) - len(logs)}


def store_heartbeat(db, state):
    db.execute(
        """INSERT INTO network_collector_health VALUES (%s,clock_timestamp(),%s)
           ON CONFLICT (tenant_id) DO UPDATE SET heartbeat_at=excluded.heartbeat_at,state=excluded.state""",
        (TENANT, Jsonb(state.model_dump(mode="json"))),
    )


def network_snapshot(db, managed=False, physical=False):
    latest = db.execute("SELECT * FROM network_collector_health WHERE tenant_id=%s", (TENANT,)).fetchone()
    heartbeat_age = (utc_now() - latest["heartbeat_at"]).total_seconds() if latest else None
    collector = {
        "status": "waiting" if not latest else "online" if heartbeat_age <= COLLECTOR_STALE_AFTER else "stale",
        "heartbeat_at": latest["heartbeat_at"] if latest else None,
        "planned_devices": len(DEVICES),
        **(latest["state"] if latest else {}),
    }
    devices = db.execute(
        """SELECT r.id,r.name,r.kind,r.site,r.profile,
                 p.observed_at AS poll_at,p.detail->'reading' AS reading,p.detail->'probe' AS probe,
                 md.enabled,md.origin,md.discovery_at,
                 s.observed_at AS last_seen,s.detail->'reading' AS last_reading,
                 a.state AS alarm_state,a.occurrence_count,c.scenario_id,m.ends_at AS maintenance_until
           FROM resources r
           LEFT JOIN monitored_devices md ON (md.tenant_id,md.resource_id)=(r.tenant_id,r.id)
           LEFT JOIN LATERAL (
             SELECT ends_at FROM device_maintenance m WHERE m.tenant_id=r.tenant_id AND m.resource_id=r.id
               AND m.starts_at<=now() AND m.ends_at>now() ORDER BY m.ends_at DESC LIMIT 1
           ) m ON true
           LEFT JOIN LATERAL (
             SELECT observed_at,detail FROM network_observations n
             WHERE n.tenant_id=r.tenant_id AND n.resource_id=r.id AND n.source='poll'
             ORDER BY observed_at DESC LIMIT 1
           ) p ON true
           LEFT JOIN LATERAL (
             SELECT observed_at,detail FROM network_observations n
             WHERE n.tenant_id=r.tenant_id AND n.resource_id=r.id AND n.source='poll'
               AND n.detail->'reading' <> 'null'::jsonb
             ORDER BY observed_at DESC LIMIT 1
           ) s ON true
           LEFT JOIN network_link_alarms a ON (a.tenant_id,a.resource_id)=(r.tenant_id,r.id)
           LEFT JOIN LATERAL (
             SELECT i.scenario_id FROM collector_incidents c JOIN incidents i
               ON (i.tenant_id,i.id)=(c.tenant_id,c.incident_id)
             WHERE c.tenant_id=r.tenant_id AND c.resource_id=r.id AND i.status<>'resolved'
             ORDER BY i.created_at DESC LIMIT 1
           ) c ON true
           WHERE r.tenant_id=%s AND r.kind<>'application' AND (md.resource_id IS NULL OR (%s AND (md.origin='simulator' OR %s)))
           ORDER BY r.name""",
        (TENANT,managed,physical),
    ).fetchall()
    now = utc_now()
    for device in devices:
        if device["enabled"] is False:
            device["status"] = "paused"
        elif collector["status"] == "stale" or (device["poll_at"] and
                                               (now - device["poll_at"]).total_seconds() > POLL_STALE_AFTER):
            device["status"] = "stale"
        elif not device["poll_at"]:
            device["status"] = "unknown"
        else:
            device["status"] = "reachable" if device["reading"] else "unreachable"
    events = db.execute(
        """SELECT n.id,r.name AS device,n.source,n.observed_at,n.received_at,n.detail
           FROM network_observations n JOIN resources r ON (r.tenant_id,r.id)=(n.tenant_id,n.resource_id)
           WHERE n.tenant_id=%s AND n.source IN ('trap','syslog')
           ORDER BY n.observed_at DESC LIMIT 30""",
        (TENANT,),
    ).fetchall()
    totals = db.execute(
        """SELECT count(*) FILTER (WHERE source='trap') AS traps,
                  count(*) FILTER (WHERE source='syslog') AS syslog
           FROM network_observations WHERE tenant_id=%s AND source IN ('trap','syslog')""",
        (TENANT,),
    ).fetchone()
    exports = db.execute(
        """SELECT count(*) FILTER (WHERE delivered_at IS NULL) AS pending,
                  max(delivered_at) AS last_exported_at
           FROM network_telemetry_outbox WHERE tenant_id=%s""",
        (TENANT,),
    ).fetchone()
    return {"collector": collector, "devices": devices, "events": events, "totals": totals, "exports": exports}
