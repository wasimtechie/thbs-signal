"""Signal-side access to the private device gateway. No device secrets here."""

import json
import os
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4

from fastapi import HTTPException
from psycopg.types.json import Jsonb

from device_policy import COMMANDS, LAB_ID
from storage import TENANT, connect


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


http = build_opener(ProxyHandler({}), NoRedirect())


def gateway(path, body=None):
    token = os.getenv("PULSE_DEVICE_KEY")
    if not token or os.getenv("PULSE_LOCAL_STACK") != "1":
        raise HTTPException(404, "Device access is available only in the local lab.")
    req = Request("http://device-gateway:8120/" + path, data=body.model_dump_json().encode() if body else None,
                  headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        with http.open(req, timeout=9) as response:
            return json.load(response)
    except HTTPError as error:
        if error.code in (403, 404, 409, 429, 502, 503, 504):
            raise HTTPException(error.code, json.load(error)["detail"]) from None
    except (OSError, ValueError):
        pass
    raise HTTPException(503, "The local device gateway is unavailable.")


def snapshot(role):
    report = gateway("inventory")
    if role != "operator":
        report["devices"] = [d for d in report["devices"] if d["device"] == LAB_ID]
    names = [d["device"] for d in report["devices"]]
    with connect() as db:
        settings = db.execute("""SELECT r.name AS device,m.enabled,m.discovery_at,p.failures,p.successes,p.critical
            FROM monitored_devices m JOIN resources r ON (m.tenant_id,m.resource_id)=(r.tenant_id,r.id)
            JOIN poll_policies p ON (p.tenant_id,p.resource_id)=(m.tenant_id,m.resource_id)
            WHERE m.tenant_id=%s AND r.name=ANY(%s)""",(TENANT,names)).fetchall()
        for d in report["devices"]:
            d["monitoring"] = next((s for s in settings if s["device"]==d["device"]), None)
        snapshots = db.execute(
            """SELECT DISTINCT ON (device) device,finished_at,discovery
               FROM device_checks WHERE tenant_id=%s AND device=ANY(%s) AND discovery IS NOT NULL
               ORDER BY device,started_at DESC""", (TENANT, names)).fetchall()
        logs = db.execute(
            """SELECT device,operation,actor,status,started_at,finished_at
               FROM device_checks WHERE tenant_id=%s AND device=ANY(%s)
               ORDER BY started_at DESC LIMIT 20""", (TENANT, names)).fetchall()
    return {**report, "commands": COMMANDS, "snapshots": snapshots, "history": logs, "role": role}


def run(body, role):
    identity = uuid4()
    with connect() as db:
        db.execute("""INSERT INTO device_checks(tenant_id,id,device,operation,actor,status)
                      VALUES (%s,%s,%s,%s,%s,'started')""", (TENANT, identity, body.device, body.check, role))
    result = None
    try:
        result = gateway("check", body)
        return result
    finally:
        evidence = Jsonb(result) if body.check == "discover" and result is not None else None
        with connect() as db:
            db.execute("""UPDATE device_checks SET finished_at=clock_timestamp(),status=%s,discovery=%s
                          WHERE tenant_id=%s AND id=%s""",
                       ("failed" if result is None else "succeeded", evidence, TENANT, identity))
