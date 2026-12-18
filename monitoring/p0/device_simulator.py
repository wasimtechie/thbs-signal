"""Twenty read-only SNMP endpoints plus a repeating UDP trap and syslog fixture."""

import asyncio
import math
import os
import sys
from pathlib import Path
from time import monotonic, time
from uuid import uuid4

from pysnmp.proto.api import v2c

from network_lab import (
    NEIGHBOR, POLL_INTERVAL, REMOTE_PORT, UPSTREAM,
    AGGREGATION, NOTICES, DEVICE_INTERFACES, DEVICES, EVENT_ID_OID, EVENT_TIME_OID, IF_ERRORS, IF_IN, IF_INDEX, IF_OPER,
    IF_OUT, LINK_DOWN, LINK_UP, SYS_NAME, SYS_UPTIME, SYSLOG_PORT, TRAP_HOST, TRAP_OID, TRAP_PORT, UNRELATED, utc_now,
)
from snmp_wire import answer_request, sendable_trap


# This switch exists only inside the simulator container. Expire automatically
# if the operator's terminal closes. Never take a device name from the caller.
DRILL = Path("/tmp/signal-router-drill")
DRILL_SECONDS = 180
DRILL_DELAYS = {"lab-router-01": 0, "lab-router-05": POLL_INTERVAL}


def drill_active(name):
    if name not in DRILL_DELAYS:
        return False
    try:
        started = DRILL.stat().st_mtime
    except FileNotFoundError:
        return False
    return DRILL_DELAYS[name] <= time() - started < DRILL_SECONDS


class Device:
    def __init__(self, name, slot):
        self.name = name
        self.slot = slot
        self.link_up = True
        self.started = monotonic()
        self.errors = 0
        self.last = self.started
        self.received = slot * 1000
        self.sent = slot * 400

    def update_counters(self):
        now = monotonic()
        elapsed = now - self.last
        self.last = now
        if self.link_up:
            seconds = now - self.started
            # Different cycles exercise the charts while counters stay monotonic.
            shared = 1 + .24 * math.sin(seconds / 52) + .09 * math.sin(seconds / 14)
            self.received += int(elapsed * (900 + self.slot * 47) * (shared + .18 * math.cos(seconds / 23 + self.slot)))
            self.sent += int(elapsed * (600 + self.slot * 39) * (1 + .26 * math.cos(seconds / 32 + self.slot / 12)))

    def mib(self):
        self.update_counters()
        seconds = monotonic() - self.started
        return {
            SYS_NAME: v2c.OctetString(self.name),
            NEIGHBOR: v2c.OctetString(UPSTREAM.get(self.name, "")),
            REMOTE_PORT: v2c.OctetString(f"port-{self.slot}" if self.name in UPSTREAM else ""),
            SYS_UPTIME: v2c.TimeTicks(int(seconds * 100) % 2**32),
            IF_OPER: v2c.Integer(1 if self.link_up else 2),
            IF_IN: v2c.Counter64(self.received),
            IF_OUT: v2c.Counter64(self.sent),
            IF_ERRORS: v2c.Counter32(self.errors),
        }


class AgentProtocol(asyncio.DatagramProtocol):
    def __init__(self, device, community):
        self.device = device
        self.community = community

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, packet, sender):
        if drill_active(self.device.name):
            return
        try:
            reply = answer_request(packet, self.community, self.device.mib())
        except ValueError:
            return
        self.transport.sendto(reply, sender)


async def publish_line(loop, port, packet, repeat=1):
    transport, _ = await loop.create_datagram_endpoint(asyncio.DatagramProtocol, remote_addr=(TRAP_HOST, port))
    try:
        for _ in range(repeat):
            transport.sendto(packet)
    finally:
        transport.close()


async def emit_change(loop, device, community):
    device.update_counters()
    device.link_up = not device.link_up
    if not device.link_up:
        device.errors += 3
    timestamp = utc_now().isoformat(timespec="milliseconds").replace("+00:00", "Z")
    new_state = "up" if device.link_up else "down"
    trap = sendable_trap(community, [
        (SYS_UPTIME, device.mib()[SYS_UPTIME]),
        (TRAP_OID, v2c.ObjectIdentifier(LINK_UP if device.link_up else LINK_DOWN)),
        (SYS_NAME, v2c.OctetString(device.name)),
        (IF_INDEX, v2c.Integer(1)),
        (IF_OPER, v2c.Integer(1 if device.link_up else 2)),
        (EVENT_ID_OID, v2c.OctetString(uuid4().hex)),
        (EVENT_TIME_OID, v2c.OctetString(timestamp)),
    ])
    priority = 14 if device.link_up else 12
    interface = DEVICE_INTERFACES[device.name]
    syslog = f"<{priority}>1 {timestamp} {device.name} pulse-sim - {uuid4().hex} - Fixture interface {interface} {new_state}"
    # Replay the exact trap once to exercise collector deduplication.
    await publish_line(loop, TRAP_PORT, trap, repeat=2)
    await publish_line(loop, SYSLOG_PORT, syslog.encode())
    print(f"{timestamp} {device.name} {new_state} (SNMP trap and syslog frames sent)")


async def main():
    community = os.environ["PULSE_SNMP_COMMUNITY"].encode()
    loop = asyncio.get_running_loop()
    devices = {}
    transports = []
    for index, (name, port) in enumerate(DEVICES.items(), 1):
        device = devices[name] = Device(name, index)
        transport, _ = await loop.create_datagram_endpoint(lambda: AgentProtocol(device, community),
                                                           local_addr=("0.0.0.0", port))
        transports.append(transport)
    print(f"Started {len(devices)} SNMPv2c simulator endpoints.")
    try:
        await asyncio.sleep(3)
        cycle = 0
        while True:
            try:
                await emit_change(loop, devices[AGGREGATION], community)
                if cycle % 3 == 0:
                    oid = list(NOTICES)[(cycle//3) % len(NOTICES)]
                    notice = sendable_trap(community, [
                        (SYS_UPTIME, devices[UNRELATED].mib()[SYS_UPTIME]),(TRAP_OID,v2c.ObjectIdentifier(oid)),
                        (SYS_NAME,v2c.OctetString(UNRELATED)),(EVENT_ID_OID,v2c.OctetString(uuid4().hex)),
                        (EVENT_TIME_OID,v2c.OctetString(utc_now().isoformat()))])
                    await publish_line(loop, TRAP_PORT, notice)
                    line = f"<12>{utc_now():%b %d %H:%M:%S} {UNRELATED} system: Configuration saved"
                    await publish_line(loop,SYSLOG_PORT,line.encode())
                if cycle % 2 == 0:
                    await emit_change(loop, devices[UNRELATED], community)
            except OSError:
                print("Collector is unavailable for fixture notifications.")
            cycle += 1
            await asyncio.sleep(27)
    finally:
        for transport in transports:
            transport.close()


if __name__ == "__main__":
    if sys.argv[1:] == ["drill-start"]:
        if drill_active("lab-router-01"):
            sys.exit("A router drill is already active.")
        DRILL.touch()
        print(f"Simulating router SNMP loss for at most {DRILL_SECONDS} seconds.")
    elif sys.argv[1:] == ["drill-stop"]:
        DRILL.unlink(missing_ok=True)
        print("Simulator replies enabled.")
    elif len(sys.argv) == 1:
        asyncio.run(main())
    else:
        sys.exit("Expected drill-start or drill-stop.")
