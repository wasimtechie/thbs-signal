"""Protocol gateway for approved seeds. No shell, arbitrary target or subnet endpoint."""

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
from threading import Timer
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path
from time import monotonic

import paramiko
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator
from pysnmp.hlapi.v3arch import asyncio as snmp
from pysnmp.proto.rfc1905 import EndOfMibView, NoSuchInstance, NoSuchObject

from appliance_protocol import IF_FIELDS, REMOTE, echo
from device_policy import CDP_DEVICE, COMMANDS, DeviceCheck, IF_COUNT, LAB_ID, LLDP_NAME, SYS_NAME, SYS_OBJECT, UPTIME

ROOT = Path("/inventory")
ENABLED = os.getenv("PULSE_PHYSICAL_ENABLED") == "1"
PRIVATE = [IPv4Network(prefix) for prefix in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")]
MISSING = (EndOfMibView, NoSuchInstance, NoSuchObject)
KEY = os.environ["PULSE_DEVICE_KEY"]
logging.getLogger("paramiko").setLevel(logging.CRITICAL)


class SSH(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    username: str = Field(pattern=r"^[a-zA-Z0-9_.@-]{1,64}$")
    port: int = Field(default=22, ge=1, le=65535)
    host_key: str = Field(min_length=32, max_length=2048)
    key_file: str = Field(pattern=r"^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,80}$")


class Seed(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,47}$")
    address: str
    upstream: str | None = Field(default=None,pattern=r"^[a-z0-9][a-z0-9-]{0,47}$")
    interface_index: int = Field(default=1, ge=1, le=2147483647)
    snmp_port: int = Field(default=161, ge=1, le=65535)
    user: str = Field(pattern=r"^[a-zA-Z0-9_.@-]{1,32}$")
    auth_file: str = Field(pattern=r"^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,80}$")
    priv_file: str = Field(pattern=r"^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,80}$")
    ssh: SSH | None = None

    @field_validator("address")
    @classmethod
    def private_unicast(cls, value):
        ip = IPv4Address(value)
        if not any(ip in net and ip not in (net.network_address, net.broadcast_address) for net in PRIVATE):
            raise ValueError("Expected a private device address")
        return str(ip)


def seeds():
    # No network access on load. Changes to the list apply on the next request.
    targets = {LAB_ID: Seed.model_construct(id=LAB_ID, address="lab-appliance", upstream="north-aggregation-01", snmp_port=1161, user="observer",
               ssh=SSH(username="observer", port=2222, host_key=Path("/lab/host.pub").read_text(), key_file="viewer"))}
    if ENABLED:
        path = ROOT / "inventory.json"
        if path.is_symlink() or path.stat().st_size > 131072:
            raise ValueError("Invalid inventory")
        entries = json.loads(path.read_text())
        if not isinstance(entries, list) or len(entries) > 64:
            raise ValueError("Expected an inventory of up to 64 devices")
        for entry in entries:
            seed = Seed.model_validate(entry)
            if seed.id in targets or any(t.address == seed.address for t in targets.values()):
                raise ValueError("Duplicate inventory entry")
            targets[seed.id] = seed
    return targets


def secret_file(name):
    path = ROOT / name
    if path.parent != ROOT or path.is_symlink() or not path.is_file() or path.stat().st_size > 16384:
        raise ValueError("Invalid credential file")
    return path


def clean(text, limit=128):
    return "".join(ch for ch in text if ch.isprintable())[:limit]


def fingerprint(seed):
    return hashlib.sha256(f"{seed.id}|{seed.address}|{seed.snmp_port}|{seed.interface_index}|{seed.user}".encode()).hexdigest()


async def discover(seed, *, walk=True):
    if seed.id == LAB_ID:
        auth, priv = os.environ["PULSE_LAB_AUTH"], os.environ["PULSE_LAB_PRIV"]
    else:
        auth = secret_file(seed.auth_file).read_text().rstrip("\r\n")
        priv = secret_file(seed.priv_file).read_text().rstrip("\r\n")
    if not (8 <= len(auth) <= 128 and 8 <= len(priv) <= 128):
        raise ValueError("Invalid credentials")
    user = snmp.UsmUserData(seed.user, auth, priv, authProtocol=snmp.USM_AUTH_HMAC192_SHA256,
                           privProtocol=snmp.USM_PRIV_CFB128_AES)
    agent = snmp.SnmpEngine()
    try:
        address = await snmp.UdpTransportTarget.create((seed.address, seed.snmp_port), timeout=1, retries=1)
        args = (agent, user, address, snmp.ContextData())
        def binding(oid):
            return snmp.ObjectType(snmp.ObjectIdentity(oid))
        start = monotonic()
        err, status, _, cells = await snmp.get_cmd(
            *args, *(binding(oid) for oid in (SYS_NAME, SYS_OBJECT, UPTIME, IF_COUNT)), lookupMib=False)
        if err or status or len(cells) != 4 or isinstance(cells[0][1], MISSING):
            raise ValueError("No valid system identity")
        name, identity, uptime, count = (cell[1] for cell in cells)
        result = {"name": clean(name.prettyPrint()), "object_id": None if isinstance(identity, MISSING) else clean(str(identity)),
                  "uptime_s": None if isinstance(uptime, MISSING) else int(uptime) // 100,
                  "interfaces": None if isinstance(count, MISSING) else int(count),
                  "response_ms": round((monotonic() - start) * 1000, 2), "neighbors": [], "partial": False}
        result.update(upstream=seed.upstream, identity_hash=fingerprint(seed), uptime_ticks=None if isinstance(uptime, MISSING) else int(uptime))
        err, status, _, cells = await snmp.get_cmd(
            *args, *(binding(f"{oid}.{seed.interface_index}") for oid in IF_FIELDS.values()), lookupMib=False)
        if not err and not status and len(cells) == len(IF_FIELDS):
            fields = {k: v for k, (_, v) in zip(IF_FIELDS, cells) if not isinstance(v, MISSING)}
            result["interface"] = clean(fields["interface"].prettyPrint(), 64) if "interface" in fields else None
            result["interface_state"] = {1: "up", 2: "down"}.get(int(fields.get("state", 0)), "unknown")
            for key in ("in_octets", "out_octets", "in_errors"):
                result[key] = int(fields[key]) if key in fields else None
        if not walk:
            return result
        # A neighbour is evidence, never a new target. Bound optional walks per seed.
        for protocol, prefix in (("CDP", CDP_DEVICE), ("LLDP", LLDP_NAME)):
            try:
                async with asyncio.timeout(1.8):
                    previous = prefix
                    for _ in range(16):
                        err, status, _, cells = await snmp.next_cmd(*args, binding(previous), lookupMib=False)
                        if err or status or not cells:
                            result["partial"] = True
                            break
                        oid, value = cells[0]
                        oid = str(oid)
                        if isinstance(value, MISSING) or not oid.startswith(prefix + "."):
                            break
                        if tuple(map(int, oid.split("."))) <= tuple(map(int, previous.split("."))):
                            result["partial"] = True
                            break
                        idx = oid[len(prefix) + 1:]
                        err, status, _, ports = await snmp.get_cmd(*args, binding(REMOTE[protocol]+"."+idx), lookupMib=False)
                        remote = "" if err or status or not ports or isinstance(ports[0][1], MISSING) else clean(ports[0][1].prettyPrint(), 64)
                        result["neighbors"].append({"protocol": protocol, "name": clean(value.prettyPrint()),
                                                    "index": idx, "local_port": idx.split(".")[0 if protocol=="CDP" else 1],
                                                    "remote_port": remote})
                        previous = oid
                    else:
                        result["partial"] = True
            except TimeoutError:
                result["partial"] = True
        return result
    finally:
        agent.close_dispatcher()


def ssh_check(seed, check):
    profile = seed.ssh
    if not profile or check not in COMMANDS:
        raise ValueError("SSH is not enabled for this check")
    kind, encoded, *_ = profile.host_key.split()
    if kind not in ("ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"):
        raise ValueError("Unsupported host key")
    pin = paramiko.PKey.from_type_string(kind, base64.b64decode(encoded, validate=True))
    filename = "/lab/viewer" if seed.id == LAB_ID else str(secret_file(profile.key_file))
    viewer = paramiko.Ed25519Key.from_private_key_file(filename)
    host = seed.address if profile.port == 22 else f"[{seed.address}]:{profile.port}"
    with paramiko.SSHClient() as client:
        client.get_host_keys().add(host, pin.get_name(), pin)
        client.set_missing_host_key_policy(paramiko.RejectPolicy())
        client.connect(seed.address, port=profile.port, username=profile.username, pkey=viewer,
                       look_for_keys=False, allow_agent=False, timeout=2, auth_timeout=2, banner_timeout=2)
        with client.get_transport().open_session(timeout=2) as channel:
            channel.settimeout(3)
            channel.set_combine_stderr(True)
            # Bound the SSH server's command acknowledgement as well as reads.
            deadline = Timer(3, channel.close)
            deadline.start()
            try:
                channel.exec_command(COMMANDS[check])
            finally:
                deadline.cancel()
            buf = bytearray()
            until = monotonic() + 4
            while len(buf) <= 16384:
                if monotonic() > until:
                    raise TimeoutError()
                chunk = channel.recv(4096)
                if not chunk:
                    break
                buf.extend(chunk)
            truncated = len(buf) > 16384
            if not truncated and channel.exit_status_ready() and channel.recv_exit_status() > 0:
                raise ValueError("Device refused diagnostic")
    output = "\n".join(clean(line, 512) for line in buf[:16384].decode(errors="replace").splitlines()
                       if not re.search(r"(?i)password|secret|community|private key|bearer |token", line))
    return {"output": output, "truncated": truncated, "command": COMMANDS[check]}


def authenticate(authorization: str = Header(default="")):
    if not KEY or not hmac.compare_digest(authorization.encode(), ("Bearer " + KEY).encode()):
        raise HTTPException(403, "Internal access only")


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, dependencies=[Depends(authenticate)])
busy = asyncio.Lock()


def inventory():
    try:
        return seeds()
    except Exception:
        raise HTTPException(503, "Check the local hardware inventory and credential file permissions.") from None


@app.get("/inventory")
def devices():
    return {"physical_enabled": ENABLED, "devices": [
        {"device": s.id, "kind": "simulator" if s.id == LAB_ID else "physical", "ssh": bool(s.ssh)}
        for s in inventory().values()]}


class ScheduledCheck(BaseModel):
    device: str
    identity_hash: str
    walk: bool


slots = asyncio.Semaphore(4)


@app.post("/poll")
async def poll(body: ScheduledCheck):
    seed = inventory().get(body.device)
    if not seed or fingerprint(seed) != body.identity_hash:
        raise HTTPException(409, "Inventory has changed. Enrol the device again.")
    async with slots:
        ping, result = await asyncio.gather(echo(seed.address),
            asyncio.wait_for(discover(seed, walk=body.walk), timeout=7), return_exceptions=True)
        if isinstance(ping, Exception):
            ping = {"icmp_status": "unavailable"}
        if isinstance(result, Exception):
            return {**ping, "snmp_status": "timeout" if isinstance(result, TimeoutError) else "failed"}
        return {**ping, "snmp_status": "reachable", "result": result}


@app.post("/check")
async def check(body: DeviceCheck):
    seed = inventory().get(body.device)
    if not seed:
        raise HTTPException(404, "Device is outside the approved inventory.")
    if body.check != "discover" and not seed.ssh:
        raise HTTPException(403, "SSH is disabled for this device.")
    if busy.locked():
        raise HTTPException(429, "A device check is in progress.")
    async with busy:
        try:
            if body.check == "discover":
                return await asyncio.wait_for(discover(seed), timeout=7)
            return await asyncio.wait_for(asyncio.to_thread(ssh_check, seed, body.check), timeout=8)
        except paramiko.BadHostKeyException:
            raise HTTPException(409, "Host key mismatch. Verify the device identity out of band.") from None
        except TimeoutError:
            raise HTTPException(504, "Device check timed out.") from None
        except Exception:
            message = ("No valid SNMPv3 response. Check the seed, credentials and routing." if body.check == "discover"
                       else "SSH check failed. Check the pinned host key, read-only account and supported commands.")
            raise HTTPException(502, message) from None
