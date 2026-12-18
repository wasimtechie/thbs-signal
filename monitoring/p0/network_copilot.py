"""Constrained local inference: the model can recommend a check, never execute one."""

import json
import re
from urllib.request import Request, urlopen
from math import ceil
from threading import Lock
from time import monotonic
from uuid import uuid4

from fastapi import HTTPException
from psycopg.types.json import Jsonb

from agent_runtime import MODEL, MODEL_URL, model_call, token_count
from network_ingest import attr
from network_operations import operations
from storage import TENANT, connect

COOLDOWN = 15
lock = Lock()
next_run = 0
running = False

# A named topic limits the model to suitable checks. General questions can
# select any topic. Render fixed instructions rather than model-authored commands.
ALTERNATIVES = {
    "traffic": ("traffic peaks", "Check peak traffic for the busiest interface against the six-hour throughput chart."),
    "latency": ("latency distribution", "Compare mean and p95 latency against other devices in the fleet report."),
    "alarms": ("alarm history", "Inspect first failure and clear times in Alarms for repeated interface faults."),
    "incidents": ("incident status", "Compare unresolved incidents with active alarms and check for cleared links."),
    "events": ("event delivery", "Inspect delivery delay and observation time before ordering events from different sources."),
    "availability": ("availability history", "Compare per-device poll success across the 10-minute and 1-hour reports."),
    "recovery": ("recovery history", "Compare the detection and recovery timestamps in each incident timeline."),
    "platform": ("platform load", "Compare API request latency with CPU and database activity in Platform health."),
}


def cooldown():
    return max(0, ceil(next_run - monotonic()))


def export_usage(call):
    """Send only operational measurements. Never put questions or answers in the outbox."""
    resource = {"attributes": [attr("service.name", "signal-network-copilot"), attr("gen_ai.request.model", MODEL)]}
    metrics = []
    for key, unit in (("duration_ms", "ms"), ("input_tokens", "{token}"), ("output_tokens", "{token}")):
        if call[key] is None:
            continue
        metrics.append({"name": "pulse.network.copilot." + key, "unit": unit, "gauge": {"dataPoints": [{
            "timeUnixNano": str(call["started"]), "asDouble": call[key],
            "attributes": [attr("operation.status", call["status"])],
        }]}})
    scope = {"scope": {"name": "signal.network.copilot"}, "metrics": metrics}
    payload = {"metrics": {"resourceMetrics": [{"resource": resource, "scopeMetrics": [scope]}]}}
    with connect() as db:
        db.execute("INSERT INTO network_telemetry_outbox (tenant_id,id,payloads) VALUES (%s,%s,%s)",
                   (TENANT, uuid4(), Jsonb(payload)))


def resolve_targets(devices, question):
    """An empty list means an unscoped question. Never guess a partial device name."""
    lookup = {d["name"].casefold(): d for d in devices}
    query = question.casefold()
    # Inventory IDs use letters, digits and hyphens. Treat dotted addresses and
    # identifiers containing underscores as whole tokens, never as partial IDs.
    words = re.findall(r"[\w-]+(?:\.[\w-]+)*", query)
    targets = []
    unknown = False
    for word in dict.fromkeys(words):
        if word in lookup:
            targets.append(lookup[word])
        elif re.fullmatch(r"p\d+|snmpv\d+|ipv[46]|\d+-?(?:minutes?|hours?|days?|[smhd])|"
                          r"round-trip|read-only|end-to-end|root-cause|link-(?:down|up)|real-time", word):
            continue
        elif re.search(r"[_.-]|[a-z]\d|\d[a-z]", word):
            unknown = True
    comparison = re.search(r"\b(?:compare|versus|vs|between)\b", query)
    fleet = re.search(r"\b(?:fleet|devices|routers|network|all)\b", query)
    named = re.search(r"\b(?:device|router|switch|host|latency of|traffic for|status of)\s+"
                      r"(?!(?:the|our|this|collector|platform|health|traffic|latency|status|alarms?|incidents?)\b)\w+", query)
    if unknown or (comparison and len(targets) < 2 and not fleet) or (not targets and not fleet and named):
        raise HTTPException(422, "I could not identify every device. Use exact device names from Network operations or ask about the fleet.")
    return targets


def measured_evidence(scope, named, metric, unit, read):
    """Rank the displayed values only when every requested device has evidence."""
    samples = []
    missing = []
    for device in scope:
        value, count = read(device["stats"])
        if value is None or not count:
            missing.append(device["name"])
        else:
            samples.append((round(value, 2), device["name"], count))
    samples.sort(reverse=True)
    rows = [f"{name} · {value:.2f} {unit} {metric} · {count:,} samples"
            for value, name, count in (samples if named else samples[:3])]
    if named:
        rows.extend(f"{name} · no {metric} samples in this window" for name in missing)
        if len(scope) > 1:
            if missing:
                rows.insert(0, f"Cannot rank {metric} without readings for {', '.join(missing)}.")
            else:
                maximum = samples[0][0]
                leaders = [name for value, name, _ in samples if value == maximum]
                result = "tied for highest" if len(leaders) > 1 else "highest"
                rows.insert(0, f"{', '.join(leaders)} · {result} {metric} at {maximum:.2f} {unit}.")
    return rows


