"""Summarise a fixed set of local Prometheus queries for Signal."""

import json
import math
import os
from time import time
from urllib.parse import urlencode
from urllib.request import ProxyHandler, build_opener

http = build_opener(ProxyHandler({}))
JOBS = ("kafka", "postgres", "node", "signal", "prometheus")
TOPICS = ("signal.events", "signal.polls")


def query(expression):
    url = "http://prometheus:9090/api/v1/query?" + urlencode({"query": expression})
    with http.open(url, timeout=1.5) as response:
        results = json.load(response)["data"]["result"]
    return [(r["metric"], float(r["value"][1])) for r in results if math.isfinite(float(r["value"][1]))]


def read():
    if os.getenv("PULSE_LOCAL_STACK") != "1":
        return {"status": "disabled"}
    try:
        metrics = query('{__name__=~"up|pg_up|kafka_brokers|kafka_consumergroup_members|kafka_consumergroup_lag|'
                        'kafka_topic_partition_current_offset|node_memory_MemAvailable_bytes|node_memory_MemTotal_bytes"}')
        scrapes = query("timestamp(up)")
        last = {m["job"]: value for m, value in scrapes}
        rates = query("sum by (topic) (deriv(kafka_topic_partition_current_offset[2m]))")
    except (OSError, ValueError, KeyError, TypeError):
        return {"status": "unavailable"}
    detail = []
    for labels,stamp in scrapes:
        value = next((v for m,v in metrics if m["__name__"]=="up" and m["job"]==labels["job"]
                      and m["instance"]==labels["instance"]),None)
        detail.append({"job":labels["job"],"instance":labels["instance"],"last":stamp,
                       "health":"stale" if time()-stamp>45 else "online" if value else "down"})
    nodes = {m["instance"]:{} for m,_ in scrapes if m["job"]=="node"}
    for key,expr in {
        "cpu":'100 - 100 * avg by(instance) (rate(node_cpu_seconds_total{job="node",mode="idle"}[2m]))',
        "memory":'100 * (1-node_memory_MemAvailable_bytes{job="node"}/node_memory_MemTotal_bytes{job="node"})',
        "disk":'100 * (1-node_filesystem_avail_bytes{job="node",mountpoint="/"}/node_filesystem_size_bytes{job="node",mountpoint="/"})'
    }.items():
        try:
            for m, value in query(expr):
                if m.get("instance") in nodes:
                    nodes[m["instance"]][key] = value
        except (OSError, ValueError, KeyError, TypeError):
            pass
    partitions = []
    values = {m["__name__"]: value for m, value in metrics}
    states = {m["job"]: v for m, v in metrics if m["__name__"] == "up"}
    jobs = {job: ("waiting" if job not in states else "stale" if time() - last.get(job, 0) > 45 else
                  "online" if states[job] else "down") for job in JOBS}
    topics = []
    for topic in TOPICS:
        offsets = [v for m, v in metrics if m.get("topic") == topic and m["__name__"] == "kafka_topic_partition_current_offset"]
        lag = [v for m, v in metrics if m.get("topic") == topic and m["__name__"] == "kafka_consumergroup_lag"
               and m.get("consumergroup") == "signal-ingest-v1" and v >= 0]
        for m,off in metrics:
            if m.get("topic")!=topic or m["__name__"]!="kafka_topic_partition_current_offset":
                continue
            behind = next((v for l,v in metrics if l["__name__"]=="kafka_consumergroup_lag"
                and l.get("topic")==topic and l.get("partition")==m["partition"]
                and l.get("consumergroup")=="signal-ingest-v1" and v>=0),None)
            partitions.append({"topic":topic,"partition":m["partition"],"offset":off,"lag":behind})
        topics.append({"topic": topic, "partitions": len(offsets), "offset": sum(offsets) if offsets else None,
                       "lag": sum(lag) if offsets and len(lag) == len(offsets) else None,
                       "per_second": next((max(0, v) for m, v in rates if m.get("topic") == topic), None)})
    members = next((v for m, v in metrics if m["__name__"] == "kafka_consumergroup_members"
                    and m.get("consumergroup") == "signal-ingest-v1"), None)
    ok = all(v == "online" for v in jobs.values()) and values.get("pg_up") and values.get("kafka_brokers") and members==2 and all(t["lag"] is not None for t in topics)
    return {"status": "online" if ok else "degraded", "jobs": jobs, "topics": topics, "partitions":partitions, "nodes":nodes, "targets":detail,
            "brokers": values.get("kafka_brokers"), "members": members, "pg_up": values.get("pg_up"),
            "memory_available": values.get("node_memory_MemAvailable_bytes"),
            "memory_total": values.get("node_memory_MemTotal_bytes")}
