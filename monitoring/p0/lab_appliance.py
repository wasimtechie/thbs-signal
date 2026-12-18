"""Isolated network appliance for SNMPv3 and key-only SSH integration tests."""

import asyncio
import base64
import os
import socket
import threading
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic

import paramiko
from pysnmp.carrier.asyncio.dgram import udp
from pysnmp.entity import config, engine
from pysnmp.entity.rfc3413 import cmdrsp, context
from pysnmp.proto.api import v2c
from pysnmp.smi import instrum

from appliance_protocol import IF_FIELDS, REMOTE
from device_policy import CDP_DEVICE, COMMANDS, IF_COUNT, LAB_ID, LLDP_NAME, SYS_NAME, SYS_OBJECT, UPTIME

START = monotonic()
HOST = paramiko.Ed25519Key.from_private_key_file("/lab/host")
VIEWER = base64.b64decode(Path("/lab/viewer.pub").read_text().split()[1])


class Snapshot(instrum.AbstractMibInstrumController):
    @staticmethod
    def authorize(bindings, context):
        # Custom instrumentation must invoke the agent's read access check.
        for binding in bindings:
            if context["acFun"]("read", binding, **context):
                return False
        return True

    @staticmethod
    def fields():
        values = {
            SYS_NAME: v2c.OctetString(LAB_ID), SYS_OBJECT: v2c.ObjectIdentifier("1.3.6.1.4.1.32473.2"),
            UPTIME: v2c.TimeTicks(int(100 * (monotonic() - START)) % 2**32), IF_COUNT: v2c.Integer(2),
            CDP_DEVICE + ".1.1": v2c.OctetString("north-aggregation-01"),
            LLDP_NAME + ".0.2.1": v2c.OctetString("lab-router-05"),
        }
        seconds = int(monotonic() - START)
        values.update({REMOTE["CDP"] + ".1.1": v2c.OctetString("port-21"),
                       REMOTE["LLDP"] + ".0.2.1": v2c.OctetString("Eth3")})
        for index in (1, 2):
            for name, value in zip(IF_FIELDS, (v2c.OctetString(f"Eth{index}"), v2c.Integer(1),
                    v2c.Counter64(seconds * 1200 * index), v2c.Counter64(seconds * 900 * index), v2c.Counter32(0))):
                values[f"{IF_FIELDS[name]}.{index}"] = value
        return {v2c.ObjectIdentifier(k): v for k, v in values.items()}

    def read_variables(self, *bindings, **kwargs):
        if not self.authorize(bindings, kwargs):
            return [(oid, v2c.NoSuchObject()) for oid, _ in bindings]
        fields = self.fields()
        return [(oid, fields.get(oid, v2c.NoSuchObject())) for oid, _ in bindings]

    def read_next_variables(self, *bindings, **kwargs):
        if not self.authorize(bindings, kwargs):
            return [(oid, v2c.EndOfMibView()) for oid, _ in bindings]
        fields = self.fields()
        return [next(((k, fields[k]) for k in sorted(fields) if k > oid), (oid, v2c.EndOfMibView()))
                for oid, _ in bindings]


def snmp():
    agent = engine.SnmpEngine()
    config.add_transport(agent, udp.DOMAIN_NAME, udp.UdpTransport().open_server_mode(("0.0.0.0", 1161)))
    config.add_v3_user(agent, "observer", config.USM_AUTH_HMAC192_SHA256, os.environ["PULSE_LAB_AUTH"],
                       config.USM_PRIV_CFB128_AES, os.environ["PULSE_LAB_PRIV"])
    config.add_vacm_user(agent, 3, "observer", "authPriv", (1,))
    ctx = context.SnmpContext(agent)
    ctx.unregister_context_name(b"")
    ctx.register_context_name(b"", Snapshot())
    cmdrsp.GetCommandResponder(agent, ctx)
    cmdrsp.NextCommandResponder(agent, ctx)
    return agent


class ReadOnly(paramiko.ServerInterface):
    def __init__(self):
        self.ready = threading.Event()
        self.check = None

    def get_allowed_auths(self, username):
        return "publickey"

    def check_auth_publickey(self, username, key):
        if username == "observer" and key.asbytes() == VIEWER:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        if kind == "session" and chanid == 0:
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_exec_request(self, channel, command):
        if self.ready.is_set():
            return False
        for check, literal in COMMANDS.items():
            if command == literal.encode():
                self.check = check
                self.ready.set()
                return True
        return False


def session(client):
    with client, paramiko.Transport(client) as connection:
        connection.add_server_key(HOST)
        policy = ReadOnly()
        connection.start_server(server=policy)
        channel = connection.accept(5)
        if not channel or not policy.ready.wait(4):
            return
        seconds = int(monotonic() - START)
        reports = {
            "version": f"Signal lab appliance · {LAB_ID}\nSimulated switch · uptime {seconds} seconds",
            "interfaces": "Interface   Address        Status   Protocol\nEth1        192.0.2.21     up       up\nEth2        unassigned     up       up",
            "counters": f"Eth1 up, {seconds * 1200} bytes in, {seconds * 900} bytes out, 0 input errors",
            "neighbors": "Device ID             Local port\nnorth-aggregation-01  Eth1",
            "routes": "Connected  192.0.2.0/24  via Eth1",
            "arp": "192.0.2.1  02:00:00:00:00:01  Eth1",
            "neighbor_detail": "Device north-aggregation-01 · Local Eth1 · Remote port-21 · CDP",
            "clock": datetime.now(timezone.utc).isoformat(),
        }
        # This simulator has no shell or command interpreter.
        channel.sendall((reports[policy.check] + "\n").encode())
        channel.send_exit_status(0)
        channel.shutdown_write()
        # Let the client acknowledge the EOF before tearing down the transport.
        channel.settimeout(2)
        channel.recv(1)
        channel.close()


async def main():
    agent = snmp()
    loop = asyncio.get_running_loop()
    with socket.create_server(("0.0.0.0", 2222)) as listener:
        listener.setblocking(False)
        print("Local appliance ready")
        while True:
            client, _ = await loop.sock_accept(listener)
            client.setblocking(True)
            try:
                await asyncio.wait_for(asyncio.to_thread(session, client), timeout=12)
            except (paramiko.SSHException, EOFError, OSError):
                client.close()


if __name__ == "__main__":
    asyncio.run(main())