def context(report, question, targets=None):
    query = question.casefold()
    devices = report["devices"]
    if targets is None:
        targets = resolve_targets(devices, question)
    scope = targets or devices
    names = {d["name"] for d in scope}
    online = sum(d["status"] == "reachable" for d in scope)
    polls = sum(d["stats"].get("polls", 0) for d in scope)
    ok = sum(d["stats"].get("ok", 0) for d in scope)
    active = [a for a in report["alarms"] if a["state"] in ("open", "recovering") and a["device"] in names]
    incidents = [i for i in report["incidents"] if i["status"] != "resolved"
                 and i["device"] in names]
    availability = f"{100 * ok / polls:.2f}% of {polls:,} polls succeeded" if polls else "no poll samples"
    collector = report["collector"]
    summary = [
        f"{', '.join(d['name'] for d in targets) if targets else 'Monitored fleet'} · {online}/{len(scope)} reachable now, {availability}.",
        f"{len(active)} active alarms and {len(incidents)} unresolved incidents.",
        f"Collector {collector['status']}. {report['exports']['pending']} telemetry batches pending.",
    ]
    closed = [i for i in report["incidents"] if i.get("resolution_id") and i["device"] in names]
    if closed:
        average = sum(i["duration_s"] for i in closed)/len(closed)
        summary.append(f"Mean recovery time was {average:.1f} seconds across {len(closed)} confirmed poll outages.")
    for d in scope:
        if d.get("probe"):
            probe = d["probe"]
            summary.append(f"{d['name']} · ICMP {probe['icmp_status']}, SNMP {probe['snmp_status']}.")
    traffic = measured_evidence(scope, targets, "mean combined traffic", "kbit/s",
                                lambda s: (s["combined_bps"] / 1000 if s.get("combined_bps") is not None else None,
                                           s.get("traffic_samples")))
    timing = measured_evidence(scope, targets, "p95 SNMP round trip", "ms",
                               lambda s: (s.get("p95_ms"), s.get("latency_samples")))
    reachability = measured_evidence(scope, targets, "poll availability", "%",
                                     lambda s: (s.get("availability"), s.get("polls")))
    causes = [f"{g['root']} · {g['fault']} · {len(g['members'])} related alarm(s)" for g in report["groups"]
              if any(m["device"] in names for m in g["members"])]
    if len(targets) == 1:
        target = targets[0]
        last_link = (target["last_reading"] or {}).get("interface_state", "unknown")
        summary.append(f"Last known interface {target['profile']['interface']} was {last_link}. "
                       f"Upstream neighbour: {target['upstream'] or 'none reported'}.")
    event = [f"{e['device']} · {e['source']} · {e['detail']['message']}" for e in report["events"]
             if e["observed_at"] >= report["since"] and e["device"] in names]
    topics = {
        "recovery": ([f"{i['device']} · {i['duration_s']:.1f} seconds from confirmation to recovery at {i['updated_at']:%H:%M:%S} UTC"
                      for i in closed[:4]],"Check repeated recovery attempts and rule thresholds in the outage history."),
        "traffic": (traffic, "Compare inbound and outbound rates with the device baseline in Performance."),
        "latency": (timing, "Compare the SNMP latency trend with shared host ICMP in Platform health."),
        "alarms": (causes, "Check the earliest upstream alarm and link-up evidence in Root cause before escalating."),
        "incidents": ([f"{i['device']} · {i['title']} · {i['status']}" for i in incidents[:5]],
                      "Check each incident timeline for recovery evidence and acknowledgement."),
        "events": (event[:4], "Match the latest traps to syslog messages for the same interface."),
        "availability": ([f"{d['name']} · {d['status']}" for d in scope if d["status"] != "reachable"][:5]
                         + (reachability if targets else []) or [f"All {online} devices in scope answered their latest poll."],
                         "Compare missed polls with the collector heartbeat and maintenance window."),
        "platform": ([f"{collector.get('spool_depth', 'Unknown')} buffered observations, "
                      f"{collector.get('spool_dropped', 'unknown')} dropped. Shared host ICMP "
                      f"{collector.get('icmp_status', 'unknown')}."],
                     "Check the last delivery time and pending retries in Platform health."),
    }
    keywords = {"recovery": ("recover","mttr","outage","downtime","resolved"),"traffic": ("traffic", "bandwidth", "busy", "throughput", "utilisation"),
                "latency": ("latency", "delay", "slow", "p95"), "incidents": ("incident", "ticket"),
                "events": ("syslog", "trap", "event"), "alarms": ("alarm", "root", "cause", "fault"),
                "availability": ("availability", "unreachable", "offline", "loss", "reachable"),
                "platform": ("platform", "collector", "queue", "icmp")}
    matches = [k for k, words in keywords.items() if any(word in query for word in words)]
    return summary, topics, matches


