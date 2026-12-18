"""Run in the local API container. The overview test uses only temporary tables."""

import unittest
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from field_assist import journey_summary, overview, traffic
from storage import TENANT, connect


def event(operation, second, outcome):
    return dict(operation=operation, started_at=datetime(2026, 1, 1, tzinfo=timezone.utc)
                + timedelta(seconds=second), outcome=str(outcome), trace_id=uuid4().hex)


class JourneyState(unittest.TestCase):
    def test_draft_or_offline_is_not_a_failed_submission(self):
        result = journey_summary([event("visit.outcome", 0, "succeeded")])
        self.assertEqual(result["state"], "pending")
        self.assertEqual(result["attempts"], 0)
        self.assertEqual(result["failures"], 0)
        self.assertIsNone(result["verified_at"])

    def test_unrelated_success_cannot_mask_a_failed_submit(self):
        failed = event("visit.submit", 4, 500)
        result = journey_summary([event("dashboard", 5, 200), failed, event("visit.test", 6, "succeeded")])
        self.assertEqual(result["state"], "submit_failed")
        self.assertEqual(result["submit_trace_id"], failed["trace_id"])
        self.assertIsNone(result["submitted_at"])

    def test_retry_requires_fresh_supervisor_read(self):
        items = [event("visit.open", 1, 200), event("visit.submit", 2, 422),
                 event("visit.submit", 3, 201), event("visit.submit", 4, 201)]
        self.assertEqual(journey_summary(items)["state"], "accepted")
        items.append(event("visit.open", 5, 503))
        self.assertEqual(journey_summary(items)["state"], "read_failed")
        read = event("visit.open", 6, 200)
        result = journey_summary([read, *reversed(items), event("visit.test", 7, "succeeded")])
        self.assertEqual(result["state"], "verified")
        self.assertEqual(result["attempts"], 3)
        self.assertEqual(result["failures"], 1)
        self.assertEqual(result["verified_at"], read["started_at"])
        self.assertEqual(result["read_trace_id"], read["trace_id"])

    def test_ambiguous_or_missing_receipt(self):
        self.assertEqual(journey_summary([event("visit.open", 4, 200)])["state"], "unknown")
        self.assertEqual(journey_summary([event("visit.submit", 4, 302)])["state"], "unknown")
        for events in ([event("visit.submit", 4, 201), event("visit.submit", 4, 500)],
                       [event("visit.submit", 4, 500), event("visit.submit", 4, 201)]):
            self.assertEqual(journey_summary(events)["state"], "submit_failed")


class JourneyOverview(unittest.TestCase):
    def test_both_sources_and_fair_history_limit(self):
        db = connect()
        try:
            db.execute("SET LOCAL search_path = pg_temp")
            for table in ("field_assist_requests", "needle_mobile_calls", "network_telemetry_outbox"):
                db.execute(f"CREATE TEMP TABLE {table} AS SELECT * FROM public.{table} WITH NO DATA")
            start = datetime.now(timezone.utc) - timedelta(minutes=5)
            draft, failed, recovered = [uuid4().hex for _ in range(3)]

            def submit(journey, second, status, operation="visit.submit"):
                db.execute("""INSERT INTO field_assist_requests
                              (tenant_id,id,journey,started_at,operation,status,duration_us)
                              VALUES (%s,%s,%s,%s,%s,%s,1000)""",
                           (TENANT, uuid4(), journey, start + timedelta(seconds=second), operation, status))

            db.execute("""INSERT INTO needle_mobile_calls
                          (tenant_id,id,platform,journey,operation,received_at,outcome,duration_us)
                          VALUES (%s,%s,'ios',%s,'visit.outcome',%s,'succeeded',22000)""",
                       (TENANT, uuid4(), draft, start))
            submit(failed, 1, 500)
            for second in range(2, 105):
                submit(failed, second, 200, "dashboard")
            submit(recovered, 1, 422)
            for second in range(2, 22):
                submit(recovered, second, 201)
            submit(recovered, 22, 200, "visit.open")

            submit(None, 105, 500, "health")
            series = traffic(db, "15m")
            self.assertEqual(series["total"], 126)
            self.assertAlmostEqual(series["summary"]["requests"], 126/900)
            self.assertAlmostEqual(series["summary"]["errors"], 200/126)
            self.assertEqual(series["summary"]["latency"], 1.0)
            self.assertAlmostEqual(sum(point["requests"] * 60 for point in series["points"]),126)
            result = overview(db)
            journeys = result["journeys"]
            self.assertEqual(journeys[draft]["state"], "pending")
            self.assertEqual(journeys[failed]["state"], "submit_failed")
            self.assertEqual(journeys[failed]["event_count"], 104)
            self.assertEqual(journeys[recovered]["state"], "verified")
            self.assertEqual(journeys[recovered]["attempts"], 21)
            self.assertEqual(journeys[recovered]["failures"], 1)
            self.assertEqual(result["totals"]["visits"], 1)
            self.assertLessEqual(len(result["events"]), 33)
            self.assertIn(journeys[failed]["submit_trace_id"], {e["trace_id"] for e in result["events"]})
        finally:
            db.rollback()
            db.close()


if __name__ == "__main__":
    unittest.main()
