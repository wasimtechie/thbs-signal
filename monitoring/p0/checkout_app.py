"""Private edge and checkout processes for the local synthetic application."""

import os
import re
from hmac import compare_digest
from threading import Lock
from time import monotonic_ns, sleep, time_ns
from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse

from checkout_telemetry import DATABASE, EDGE, checkout_log, post_checkout, span, span_id
from storage import SERVICE, TENANT, connect

edge = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
checkout = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
CONCURRENCY_LIMIT = 8
checkout_lock = Lock()
active_requests = 0


def internal_context(authorization: Annotated[str, Header()], traceparent: Annotated[str, Header()]):
    expected = f"Bearer {os.environ['PULSE_WORKLOAD_KEY']}"
    if not compare_digest(authorization.encode(), expected.encode()):
        raise HTTPException(401, "The internal checkout identity is required.")
    match = re.fullmatch(r"00-([0-9a-f]{32})-([0-9a-f]{16})-01", traceparent)
    if not match or any(int(value, 16) == 0 for value in match.groups()):
        raise HTTPException(400, "Invalid trace context.")
    return match.groups()


Context = Annotated[tuple, Depends(internal_context)]


@edge.get("/health")
@checkout.get("/health")
def health():
    return {"status": "ok"}


@edge.post("/checkout/{scenario}")
def edge_request(scenario: UUID, context: Context):
    return forward_checkout(f"/checkout/{scenario}", context, scenario)


@edge.post("/probe/checkout")
def edge_probe(context: Context):
    return forward_checkout("/probe/checkout", context)


def forward_checkout(path, context, scenario=None):
    trace, _ = context
    start, measured, current = time_ns(), monotonic_ns(), span_id()
    status, result = post_checkout("checkout-service", path, trace, current,
                                   os.environ["PULSE_WORKLOAD_KEY"])
    result["spans"].insert(0, span(EDGE, "POST /checkout edge", trace, current, None, start, 2, status >= 500,
                                   **{"http.response.status_code": status, **probe_attributes(scenario)}))
    result["duration_ms"] = (monotonic_ns() - measured) / 1_000_000
    return JSONResponse(result, status_code=status)


@checkout.post("/checkout/{scenario}")
def checkout_request(scenario: UUID, context: Context):
    return handle_probe(context, scenario)


@checkout.post("/probe/checkout")
def scheduled_probe(context: Context):
    return handle_probe(context)


def probe_attributes(scenario):
    return {"pulse.scenario.id": scenario} if scenario else {"pulse.probe.kind": "periodic"}


def handle_probe(context, scenario=None):
    global active_requests
    with checkout_lock:
        if active_requests >= CONCURRENCY_LIMIT:
            raise HTTPException(429, "The local checkout worker is at capacity.")
        active_requests += 1
        active = active_requests
    try:
        return read_order(context, scenario, active)
    finally:
        with checkout_lock:
            active_requests -= 1


def read_order(context, scenario, active):
    trace, parent = context
    start, current = time_ns(), span_id()
    db_start, db_span_id = time_ns(), span_id()
    with connect() as db:
        if scenario is None:
            order = db.execute(
                "SELECT state,true AS protected FROM checkout_orders WHERE tenant_id=%s AND reference='P0-001'",
                (TENANT,),
            ).fetchone()
        else:
            order = db.execute(
                """SELECT o.state, EXISTS(
                       SELECT 1 FROM checkout_protection p WHERE p.tenant_id=s.tenant_id AND p.scenario_id=s.id
                   ) AS protected
                   FROM scenarios s JOIN checkout_orders o ON o.tenant_id=s.tenant_id AND o.reference='P0-001'
                   WHERE s.tenant_id=%s AND s.id=%s AND s.source='collector' AND s.trace_id=%s""",
                (TENANT, scenario, trace),
            ).fetchone()
    if not order:
        raise HTTPException(404, "Checkout probe scenario was not found.")
    database = span(DATABASE, "SELECT checkout order", trace, db_span_id, current, db_start, 3,
                    **{"db.system.name": "postgresql", **probe_attributes(scenario)})
    try:
        policy_status, _ = post_checkout("sandbox-service", "/policy/ready", trace, current,
                                         os.environ["PULSE_WORKLOAD_KEY"])
    except (OSError, ValueError):
        policy_status = 0
    # A captured lab fault drives the failed replay. The actual order query still runs.
    failed = not order["protected"] or order["state"] != "ready" or policy_status != 200
    if not order["protected"]:
        sleep(0.35)
    status = 503 if failed else 200
    service = span(SERVICE, "POST /checkout", trace, current, parent, start, 2, failed, **{
        "http.response.status_code": status, "pulse.fault.injected": not order["protected"],
        "pulse.order_policy.http_status": policy_status, "pulse.order_policy.instrumented": False,
        **probe_attributes(scenario),
    })
    return JSONResponse({"spans": [service, database], "log": checkout_log(trace, current, scenario, failed),
                         "active_requests": active, "concurrency_limit": CONCURRENCY_LIMIT},
                        status_code=status)