def explain(focus, summary, evidence, call):
    """Generate a local briefing without including user prompts, commands or raw logs."""
    observations = " ".join(evidence[:2] + summary[:2])[:680]
    payload = {"model":MODEL, "temperature":0, "max_tokens":94, "stream":False, "messages":[
        {"role":"system","content":"Write two brief factual sentences in plain English summarising the monitoring readings below. Use only supplied measurements. No commands, advice, invented causes or headings."},
        {"role":"user","content":focus + " measurements. " + observations}]}
    started = monotonic()
    try:
        req = Request(MODEL_URL, headers={"Content-Type":"application/json"}, data=json.dumps(payload).encode())
        with urlopen(req,timeout=6) as res:
            result = json.loads(res.read(65536))
        if result["model"] != MODEL:
            return None
        for key, label in (("input_tokens","prompt_tokens"),("output_tokens","completion_tokens")):
            count = token_count(result["usage"][label])
            if count is not None and call[key] is not None:
                call[key] += count
        choice = result["choices"][0]
        text = choice["message"]["content"].strip()
        if choice["finish_reason"]=="length":
            text = text[:max((m.end() for m in re.finditer(r"[.!?](?=\s)",text)),default=0)]
        numbers = lambda value: set(re.findall(r"[0-9]+(?:[.,][0-9]+)*",value))
        if (choice["finish_reason"] in ("length","stop") and 25 <= len(text)<=550 and numbers(text)<=numbers(observations)
                and not re.search(r"(?i)https?://|[<>£$`]|password|command|execute|remediat|\bssh\b",text)):
            return text
    except (OSError,ValueError,KeyError,TypeError,IndexError,AttributeError):
        pass
    finally:
        call["duration_ms"] += (monotonic()-started)*1000
    return None


def ask(question, minutes, physical=False):
    global next_run, running
    with lock:
        if running or cooldown():
            seconds = cooldown() or 1
            raise HTTPException(429, f"Copilot busy. Retry in {seconds} second{'s' if seconds > 1 else ''}.")
        running = True
    try:
        with connect() as db:
            report = operations(db, minutes, detail=False,physical=physical)
        targets = resolve_targets(report["devices"], question)
        scope = targets or report["devices"]
        names = {d["name"] for d in scope}
        summary, topics, matches = context(report, question, targets)
        if "recovery" in matches:
            matches = ["recovery"] + [m for m in matches if m!="recovery"]
        choices = {}
        for topic in matches or topics:
            choices[topic] = (topic, topics[topic][1])
            if matches:
                label, advice = ALTERNATIVES[topic]
                choices[label] = (topic, advice)
        # An invalid target did not invoke a model. Allow immediate correction.
        with lock:
            next_run = monotonic() + COOLDOWN
        call = model_call("check", choices,
                          "Choose the best read-only check for the question from the listed options.",
                          {"question": question, "status": summary[:5], "options": list(choices),
                           "evidence": [topics[t][0][0][:80] for t in matches or topics if topics[t][0]][:4]})
        if call["status"] != "succeeded":
            export_usage(call)
            raise HTTPException(503, "The local advisory model could not complete the check. Retry shortly.")
        recommended, advice = choices[call["decision"]]
        evidence = []
        for topic in dict.fromkeys([*(matches or ["alarms", "traffic", "latency"]), recommended]):
            evidence.extend(topics[topic][0] or [f"No matching {topic} records in the available sample."])
        # A model recap based on a truncated set of values could contradict the
        # calculated result. Keep the advisory check, but display all measurements.
        briefing = None if len(targets) > 1 else explain(recommended,summary,evidence,call)
        export_usage(call)
        internal = sum(d["origin"] == "physical" for d in scope)
        label = "Simulated devices" if not internal else "Internal devices" if internal == len(scope) else "Internal and simulated devices"
        return {"briefing":briefing,"scope": label,
                "summary": summary, "evidence": evidence, "recommendation": advice,
                "context": {"targets":len(scope), "alarms":sum(a["device"] in names for a in report["alarms"]),
                            "discovered_links":sum(link["device"] in names for link in report["links"]),
                            "collector":report["collector"]["status"]},
                "model_focus": call["decision"], "at": report["at"], "minutes": minutes,
                "model": MODEL, "duration_ms": round(call["duration_ms"]), "cooldown": cooldown(),
                "input_tokens": call["input_tokens"], "output_tokens": call["output_tokens"]}
    finally:
        with lock:
            running = False
