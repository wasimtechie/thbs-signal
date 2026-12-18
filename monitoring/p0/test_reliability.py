"""Integration tests with isolated PostgreSQL tables and an in-memory webhook."""

import asyncio
import os
import sqlite3
import unittest
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch
from uuid import UUID, uuid4

from fastapi import Request

import alert_delivery
import alert_receiver
import reliability as monitor
from storage import TENANT, connect


class Reliability(unittest.TestCase):
    def setUp(self):
        self.db = connect()
        self.addCleanup(self.db.close)
        self.addCleanup(self.db.rollback)
        self.db.execute("SET LOCAL search_path = pg_temp")
        for name in ("reliability_cases", "field_watch", "alert_deliveries",
                     "field_assist_requests", "network_telemetry_outbox"):
            # Preserve actual migration constraints, partial indexes and defaults.
            self.db.execute(f"CREATE TEMP TABLE {name} (LIKE public.{name} INCLUDING ALL)")
        self.origin = datetime.now(timezone.utc) - timedelta(seconds=120)
        self.journey = uuid4().hex

    def at(self, t):
        return self.origin + timedelta(seconds=t)

    def probe(self, t, ready=True):
        monitor.observe(self.db, self.at(t), ready, 5)

    def cases(self):
        return monitor.snapshot(self.db)["cases"]

    def evidence(self, t, operation, status, *, delivered=True):
        item = SimpleNamespace(id=uuid4(), operation=operation,
                               journey=self.journey if operation != "health" else None)
        self.db.execute("""INSERT INTO field_assist_requests
            (tenant_id,id,started_at,operation,method,channel,status,duration_us,db_calls,omitted,journey)
            VALUES (%s,%s,%s,%s,%s,'browser',%s,710,1,0,%s)""",
            (TENANT, item.id, self.at(t), operation, "POST" if operation == "visit.submit" else "GET",
             status, item.journey))
        self.db.execute("""INSERT INTO network_telemetry_outbox (tenant_id,id,payloads,delivered_at)
            VALUES (%s,%s,'{}',%s)""", (TENANT, item.id, self.at(t) if delivered else None))
        monitor.on_visit(self.db, item)
        return item.id.hex

    def test_probe_streaks_ignore_old_reports_and_require_two_good_reads(self):
        self.probe(60)
        self.probe(70, False)
        self.probe(70, False)
        self.probe(65, False)
        self.assertEqual(self.cases(), [])
        self.probe(80, False)
        self.probe(90, False)
        case, = self.cases()
        self.assertEqual(case["opened_at"], self.at(70))
        self.assertEqual(case["kind"], "availability")
        self.assertEqual(monitor.snapshot(self.db)["status"], "unreachable")
        self.assertEqual(len(case["alerts"]), 1)
        self.probe(100)
        self.probe(100)
        self.assertEqual(self.cases()[0]["state"], "open")
        self.probe(110)
        self.probe(120)
        done, = self.cases()
        self.assertEqual(done["id"], case["id"])
        self.assertEqual(done["recovered_at"], self.at(110))
        self.assertCountEqual([a["phase"] for a in done["alerts"]], ["opened", "recovered"])

    def test_observer_silence_breaks_streak_without_declaring_an_outage(self):
        self.probe(0, False)
        monitor.sweep(self.db, self.at(50))
        self.assertEqual(self.cases(), [])
        monitor.sweep(self.db, self.at(51))
        monitor.sweep(self.db, self.at(60))
        case, = self.cases()
        self.assertEqual(case["kind"], "probe")
        self.assertEqual(monitor.snapshot(self.db)["status"], "unknown")
        self.probe(100, False)
        case, = self.cases()
        self.assertEqual(case["state"], "recovered")
        self.assertEqual(monitor.watch(self.db)["failures"], 1)

    def test_idle_is_healthy_but_late_export_creates_a_telemetry_case(self):
        self.evidence(0, "health", 200)
        for t in (0, 30, 60, 90):
            self.probe(t)
            monitor.sweep(self.db, self.at(t))
        self.assertEqual(self.cases(), [])
        self.evidence(100, "health", 200, delivered=False)
        self.probe(110)
        monitor.sweep(self.db, self.at(110))
        summary = monitor.snapshot(self.db)
        self.assertEqual(summary["status"], "reachable")
        self.assertEqual(summary["telemetry"], "stale")
        case, = summary["cases"]
        self.assertEqual(case["kind"], "telemetry")
        self.evidence(115, "health", 200)
        monitor.sweep(self.db, self.at(120))
        self.assertEqual(monitor.snapshot(self.db)["telemetry"], "fresh")
        self.assertEqual(self.cases()[0]["state"], "recovered")

    def test_visit_requires_a_fresh_read_despite_reordered_events(self):
        self.evidence(55, "dashboard", 200)
        failure = self.evidence(40, "visit.submit", 500)
        self.evidence(30, "visit.submit", 201)
        self.evidence(45, "visit.submit", 422)
        case, = self.cases()
        self.assertEqual(case["first_trace"], failure)
        self.assertEqual(case["state"], "open")
        self.evidence(60, "visit.submit", 201)
        self.evidence(50, "visit.open", 200)
        self.assertEqual(self.cases()[0]["state"], "verifying")
        self.evidence(62, "visit.submit", 503)
        self.assertEqual(self.cases()[0]["state"], "open")
        self.assertIsNone(self.cases()[0]["accepted_at"])
        self.evidence(63, "visit.submit", 201)
        self.evidence(64, "visit.open", 503)
        self.assertEqual(self.cases()[0]["state"], "open")
        final = self.evidence(70, "visit.open", 200)
        self.evidence(65, "visit.open", 500)
        self.evidence(72, "visit.open", 200)
        done, = self.cases()
        self.assertEqual(done["id"], case["id"])
        self.assertEqual(done["state"], "recovered")
        self.assertEqual(done["final_trace"], final)
        self.assertEqual(len(done["alerts"]), 2)

    def test_poll_replay_and_field_only_scope(self):
        key = uuid4()
        for t, opened in [(10, True), (20, True), (30, False), (40, False), (10, True)]:
            monitor.on_poll(self.db, SimpleNamespace(device="test-router", at=self.at(t)), key, opened)
        case, = self.cases()
        self.assertEqual(case["state"], "recovered")
        self.assertEqual(case["id"], key)
        self.assertEqual(len(case["alerts"]), 2)
        self.assertEqual(monitor.snapshot(self.db, field_only=True)["cases"], [])
        next_key = uuid4()
        monitor.on_poll(self.db, SimpleNamespace(device="test-router", at=self.at(50)), next_key, True)
        monitor.on_poll(self.db, SimpleNamespace(device="test-router", at=self.at(60)), key, False)
        current, previous = self.cases()
        self.assertEqual(current["id"], next_key)
        self.assertEqual(current["state"], "open", "An earlier episode's clear cannot close a new one")
        self.assertEqual(previous["state"], "recovered")

    def test_lost_webhook_response_reuses_receipt_before_sending_recovery(self):
        self.probe(1, False)
        self.probe(2, False)
        self.probe(3)
        self.probe(4)
        case, = self.cases()
        ids = {a["phase"]: a["id"] for a in case["alerts"]}
        self.assertNotEqual(ids["opened"], ids["recovered"])
        memory = sqlite3.connect(":memory:")
        self.addCleanup(memory.close)
        receipts = []

        async def deliver(request):
            async def receive():
                return {"type": "http.request", "body": request.data}
            headers = [(key.lower().encode(), value.encode()) for key, value in request.header_items()]
            return await alert_receiver.webhook(Request({"type": "http", "headers": headers}, receive))

        def local_receiver(request, timeout):
            self.assertEqual(request.full_url, alert_delivery.SANDBOX_URL)
            receipts.append(asyncio.run(deliver(request)))
            if len(receipts) == 1:
                raise OSError("Acknowledgement lost after storage")
            return nullcontext(SimpleNamespace(status=200))

        async def initialize():
            async with alert_receiver.lifespan(alert_receiver.app):
                pass

        with patch.object(alert_receiver.sqlite3, "connect", return_value=memory), \
                patch.object(alert_receiver, "closing", nullcontext), \
                patch.object(alert_delivery, "connect", return_value=nullcontext(self.db)), \
                patch.object(alert_delivery, "build_opener", return_value=SimpleNamespace(open=local_receiver)), \
                patch.dict(os.environ, PULSE_ALERT_SIGNING_KEY="temporary-local-test"):
            asyncio.run(initialize())
            self.assertTrue(alert_delivery.dispatch_once())
            self.assertFalse(alert_delivery.dispatch_once(), "Recovery must wait for opening alert retry")
            self.db.execute("UPDATE alert_deliveries SET next_attempt=now() WHERE status='retrying'")
            self.assertTrue(alert_delivery.dispatch_once())
            self.assertTrue(alert_delivery.dispatch_once())
            self.assertFalse(alert_delivery.dispatch_once())
        self.assertEqual([UUID(r["event_id"]) for r in receipts],
                         [UUID(ids["opened"]), UUID(ids["opened"]), UUID(ids["recovered"])])
        self.assertEqual([r["duplicate"] for r in receipts], [False, True, False])
        self.assertEqual(memory.execute("SELECT count(*) FROM receipts").fetchone()[0], 2)
        done, = self.cases()
        self.assertEqual({a["phase"]: (a["status"], a["attempts"]) for a in done["alerts"]},
                         {"opened": ("delivered", 2), "recovered": ("delivered", 1)})


if __name__ == "__main__":
    unittest.main()
