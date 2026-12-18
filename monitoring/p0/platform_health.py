"""Local process and database health for the Signal Prometheus endpoint."""

from collections import deque
from math import ceil
from pathlib import Path
from shutil import disk_usage
from threading import Lock
from time import monotonic, process_time

from storage import TENANT

started = monotonic()
samples = deque(maxlen=20000)
lock = Lock()
last_cpu = (started, process_time(), None)


def observe(start, status):
    now = monotonic()
    with lock:
        samples.append((now, (now - start) * 1000, status))


def current(db):
    global last_cpu
    database = db.execute(
        """SELECT pg_database_size(current_database()) AS size_bytes,
                  count(*) AS connections, count(*) FILTER (WHERE state='active') AS active
           FROM pg_stat_activity WHERE datname=current_database()""").fetchone()
    queue = db.execute(
        """SELECT count(*) AS pending, count(*) FILTER (WHERE attempts>0) AS retrying,
                  extract(epoch FROM now()-min(next_attempt)) AS oldest_due_seconds
           FROM network_telemetry_outbox WHERE tenant_id=%s AND delivered_at IS NULL""", (TENANT,)).fetchone()
    now = monotonic()
    with lock:
        if now - last_cpu[0] >= 1:
            cpu = process_time()
            last_cpu = (now, cpu, (cpu - last_cpu[1]) * 100 / (now - last_cpu[0]))
        events = [(duration, status) for ts, duration, status in samples if now - ts <= 60]
        usage = last_cpu[2]
    durations = sorted(ms for ms, _ in events)
    count = len(events)
    disk = disk_usage("/app")
    memory = next((int(l.split()[1]) * 1024 for l in Path("/proc/self/status").read_text().splitlines()
                   if l.startswith("VmRSS:")), None)
    return {"database": database, "outbox": queue, "api": {
        "uptime_s": int(now - started), "cpu_pct": usage, "resident_bytes": memory,
        "disk_used_bytes": disk.used, "disk_bytes": disk.total, "requests": count,
        "rate": count / max(1, min(now - started, 60)), "errors": sum(s >= 500 for _, s in events),
        "p95_ms": durations[ceil(count * .95) - 1] if count else None,
    }}


def prometheus(snapshot):
    names = {"api": ("rate", "p95_ms", "requests", "errors", "uptime_s", "resident_bytes", "cpu_pct"),
             "database": ("connections", "active", "size_bytes"), "outbox": ("pending", "retrying")}
    lines = []
    for component, keys in names.items():
        for key in keys:
            name = f"signal_{component}_{key}"
            if snapshot[component][key] is not None:
                lines.extend([f"# TYPE {name} gauge", f"{name} {snapshot[component][key]}"])
    return "\n".join(lines) + "\n"
