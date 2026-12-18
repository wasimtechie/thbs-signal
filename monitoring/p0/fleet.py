"""Enrol an approved gateway identity. Neighbours can only supply link evidence."""
from uuid import uuid4
from fastapi import HTTPException
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field

from device_access import gateway, run
from device_policy import DeviceCheck, LAB_ID
from network_lab import DEVICES, utc_now
from storage import TENANT, stable, connect


class Target(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    device: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,47}$")


class Policy(Target):
    enabled: bool
    failures: int = Field(ge=1, le=10)
    successes: int = Field(ge=1, le=10)
    critical: bool


class Probe(Target):
    identity_hash: str
    walk: bool


def reconcile(db, key, info, stamp):
    if not info["partial"]:
        db.execute("UPDATE discovered_links SET present=false WHERE tenant_id=%s AND resource_id=%s", (TENANT,key))
    for peer in info["neighbors"]:
        db.execute("""INSERT INTO discovered_links VALUES (%s,%s,%s,%s,%s,%s,%s,%s,true)
            ON CONFLICT (tenant_id,resource_id,protocol,local_port,peer,remote_port)
            DO UPDATE SET present=true,last_seen=excluded.last_seen""",
            (TENANT,key,peer["protocol"],peer["local_port"],peer["name"],peer["remote_port"],stamp,stamp))
    db.execute("UPDATE monitored_devices SET discovery_at=%s WHERE tenant_id=%s AND resource_id=%s",
               (stamp,TENANT,key))


def configure(body, role):
    name = body.device
    key = stable(name)
    managed = name not in DEVICES
    if not managed and not body.enabled:
        raise HTTPException(422, "The fixed lab fleet is always monitored.")
    info = run(DeviceCheck(device=name, check="discover"), role) if managed and body.enabled else None
    with connect() as db:
        db.execute("SELECT pg_advisory_xact_lock(421710)")
        if managed:
            previous = db.execute("SELECT identity_hash FROM monitored_devices WHERE tenant_id=%s AND resource_id=%s",
                                  (TENANT,key)).fetchone()
            if info:
                if previous and previous["identity_hash"] != info["identity_hash"]:
                    raise HTTPException(409, "Use a new inventory ID for a changed target or interface.")
                origin = "simulator" if name==LAB_ID else "physical"
                profile = {"model": "SNMPv3 appliance", "interface": info.get("interface") or "unknown",
                    "upstream":info.get("upstream"),"system_name": info["name"], "source": "SNMPv3", "environment": origin, "management_address": "Gateway managed"}
                if not previous:
                    row = db.execute("""INSERT INTO resources (tenant_id,id,name,kind,site,profile)
                        VALUES (%s,%s,%s,'network device',%s,%s) ON CONFLICT DO NOTHING RETURNING id""",
                        (TENANT,key,name,"Lab" if name==LAB_ID else "Internal",Jsonb(profile))).fetchone()
                    if not row:
                        raise HTTPException(409,"Reserved device name.")
                db.execute("UPDATE resources SET profile=%s WHERE tenant_id=%s AND id=%s",(Jsonb(profile),TENANT,key))
                db.execute("""INSERT INTO monitored_devices (tenant_id,resource_id,enabled,origin,identity_hash)
                    VALUES (%s,%s,true,%s,%s) ON CONFLICT (tenant_id,resource_id)
                    DO UPDATE SET enabled=true,changed_at=now()""", (TENANT,key,origin,info["identity_hash"]))
                reconcile(db,key,info,utc_now())
            elif previous:
                db.execute("UPDATE monitored_devices SET enabled=false,changed_at=now() WHERE tenant_id=%s AND resource_id=%s",
                           (TENANT,key))
            else:
                raise HTTPException(404,"Device is not enrolled.")
        db.execute("""INSERT INTO poll_policies VALUES (%s,%s,%s,%s,%s)
            ON CONFLICT (tenant_id,resource_id) DO UPDATE SET failures=excluded.failures,
            successes=excluded.successes,critical=excluded.critical""",(TENANT,key,body.failures,body.successes,body.critical))
        db.execute("INSERT INTO monitoring_audit(tenant_id,device,actor,settings) VALUES (%s,%s,%s,%s)",
                   (TENANT,name,role,Jsonb(body.model_dump())))
    return body


def targets():
    with connect() as db:
        return [row["name"] for row in db.execute("""SELECT r.name FROM monitored_devices m
            JOIN resources r ON (m.tenant_id,m.resource_id)=(r.tenant_id,r.id)
            WHERE m.tenant_id=%s AND m.enabled ORDER BY m.discovery_at NULLS FIRST""",(TENANT,))]


def sample(body):
    name = body.device
    key = stable(name)
    with connect() as db:
        config = db.execute("""SELECT identity_hash, discovery_at IS NULL OR discovery_at < now()-interval '5 minutes' AS walk
            FROM monitored_devices WHERE tenant_id=%s AND resource_id=%s AND enabled""",(TENANT,key)).fetchone()
    if not config:
        raise HTTPException(404, "Monitoring is disabled.")
    stamp = utc_now()
    probe = gateway("poll", Probe(device=name, **config))
    info = probe.pop("result", None)
    reading = None
    if info:
        reading = {field:info.get(field) for field in ("uptime_ticks","in_octets","out_octets","in_errors","interface")}
        reading.update(latency_us=round(info["response_ms"]*1000),interface_state=info.get("interface_state","unknown"))
        if config["walk"]:
            with connect() as db:
                reconcile(db,key,info,stamp)
    return {"source":"poll","device":name,"at":stamp.isoformat(),"id":str(uuid4()),
            "reading":reading,"probe":probe}


def links(db, devices, now):
    by_id = {d["id"]: d for d in devices}
    by_name = {}
    for d in devices:
        for alias in {d["name"].casefold(),d["profile"].get("system_name",d["name"]).casefold()}:
            if alias:
                by_name[alias] = None if alias in by_name else d
    result = []
    for row in db.execute("""SELECT * FROM discovered_links WHERE tenant_id=%s ORDER BY protocol,peer,local_port""",(TENANT,)):
        source = by_id.get(row["resource_id"])
        if not source:
            continue
        peer = by_name.get(row["peer"].casefold())
        fresh = row["present"] and (now-row["last_seen"]).total_seconds() <= 420 and source["enabled"]
        result.append({"device":source["name"],"peer":row["peer"],"local":row["local_port"],
                       "remote":row["remote_port"],"protocol":row["protocol"],"first":row["first_seen"],
                       "last":row["last_seen"],"status":"stale" if not fresh else "mapped" if peer else "unmapped"})
        # Require an explicit dependency and current discovery evidence.
        if (fresh and peer and source != peer and source["profile"].get("upstream")==peer["name"]
                and source["origin"]==(peer["origin"] or "simulator")):
            source["upstream"] = peer["name"]
            source["neighbor_fresh"] = True
    return result
