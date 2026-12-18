"""Poll the fixed lab estate and durably buffer received UDP observations."""

import asyncio
import json
import os
import re
import socket
import sqlite3
import struct
from datetime import datetime
from urllib.error import URLError
from urllib.request import Request, urlopen
from uuid import UUID, uuid4, uuid5

from network_lab import (
    DEVICES, NOTICES, EVENT_ID_OID, EVENT_TIME_OID, HEARTBEAT_INTERVAL, IF_INDEX, IF_OPER, LINK_DOWN, LINK_UP,
    POLL_INTERVAL, POLL_OIDS, SIMULATOR, SYS_NAME, SYSLOG_PORT, TRAP_OID, TRAP_PORT, safe_syslog, utc_now,
)
from snmp_wire import MAX_PACKET, read_answer, read_request, trap_bindings

MAX_SPOOL = 2048
LAB_PORTS = {f"port-{slot}" for slot in range(1, len(DEVICES) + 1)}
BATCH_SIZE = 60
SYSLOG = re.compile(
    r"<([0-9]{1,3})>1 (\S+) ([a-z0-9-]{1,64}) pulse-sim - ([0-9a-f]{32}) - ([^\r\n]{1,256})\Z",
    re.ASCII,
)
EVENT_NAMESPACE = UUID("73cc1c27-3e8a-49c9-bcd9-3bf439b17a42")
COUNTERS = ("traps_received", "syslog_received", "parse_errors", "spool_dropped")


def fixture_time(value):
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None or abs((utc_now() - parsed).total_seconds()) > 120:
        raise ValueError("Unexpected simulator event timestamp")
    return parsed.isoformat()


def identifier(source, name, value):
    if name not in DEVICES:
        raise ValueError("Unknown simulator device")
    return str(uuid5(EVENT_NAMESPACE, f"{source}:{name}:{UUID(value)}"))


def parse_trap(packet, community):
    data = trap_bindings(packet, community)
    operation = {LINK_DOWN: ("down", 13), LINK_UP: ("up", 9)}
    name = data[SYS_NAME].prettyPrint()
    oid = str(data[TRAP_OID])
    if oid not in operation:
        return {"id":identifier("trap",name,data[EVENT_ID_OID].prettyPrint()),
                "source":"trap","device":name,"at":fixture_time(data[EVENT_TIME_OID].prettyPrint()),
                "trap_oid":oid,"severity":13 if oid in NOTICES else 9,
                "message":NOTICES.get(oid,("other","Unclassified notification"))[1]}
    state, severity = operation[oid]
    if int(data[IF_INDEX]) != 1 or int(data[IF_OPER]) != (1 if state == "up" else 2):
        raise ValueError("Inconsistent trap interface state")
    return {
        "id": identifier("trap", name, data[EVENT_ID_OID].prettyPrint()),
        "source": "trap", "device": name, "at": fixture_time(data[EVENT_TIME_OID].prettyPrint()),
        "trap_oid": oid, "interface_state": state, "severity": severity,
        "message": f"SNMP link {state}",
    }


def parse_syslog(packet):
    if len(packet) > 8192:
        raise ValueError("Syslog fixture exceeds its size limit")
    match = SYSLOG.fullmatch(packet.decode("utf-8"))
    if not match:
        # RFC 3164 or an RFC 5424 application without a fixture message ID.
        other = re.fullmatch(r"<([0-9]{1,3})>(?:[A-Z][a-z]{2} +[0-9]{1,2} [0-9:]{8}|1 [^ ]+) ([a-z0-9-]{1,48}) (.+)", packet.decode())
        if not other:
            raise ValueError("Unexpected syslog header")
        priority,name,body = other.groups()
        stamp,origin_id = utc_now().isoformat(),uuid4().hex
        body = body.rsplit(": ",1)[-1].rsplit(" - ",1)[-1]
    else:
        priority, stamp, name, origin_id, body = match.groups()
    priority = int(priority)
    if priority > 191 or not body.isprintable():
        raise ValueError("Invalid syslog fixture fields")
    rfc_severity = priority % 8
    level = [24, 23, 22, 17, 13, 11, 9, 5][rfc_severity]
    return {
        "id": identifier("syslog", name, origin_id),
        "source": "syslog", "device": name, "at": fixture_time(stamp),
        "severity": level, "facility": priority // 8, "message": safe_syslog(name, body),
    }


