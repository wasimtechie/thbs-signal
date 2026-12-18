"""Regression checks for device selection, partial measurements and ranking."""
from unittest import TestCase
from unittest.mock import patch

from fastapi import HTTPException
import network_copilot as copilot
from network_lab import utc_now


class Comparisons(TestCase):
    def setUp(self):
        self.first = "lab-router-01"
        self.second = "lab-router-05"
        self.other = "lab-router-010"
        devices = [
            {"name": name, "status": "reachable", "origin": None,
             "stats": {"p95_ms": latency, "latency_samples": 12, "combined_bps": 2000,
                       "traffic_samples": 11, "polls": 13, "ok": 12, "availability": 92.31},
             "last_reading": None, "profile": {"interface": "test"}, "upstream": None}
            for name, latency in ((self.first, 13.62), (self.second, 18.14), (self.other, 900))
        ]
        self.report = {
            "devices": devices, "at": utc_now(), "collector": {"status": "online"}, "exports": {"pending": 0},
            "groups": [], "events": [], "links": [{"device": self.other}],
            "alarms": [{"device": self.other, "state": "open"}],
            "incidents": [{"device": self.other, "status": "open", "title": "Unrelated"}],
        }

    def test_all_requested_devices_ranked_in_either_order(self):
        for a, b in ((self.first, self.second), (self.second, self.first)):
            q = f"Compare the p95 latency of {a.upper()} and {b}. Which is higher?"
            summary, topics, matches = copilot.context(self.report, q)
            self.assertEqual(matches, ["latency"])
            self.assertIn("2/2", summary[0])
            self.assertIn("0 active alarms and 0 unresolved incidents", summary[1])
            rows = topics["latency"][0]
            self.assertEqual(len(rows), 3)
            self.assertIn(f"{self.second} · highest", rows[0])
            self.assertIn("18.14 ms", rows[1])
            self.assertIn("13.62 ms", rows[2])
            self.assertIn("12 samples", rows[2])
            self.assertNotIn(self.other, str(rows))

    def test_exact_name_and_duplicated_identifier(self):
        self.assertEqual([d["name"] for d in copilot.resolve_targets(
            self.report["devices"], f"Is {self.other} online? Check {self.other}.")], [self.other])

    def test_reject_unknown_partial_or_inaccessible_targets(self):
        for question in ("Is lab-router-9 alive?", "p95 for 10.1.2.3", "status of missing",
                         f"Compare {self.first} to lab-router-99", f"{self.first}.unknown latency?",
                         f"Compare {self.second} and ghost", f"latency of {self.second}_1"):
            with self.subTest(question=question), self.assertRaises(HTTPException) as failure:
                copilot.context(self.report, question)
            self.assertEqual(failure.exception.status_code, 422)

    def test_incomplete_comparison_and_ties(self):
        q = f"Compare p95, traffic and availability for {self.first} and {self.second}."
        self.report["devices"][1]["stats"]["latency_samples"] = 0
        _, topics, _ = copilot.context(self.report, q)
        self.assertIn("Cannot rank", topics["latency"][0][0])
        self.assertIn(f"{self.second} · no", topics["latency"][0][-1])
        for key, sample_count in (("traffic", 11), ("availability", 13)):
            rows = topics[key][0]
            self.assertIn("tied for highest", rows[0])
            self.assertIn(f"{sample_count} samples", rows[1])

    def test_fleet_and_single_target_queries(self):
        for question in ("Which devices have the most traffic?", "What alarms need attention?",
                         "Where is latency highest?", "Show recent traps and syslog",
                         "Show 1-hour round-trip p95", "What is the status of the collector?"):
            summary, _, _ = copilot.context(self.report, question)
            self.assertIn("3/3", summary[0])
        summary, _, _ = copilot.context(self.report, f"Traffic for {self.first}")
        self.assertIn("1/1", summary[0])

    def test_ask_uses_scoped_counts_and_skips_partial_model_recap(self):
        result = dict(status="succeeded", decision="latency", duration_ms=50,
                      input_tokens=100, output_tokens=20)
        with patch.object(copilot, "next_run", 0), patch.object(copilot, "connect"), \
                patch.object(copilot, "operations", return_value=self.report), \
                patch.object(copilot, "model_call", return_value=result) as model, \
                patch.object(copilot, "explain") as explain, patch.object(copilot, "export_usage"):
            with self.assertRaises(HTTPException):
                copilot.ask("p95 latency for lab-router-99", 60)
            model.assert_not_called()
            answer = copilot.ask(f"Compare p95 latency of {self.first} and {self.second}.", 60)
            model.assert_called_once()
            explain.assert_not_called()
            self.assertEqual(answer["minutes"], 60)
            self.assertEqual(answer["context"], dict(targets=2, alarms=0, discovered_links=0, collector="online"))
            self.assertIn(self.second, answer["evidence"][0])
