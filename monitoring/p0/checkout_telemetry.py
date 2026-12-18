"""OTLP encoders for measured checkout and agent activity."""

import json
import os
from time import time_ns
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

from storage import SERVICE

SCOPE = {"name": "network-pulse.checkout"}
EDGE = "bt-p0-edge"
DATABASE = "bt-p0-database"
TRIAGE = "bt-p0-triage"


def span_id():
    return uuid4().hex[:16]


def attribute(name, value):
    if isinstance(value, bool):
        encoded = {"boolValue": value}
    elif isinstance(value, int):
        encoded = {"intValue": str(value)}
    elif isinstance(value, float):
        encoded = {"doubleValue": value}
    else:
        encoded = {"stringValue": str(value)}
    return {"key": name, "value": encoded}


def resource(service):
    return {"attributes": [
        attribute("service.name", service), attribute("deployment.environment.name", os.getenv("PULSE_ENVIRONMENT", "p0-sandbox")),
    ]}


def span(service, name, trace, current, parent, start, kind, error=False, **fields):
    value = {
        "traceId": trace, "spanId": current, "name": name, "kind": kind,
        "startTimeUnixNano": str(start), "endTimeUnixNano": str(max(time_ns(), start + 1)),
        "status": {"code": 2 if error else 1},
        "attributes": [attribute(key, value) for key, value in fields.items()],
    }
    if parent:
        value["parentSpanId"] = parent
    return {"resource": resource(service), "scopeSpans": [{"scope": SCOPE, "spans": [value]}]}


def checkout_log(trace, current, scenario, failed):
    message = ("Checkout returned HTTP 503 under the simulated transport fault"
               if failed else "Checkout order verified")
    return {"resource": resource(SERVICE), "scopeLogs": [{"scope": SCOPE, "logRecords": [{
        "timeUnixNano": str(time_ns()), "traceId": trace, "spanId": current,
        "severityNumber": 17 if failed else 9, "severityText": "ERROR" if failed else "INFO",
        "body": {"stringValue": message}, "attributes": [
            attribute("pulse.scenario.id", scenario) if scenario else attribute("pulse.probe.kind", "periodic"),
        ],
    }]}]}


def metric_sample(duration_ms, status, active, limit):
    now = str(time_ns())
    values = [
        ("duration", "ms", float(duration_ms)),
        ("failed", "1", float(status == 0 or status >= 400)),
    ]
    if status:
        values.append(("http_status", "1", float(status)))
    if limit:
        values.append(("saturation", "%", 100.0 * active / limit))
    return {"resourceMetrics": [{"resource": resource(SERVICE), "scopeMetrics": [{
        "scope": SCOPE, "metrics": [{
            "name": f"pulse.checkout.probe.{name}", "unit": unit,
            "gauge": {"dataPoints": [{"timeUnixNano": now, "asDouble": value}]},
        } for name, unit, value in values],
    }]}]}


def unavailable_log():
    return {"resourceLogs": [{"resource": resource(SERVICE), "scopeLogs": [{"scope": SCOPE, "logRecords": [{
        "timeUnixNano": str(time_ns()), "severityNumber": 17, "severityText": "ERROR",
        "body": {"stringValue": "Scheduled probe could not complete an HTTP request to checkout"},
        "attributes": [attribute("pulse.probe.kind", "periodic"), attribute("pulse.probe.outcome", "unavailable")],
    }]}]}]}


def post_checkout(host, path, trace, parent, key):
    request = Request(f"http://{host}:8000{path}", method="POST", data=b"", headers={
        "Authorization": f"Bearer {key}", "traceparent": f"00-{trace}-{parent}-01",
    })
    try:
        with urlopen(request, timeout=3) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        with error:
            if error.code != 503:
                raise
            return error.code, json.load(error)
