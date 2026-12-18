"""Allowlisted Field Assist call receipts and local telemetry export."""

from time import time_ns
from typing import Annotated, Literal
from uuid import UUID

from psycopg.types.json import Json, Jsonb
from pydantic import BaseModel, ConfigDict, Field, JsonValue

from checkout_telemetry import attribute, resource, span, span_id
from field_assist import Journey
from storage import TENANT, stable

SERVICE = "field-assist-mobile"
SCOPE = {"name": "signal.field-assist.needle"}
MAX_CALL_BYTES = 32 * 1024


class ToolProposal(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Annotated[str, Field(min_length=1, max_length=100)]
    arguments: dict[str, JsonValue]


class CallDetails(BaseModel):
    model_config = ConfigDict(extra="forbid")
    input: Annotated[str, Field(max_length=2048)]
    output: Annotated[list[ToolProposal], Field(max_length=16)] | None
    truncated: bool = False


class MobileCall(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    platform: Literal["ios", "android", "macos-test"]
    operation: Literal["visit.outcome", "visit.test", "form.extract", "readiness.check"]
    outcome: Literal["succeeded", "failed", "cancelled"]
    duration_us: Annotated[int, Field(strict=True, ge=0, le=1_800_000_000)]
    proposals: Annotated[int, Field(strict=True, ge=0, le=100)] | None = None
    confidence: Annotated[float, Field(strict=True, ge=0, le=1)] | None = None
    details: CallDetails | None = None
    journey: Journey | None = None


def signals(call, trace):
    received = time_ns()
    fields = {"gen_ai.request.model": "needle3", "field_assist.platform": call.platform,
              "needle.operation": call.operation, "needle.outcome": call.outcome}
    if call.proposals is not None:
        fields["needle.proposals"] = call.proposals
    if call.confidence is not None:
        fields["needle.confidence"] = call.confidence
    trace_span = span(SERVICE, "Needle 3 " + call.operation, trace, span_id(), None,
                      received - max(1, call.duration_us * 1000), 1, call.outcome == "failed", **fields)
    trace_span["scopeSpans"][0]["scope"] = SCOPE
    trace_span["scopeSpans"][0]["spans"][0]["endTimeUnixNano"] = str(received)
    metric_attributes = [attribute(key, value) for key, value in fields.items()
                         if key not in ("needle.proposals", "needle.confidence")]
    return {
        "traces": {"resourceSpans": [trace_span]},
        "metrics": {"resourceMetrics": [{"resource": resource(SERVICE), "scopeMetrics": [{
            "scope": SCOPE, "metrics": [{"name": "needle.mobile.duration", "unit": "ms", "gauge": {"dataPoints": [{
                "attributes": metric_attributes, "timeUnixNano": str(received), "asDouble": call.duration_us / 1000,
            }]}}],
        }]}]},
    }


def accept(db, call):
    receipt = stable(f"field-assist-mobile:{call.id}")
    details = Json(call.details.model_dump(mode="json")) if call.details is not None else None
    row = db.execute(
        """INSERT INTO needle_mobile_calls (tenant_id,id,platform,operation,outcome,duration_us,proposals,confidence,details,journey)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id""",
        (TENANT, receipt, call.platform, call.operation, call.outcome, call.duration_us,
         call.proposals, call.confidence, details, call.journey),
    ).fetchone()
    if row:
        db.execute("INSERT INTO network_telemetry_outbox (tenant_id,id,payloads) VALUES (%s,%s,%s)",
                   (TENANT, receipt, Jsonb(signals(call, receipt.hex))))
    return {"trace_id": receipt.hex}


def trace_details(db, receipt):
    return db.execute(
        "SELECT confidence, details FROM needle_mobile_calls WHERE tenant_id=%s AND id=%s",
        (TENANT, receipt),
    ).fetchone()


def recent(db):
    return db.execute(
        """SELECT replace(c.id::text,'-','') AS trace_id,c.platform,c.operation,c.outcome,
                  c.duration_us,c.proposals,c.confidence,c.received_at,o.delivered_at
           FROM needle_mobile_calls c LEFT JOIN network_telemetry_outbox o ON (o.tenant_id,o.id)=(c.tenant_id,c.id)
           WHERE c.tenant_id=%s ORDER BY c.received_at DESC,c.id DESC LIMIT 30""", (TENANT,),
    ).fetchall()
