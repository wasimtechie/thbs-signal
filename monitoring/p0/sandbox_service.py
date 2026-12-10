"""Private synthetic policy, catalogue and recovery receipt endpoints."""

import os
import sqlite3
from contextlib import asynccontextmanager, closing
from hmac import compare_digest
from pathlib import Path
from time import time_ns
from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from checkout_app import Context
from checkout_telemetry import SCOPE, attribute, resource, span, span_id
from storage import CATALOGUE

RECEIPTS = "/var/lib/pulse-effects/receipts.sqlite"


@asynccontextmanager
async def lifespan(_):
    Path(RECEIPTS).parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(RECEIPTS)) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS receipts (id text PRIMARY KEY,digest text NOT NULL,deliveries integer NOT NULL)")
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/policy/ready")
def policy(_context: Context):
    return {"ready": True}


@app.post("/catalogue/failure")
def catalogue(context: Context):
    trace, _ = context
    started, current = time_ns(), span_id()
    fields = {"http.response.status_code": 503, "pulse.fault.injected": True}
    log = {"resource": resource(CATALOGUE), "scopeLogs": [{"scope": SCOPE, "logRecords": [{
        "timeUnixNano": str(time_ns()), "traceId": trace, "spanId": current,
        "severityNumber": 17, "severityText": "ERROR",
        "body": {"stringValue": "Independent catalogue synthetic application failed"},
        "attributes": [attribute("pulse.fault.injected", True)],
    }]}]}
    return JSONResponse({"spans": [span(CATALOGUE, "POST /catalogue/failure", trace, current, None, started, 2,
                                       True, **fields)], "log": log}, status_code=503)


def recovery_identity(authorization: Annotated[str, Header()]):
    expected = f"Bearer {os.environ['PULSE_RECOVERY_KEY']}"
    if not compare_digest(authorization.encode(), expected.encode()):
        raise HTTPException(401, "A sandbox recovery identity is required.")


class Receipt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    payload_hash: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


@app.put("/recovery/receipts/{job_id}", dependencies=[Depends(recovery_identity)])
def reserve(job_id: UUID, body: Receipt):
    with closing(sqlite3.connect(RECEIPTS)) as db, db:
        first = db.execute("INSERT OR IGNORE INTO receipts VALUES (?,?,1)",
                           (str(job_id), body.payload_hash)).rowcount == 1
        if not first:
            updated = db.execute("UPDATE receipts SET deliveries=deliveries+1 WHERE id=? AND digest=?",
                                 (str(job_id), body.payload_hash)).rowcount
            if not updated:
                raise HTTPException(409, "A different scope already has this receipt identifier.")
    return {"receipt_id": str(job_id), "replayed": not first}
