"""Send minimal checkout and local incident notifications from the durable alert outbox."""

import hashlib
import hmac
import json
import logging
import os
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from psycopg.types.json import Jsonb

from checkout_telemetry import SCOPE, attribute, resource
from storage import SERVICE, TENANT, connect, stable

SANDBOX_URL = "http://alert-receiver:8000/webhook"
EVENTS = {
    "checkout.degraded": ("warning", "Synthetic checkout breached its threshold"),
    "checkout.recovered": ("info", "Approved checkout fallback passed its postcheck"),
}
MAX_ATTEMPTS = 5


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def destination():
    url = os.getenv("PULSE_ALERT_WEBHOOK_URL") or SANDBOX_URL
    parsed = urlsplit(url)
    if url != SANDBOX_URL and (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                               or parsed.password is not None or parsed.fragment):
        raise ValueError("Configure an HTTPS webhook URL without embedded credentials or a fragment.")
    return url, "Sandbox webhook" if url == SANDBOX_URL else "Configured HTTPS webhook"


def signature(key, timestamp, body):
    return hmac.new(key.encode(), timestamp.encode() + b"." + body, hashlib.sha256).hexdigest()


def route_hash(url):
    return hashlib.sha256(url.encode()).hexdigest()


def queue_alert(db, scenario, event_type, occurred_at):
    try:
        url, label = destination()
        status, error = "queued", None
    except ValueError:
        url, label = "", "Configured HTTPS webhook"
        status, error = "failed", "Invalid webhook configuration"
    alert_id = stable(event_type, scenario)
    severity, message = EVENTS[event_type]
    body = {"schema_version": 1, "event_id": str(alert_id), "incident_id": str(stable("checkout-incident", scenario)),
            "event_type": event_type, "service": SERVICE, "severity": severity, "summary": message,
            "environment": "p0-sandbox", "observed_at": occurred_at.isoformat()}
    db.execute(
        """INSERT INTO alert_deliveries
           (tenant_id,id,scenario_id,event_type,destination,route_hash,payload,status,last_error)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
        (TENANT, alert_id, scenario, event_type, label, route_hash(url), Jsonb(body), status, error),
    )


def send_alert(url, event):
    body = json.dumps(event["payload"], sort_keys=True, separators=(",", ":")).encode()
    timestamp = str(int(time.time()))
    request = Request(url, data=body, method="POST", headers={
        "Content-Type": "application/json", "Idempotency-Key": str(event["id"]), "X-Signal-Timestamp": timestamp,
        "X-Signal-Signature": "sha256=" + signature(os.environ["PULSE_ALERT_SIGNING_KEY"], timestamp, body),
        "User-Agent": "Network-Pulse-P0",
    })
    try:
        with build_opener(NoRedirects()).open(request, timeout=5) as response:
            return response.status
    except HTTPError as error:
        with error:
            return error.code


def delivery_telemetry(db, event, attempt, state, http_status):
    fields = [attribute("alert.id", event["id"]), attribute("alert.event_type", event["event_type"]),
              attribute("alert.delivery.status", state), attribute("alert.delivery.attempt", attempt)]
    if http_status is not None:
        fields.append(attribute("http.response.status_code", http_status))
    record = {"timeUnixNano": str(time.time_ns()), "severityNumber": 9 if state == "delivered" else 13,
              "severityText": "INFO" if state == "delivered" else "WARN",
              "body": {"stringValue": ("Incident" if event.get("case_id") else "Checkout") + " webhook delivery " + state}, "attributes": fields}
    logs = {"resourceLogs": [{"resource": resource("pulse-alert-dispatcher"),
                             "scopeLogs": [{"scope": SCOPE, "logRecords": [record]}]}]}
    db.execute("INSERT INTO network_telemetry_outbox (tenant_id,id,payloads) VALUES (%s,%s,%s)",
               (TENANT, stable(str(attempt), event["id"]), Jsonb({"logs": logs})))


def dispatch_once():
    with connect() as db:
        event = db.execute(
            """SELECT * FROM alert_deliveries a WHERE tenant_id=%s AND status IN ('queued','retrying')
               AND next_attempt<=now() AND (event_type<>'case.recovered' OR NOT EXISTS (
                 SELECT FROM alert_deliveries b WHERE b.tenant_id=a.tenant_id AND b.case_id=a.case_id
                 AND b.event_type='case.opened' AND b.status IN ('queued','retrying')))
               ORDER BY next_attempt LIMIT 1 FOR UPDATE SKIP LOCKED""", (TENANT,),
        ).fetchone()
        if not event:
            return False
        attempt, http_status = event["attempts"] + 1, None
        try:
            url = SANDBOX_URL if event.get("case_id") else destination()[0]
        except ValueError:
            url = ""
        if not url or not hmac.compare_digest(route_hash(url), event["route_hash"]):
            state, error = "failed", "Webhook destination changed or is invalid"
        else:
            try:
                http_status = send_alert(url, event)
            except OSError:
                pass
            if http_status and 200 <= http_status < 300:
                state, error = "delivered", None
            else:
                retryable = http_status is None or http_status in (408, 429) or http_status >= 500
                state = "retrying" if retryable and attempt < MAX_ATTEMPTS else "failed"
                error = f"Receiver returned HTTP {http_status}" if http_status else "Webhook connection failed"
        db.execute(
            """UPDATE alert_deliveries SET status=%s,attempts=%s,last_http_status=%s,last_error=%s,
               delivered_at=CASE WHEN %s='delivered' THEN clock_timestamp() END,
               next_attempt=now() + %s * interval '1 second' WHERE tenant_id=%s AND id=%s""",
            (state, attempt, http_status, error, state, min(60, 2 ** attempt), TENANT, event["id"]),
        )
        delivery_telemetry(db, event, attempt, state, http_status)
    return True


if __name__ == "__main__":
    from datetime import datetime, timezone
    from reliability import sweep
    logging.basicConfig(level=logging.INFO)
    next_sweep = 0
    while True:
        if time.monotonic() >= next_sweep:
            next_sweep = time.monotonic() + 5
            try:
                with connect() as db:
                    sweep(db, datetime.now(timezone.utc))
            except Exception:
                logging.getLogger("p0-alerts").exception("Health monitor unavailable.")
        try:
            dispatch_once()
        except Exception:
            logging.getLogger("p0-alerts").exception("Alert dispatcher will retry pending work.")
        time.sleep(1)
