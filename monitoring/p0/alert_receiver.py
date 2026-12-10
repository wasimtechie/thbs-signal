"""Independent signed webhook receiver for the local P0 acceptance sandbox."""

import hashlib
import json
import os
import sqlite3
import time
from contextlib import asynccontextmanager, closing
from hmac import compare_digest
from uuid import UUID

from fastapi import FastAPI, HTTPException, Request

from alert_delivery import signature

DATABASE = "/var/lib/pulse-alerts/receipts.sqlite"


@asynccontextmanager
async def lifespan(_):
    with closing(sqlite3.connect(DATABASE)) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS receipts (
                       event_id text PRIMARY KEY, body_hash text NOT NULL, received_at integer NOT NULL)""")
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/webhook")
async def webhook(request: Request):
    timestamp = request.headers.get("X-Signal-Timestamp", "")
    event_id = request.headers.get("Idempotency-Key", "")
    supplied = request.headers.get("X-Signal-Signature", "")
    if (not timestamp.isascii() or not timestamp.isdecimal() or len(timestamp) > 12
            or abs(int(time.time()) - int(timestamp)) > 300):
        raise HTTPException(401, "Webhook timestamp rejected.")
    body = bytearray()
    async for part in request.stream():
        body.extend(part)
        if len(body) > 2048:
            raise HTTPException(413, "Webhook body is too large.")
    expected = "sha256=" + signature(os.environ["PULSE_ALERT_SIGNING_KEY"], timestamp, body)
    if not compare_digest(expected.encode(), supplied.encode()):
        raise HTTPException(401, "Webhook signature rejected.")
    try:
        event = json.loads(body)
        if str(UUID(event["event_id"])) != event_id:
            raise ValueError("Webhook ID mismatch")
    except (TypeError, KeyError, ValueError):
        raise HTTPException(422, "Webhook event is invalid.") from None
    digest = hashlib.sha256(body).hexdigest()
    with closing(sqlite3.connect(DATABASE)) as db, db:
        inserted = db.execute("INSERT OR IGNORE INTO receipts VALUES (?,?,?)",
                              (event_id, digest, int(time.time()))).rowcount > 0
        previous = db.execute("SELECT body_hash FROM receipts WHERE event_id=?", (event_id,)).fetchone()[0]
        if previous != digest:
            raise HTTPException(409, "Webhook ID already identifies a different event.")
    return {"event_id": event_id, "duplicate": not inserted}