class Spool:
    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("CREATE TABLE IF NOT EXISTS pending (id text PRIMARY KEY, body text NOT NULL)")
        self.db.execute("CREATE TABLE IF NOT EXISTS counters (name text PRIMARY KEY, value integer NOT NULL)")
        self.db.commit()

    def increment(self, counter):
        self.db.execute("INSERT INTO counters VALUES (?,1) ON CONFLICT(name) DO UPDATE SET value=value+1", (counter,))

    def count_error(self):
        with self.db:
            self.increment("parse_errors")

    def add(self, items, counter=None):
        depth = self.depth()
        with self.db:
            if counter:
                self.increment(counter)
            for item in items:
                if depth >= MAX_SPOOL:
                    self.increment("spool_dropped")
                    continue
                depth += self.db.execute(
                    "INSERT OR IGNORE INTO pending VALUES (?,?)", (item["id"], json.dumps(item)),
                ).rowcount

    def depth(self):
        return self.db.execute("SELECT count(*) FROM pending").fetchone()[0]

    def health(self):
        counts = dict(self.db.execute("SELECT name,value FROM counters"))
        return {key: counts.get(key, 0) for key in COUNTERS}

    def next_batch(self):
        rows = self.db.execute("SELECT body FROM pending ORDER BY rowid LIMIT ?", (BATCH_SIZE,))
        return [json.loads(row[0]) for row in rows]

    def acknowledge(self, items):
        with self.db:
            self.db.executemany("DELETE FROM pending WHERE id=?", [(item["id"],) for item in items])


class Listener(asyncio.DatagramProtocol):
    def __init__(self, collector, reader, counter):
        self.collector = collector
        self.reader = reader
        self.counter = counter

    def datagram_received(self, packet, sender):
        if sender[0] != self.collector.simulator_address:
            self.collector.spool.count_error()
            return
        try:
            item = self.reader(packet)
        except (ValueError, KeyError, TypeError):
            self.collector.spool.count_error()
            return
        self.collector.spool.add([item], self.counter)


