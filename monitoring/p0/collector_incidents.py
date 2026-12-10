"""Correlate chronological SNMP link transitions against the lab inventory."""

from fastapi import HTTPException
from psycopg.types.json import Jsonb
from datetime import timedelta

from application_health import objectives
from fixtures import dependency_path, ingest_fixture_event
from network_lab import utc_now
from storage import SERVICE, TENANT, audit, stable


def correlate(db, item, device_id, previous_state):
    down = item.interface_state == "down"
    current = db.execute(
        """SELECT c.incident_id, i.scenario_id
           FROM collector_incidents c JOIN incidents i
             ON (i.tenant_id,i.id)=(c.tenant_id,c.incident_id)
           WHERE c.tenant_id=%s AND c.resource_id=%s AND i.status<>'resolved'
           ORDER BY i.created_at DESC LIMIT 1 FOR UPDATE OF i""",
        (TENANT, device_id),
    ).fetchone()
    if not current:
        if not down:
            return
        if db.execute(
            """SELECT 1 FROM device_maintenance WHERE tenant_id=%s AND resource_id=%s
               AND starts_at<=%s AND ends_at>%s LIMIT 1""", (TENANT, device_id, item.at, item.at),
        ).fetchone():
            return
        scenario = stable("collector-scenario", item.id)
        incident = stable("checkout-incident", scenario)
        verified_path = dependency_path(db, SERVICE, item.device)
        window = objectives(db)["evidence_window_minutes"]
        within_window = item.at >= utc_now() - timedelta(minutes=window)
        path = verified_path if within_window else []
        reason = "Verified lab inventory path: " + " → ".join(path) if path else (
            f"The link-down event is outside the configured {window}-minute correlation window."
            if verified_path else "This device has no verified dependency path to checkout.")
        candidate = {
            "summary": f"The collector observed {item.device} go down.",
            "confidence": "Verified inventory path" if path else "Network fault",
            "reason": reason,
            "path": path,
            "rule_version": "p0-evidence-v2",
            "evidence_window_minutes": window,
        }
        db.execute(
            "INSERT INTO scenarios (tenant_id,id,trace_id,source) VALUES (%s,%s,%s,'collector')",
            (TENANT, scenario, stable("checkout-transaction", scenario).hex),
        )
        db.execute(
            """INSERT INTO incidents (tenant_id,id,scenario_id,resource_id,title,status,candidate)
               VALUES (%s,%s,%s,%s,%s,'new',%s)""",
            (TENANT, incident, scenario, stable(SERVICE) if path else device_id,
             "Checkout path degraded in North" if path else f"Link fault on {item.device}", Jsonb(candidate)),
        )
        db.execute(
            """INSERT INTO collector_incidents (tenant_id,resource_id,incident_id,opened_event_id)
               VALUES (%s,%s,%s,%s)""", (TENANT, device_id, incident, item.id),
        )
        db.execute(
            """INSERT INTO alarms
               (tenant_id,id,incident_id,resource_id,fault_type,status,occurrence_count,first_seen,last_seen)
               VALUES (%s,%s,%s,%s,'Interface link down','open',0,%s,%s)""",
            (TENANT, stable("observed-link", scenario), incident, device_id, item.at, item.at),
        )
        if path:
            db.execute("INSERT INTO checkout_probes (tenant_id,scenario_id) VALUES (%s,%s)", (TENANT, scenario))
        current = {"incident_id": incident, "scenario_id": scenario}
        audit(db, incident, "network-collector", "Incident opened from SNMP",
              event_id=str(item.id), device=item.device)

    incident = current["incident_id"]
    alarm = stable("observed-link", current["scenario_id"])
    ingest_fixture_event(db, alarm, item.id, item.at, "fault" if down else "clear", {
        "source": "SNMP collector", "trap_oid": item.trap_oid, "resource": item.device,
    })
    if down:
        db.execute("UPDATE alarms SET status='open' WHERE tenant_id=%s AND id=%s", (TENANT, alarm))
    event_state = "open" if down else "cleared"
    if previous_state != event_state:
        db.execute(
            """UPDATE collector_incidents SET transition_count=transition_count+1
               WHERE tenant_id=%s AND resource_id=%s AND incident_id=%s""", (TENANT, device_id, incident),
        )
        audit(db, incident, "network-collector", "Link down observed" if down else "Matching link-up observed",
              event_id=str(item.id), device=item.device)