class Collector:
    def __init__(self, spool):
        self.spool = spool
        self.simulator_address = None
        self.address_checked = asyncio.Event()
        self.last_poll_at = None
        self.poll_duration_ms = None
        self.poll_ok = 0
        self.icmp = {"icmp_status": "waiting"}
        self.last_ack = None
        self.community = os.environ["PULSE_SNMP_COMMUNITY"].encode()
        self.secret = os.environ["PULSE_COLLECTOR_KEY"]
        self.publisher = None
        self.kafka_acked = self.kafka_failures = 0
        if os.getenv("PULSE_KAFKA") == "1":
            from network_stream import Publisher
            self.publisher = Publisher()

    def post(self, path, data):
        request = Request(
            f"http://api:8000/api/v1/internal/network/{path}", data=json.dumps(data).encode(),
            headers={"Authorization": f"Bearer {self.secret}", "Content-Type": "application/json"}, method="POST",
        )
        with urlopen(request, timeout=11 if path == "sample" else 4) as response:
            return json.loads(response.read())

    async def probe_host(self):
        """One unprivileged echo to the shared lab host. No user-supplied targets."""
        if not self.simulator_address:
            return {"icmp_status": "unresolved"}
        loop = asyncio.get_running_loop()
        payload = os.urandom(8)
        # Linux ping sockets fill in the identifier and checksum.
        packet = struct.pack("!BBHHH", 8, 0, 0, 0, 1) + payload
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_ICMP) as client:
                client.setblocking(False)
                # This numeric datagram endpoint is already resolved. Asyncio's
                # getaddrinfo path rejects IPPROTO_ICMP on Linux.
                client.connect((self.simulator_address, 0))
                start = loop.time()
                await loop.sock_sendall(client, packet)
                reply = await asyncio.wait_for(loop.sock_recv(client, 64), timeout=1)
                if reply[:2] == b"\x00\x00" and reply[8:] == payload:
                    return {"icmp_status": "reachable", "icmp_ms": round((loop.time() - start) * 1000, 3)}
        except TimeoutError:
            return {"icmp_status": "timeout"}
        except OSError:
            return {"icmp_status": "unavailable"}
        return {"icmp_status": "invalid"}

    async def poll_device(self, name, port):
        item = {"id": str(uuid4()), "source": "poll", "device": name, "at": utc_now().isoformat(), "reading": None}
        if not self.simulator_address:
            return item
        request_id, packet = read_request(self.community, POLL_OIDS)
        loop = asyncio.get_running_loop()
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as client:
                client.setblocking(False)
                await loop.sock_connect(client, (self.simulator_address, port))
                sent = loop.time()
                await loop.sock_sendall(client, packet)
                raw = await asyncio.wait_for(loop.sock_recv(client, MAX_PACKET + 1), timeout=1.5)
                latency = round((loop.time() - sent) * 1_000_000)
            hostname, uptime, state, received, transmitted, errors, neighbor, remote = read_answer(
                raw, self.community, request_id, POLL_OIDS,
            )
            state = {1: "up", 2: "down"}.get(int(state), "unknown")
            if hostname.prettyPrint() != name:
                raise ValueError("Mismatched simulator device identity")
            item["reading"] = {
                "latency_us": latency, "upstream": neighbor.prettyPrint() if neighbor.prettyPrint() in DEVICES else None,
                "remote_port": remote.prettyPrint() if remote.prettyPrint() in LAB_PORTS else None,
                "interface_state": state, "uptime_ticks": int(uptime),
                "in_octets": int(received), "out_octets": int(transmitted), "in_errors": int(errors),
            }
        except (OSError, ValueError, TypeError):
            pass
        return item

    async def poll(self):
        loop = asyncio.get_running_loop()
        await self.address_checked.wait()
        while True:
            started = loop.time()
            self.icmp, *readings = await asyncio.gather(
                self.probe_host(), *(self.poll_device(name, port) for name, port in DEVICES.items()))
            self.spool.add(readings)
            self.last_poll_at = utc_now().isoformat()
            self.poll_duration_ms = round((loop.time() - started) * 1000)
            self.poll_ok = sum(item["reading"] is not None for item in readings)
            await asyncio.sleep(max(0, POLL_INTERVAL - (loop.time() - started)))

    async def refresh_simulator_address(self):
        loop = asyncio.get_running_loop()
        while True:
            try:
                addresses = await loop.getaddrinfo(SIMULATOR, None, family=socket.AF_INET, type=socket.SOCK_DGRAM)
                self.simulator_address = addresses[0][4][0]
            except OSError:
                self.simulator_address = None
            self.address_checked.set()
            await asyncio.sleep(2)

    async def flush(self):
        while True:
            batch = self.spool.next_batch()
            if batch:
                try:
                    if self.publisher:
                        await asyncio.to_thread(self.publisher.publish, batch)
                        self.kafka_acked += len(batch)
                    else:
                        await asyncio.to_thread(self.post, "observations", {"items": batch})
                except (OSError, ValueError):
                    if self.publisher:
                        self.kafka_failures += 1
                else:
                    self.spool.acknowledge(batch)
                    self.last_ack = utc_now().isoformat()
            await asyncio.sleep(1 if batch else 2)

    async def heartbeat(self):
        while True:
            state = {
                "last_poll_at": self.last_poll_at, "poll_duration_ms": self.poll_duration_ms,
                "poll_ok": self.poll_ok, "spool_depth": self.spool.depth(), "last_ack": self.last_ack,
                **self.spool.health(),
                **self.icmp,
                "transport": "kafka" if self.publisher else "direct",
                "kafka_acked": self.kafka_acked, "kafka_failures": self.kafka_failures,
            }
            try:
                await asyncio.to_thread(self.post, "heartbeat", state)
            except (URLError, ValueError, TimeoutError):
                pass
            await asyncio.sleep(HEARTBEAT_INTERVAL)

    async def monitored(self):
        tasks = {}
        async def watch(name):
            while True:
                start = asyncio.get_running_loop().time()
                try:
                    item = await asyncio.to_thread(self.post, "sample", {"device": name})
                    self.spool.add([item])
                except (OSError, ValueError):
                    # A gateway outage is missing coverage, not evidence the device failed.
                    pass
                await asyncio.sleep(max(1, POLL_INTERVAL + start - asyncio.get_running_loop().time()))
        while True:
            try:
                approved = set(await asyncio.to_thread(self.post, "targets", {}))
                for name in tasks.keys() - approved:
                    tasks.pop(name).cancel()
                for name in approved:
                    if name not in tasks or tasks[name].done():
                        tasks[name] = asyncio.create_task(watch(name))
            except (OSError, ValueError):
                pass
            await asyncio.sleep(5)

    async def run(self):
        loop = asyncio.get_running_loop()
        transports = []
        choices = [
            (TRAP_PORT, lambda packet: parse_trap(packet, self.community), "traps_received"),
            (SYSLOG_PORT, parse_syslog, "syslog_received"),
        ]
        for port, reader, counter in choices:
            transport, _ = await loop.create_datagram_endpoint(lambda: Listener(self, reader, counter),
                                                               local_addr=("0.0.0.0", port))
            transports.append(transport)
        print(f"Listening for lab traps and syslog; polling {len(DEVICES)} fixture devices.")
        try:
            await asyncio.gather(self.refresh_simulator_address(), self.poll(), self.monitored(), self.flush(), self.heartbeat())
        finally:
            for transport in transports:
                transport.close()


if __name__ == "__main__":
    asyncio.run(Collector(Spool("/var/lib/pulse-collector/spool.sqlite3")).run())