def change_incident(db, scenario, operation, actor):
    incident = stable("checkout-incident", scenario)
    row = db.execute(
        """SELECT i.status,i.acknowledged_at,s.source FROM incidents i JOIN scenarios s
             ON (s.tenant_id,s.id)=(i.tenant_id,i.scenario_id)
           WHERE i.tenant_id=%s AND i.id=%s AND s.source IN ('collector','application') FOR UPDATE OF i""",
        (TENANT, incident),
    ).fetchone()
    if not row:
        raise HTTPException(404, "Live sandbox incident was not found.")
    if row["status"] == "resolved":
        return {"status": "resolved"}
    if operation == "acknowledge":
        status = "acknowledged" if row["status"] == "new" else row["status"]
        if not row["acknowledged_at"]:
            db.execute("UPDATE incidents SET acknowledged_at=now(),status=%s,updated_at=now() WHERE tenant_id=%s AND id=%s",
                       (status, TENANT, incident))
            audit(db, incident, actor, "Incident acknowledged")
        return {"status": status, "acknowledged": True}
    if operation == "investigate":
        if row["status"] == "investigating":
            return {"status": "investigating"}
        if row["status"] not in ("new", "acknowledged"):
            raise HTTPException(409, "This incident cannot enter investigation.")
        db.execute("UPDATE incidents SET status='investigating',updated_at=now() WHERE tenant_id=%s AND id=%s",
                   (TENANT, incident))
        audit(db, incident, actor, "Investigation started")
        return {"status": "investigating"}
    if row["source"] == "application":
        raise HTTPException(409, "The independent fault has no successful recovery observation.")
    if row["status"] not in ("acknowledged", "investigating", "recovered") or db.execute(
        "SELECT 1 FROM alarms WHERE tenant_id=%s AND incident_id=%s AND status='open'", (TENANT, incident),
    ).fetchone():
        raise HTTPException(409, "Resolve after the matching link-up and any active recovery job finish.")
    db.execute("UPDATE incidents SET status='resolved',updated_at=now() WHERE tenant_id=%s AND id=%s",
               (TENANT, incident))
    audit(db, incident, actor, "Incident resolved")
    return {"status": "resolved"}


def schedule_maintenance(db, request, actor):
    db.execute("SELECT pg_advisory_xact_lock(421710)")
    device = db.execute(
        "SELECT id FROM resources WHERE tenant_id=%s AND id=%s AND kind<>'application'",
        (TENANT, request.device_id),
    ).fetchone()
    if not device:
        raise HTTPException(404, "Lab device was not found.")
    existing = db.execute(
        "SELECT * FROM device_maintenance WHERE tenant_id=%s AND id=%s", (TENANT, request.request_id),
    ).fetchone()
    if existing:
        duration = (existing["ends_at"] - existing["starts_at"]).total_seconds()
        if (existing["resource_id"] != request.device_id or existing["reason"] != request.reason or
                duration != request.minutes * 60):
            raise HTTPException(409, "This request ID is already in use.")
        return existing
    if db.execute(
        "SELECT 1 FROM device_maintenance WHERE tenant_id=%s AND resource_id=%s AND ends_at>now()",
        (TENANT, request.device_id),
    ).fetchone():
        raise HTTPException(409, "The device already has an active maintenance window.")
    return db.execute(
        """WITH start AS (SELECT clock_timestamp() AS at)
           INSERT INTO device_maintenance (tenant_id,id,resource_id,starts_at,ends_at,created_by,reason)
           SELECT %s,%s,%s,at,at + %s * interval '1 minute',%s,%s FROM start RETURNING *""",
        (TENANT, request.request_id, request.device_id, request.minutes, actor, request.reason),
    ).fetchone()
