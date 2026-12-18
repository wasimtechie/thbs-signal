"""Run inside the local API container. Fault observations always roll back."""

import unittest
from datetime import timedelta
from uuid import uuid4

from network_ingest import Batch, accept_batch
from network_lab import utc_now
from network_operations import group_faults, operations
from storage import connect


class Rules(unittest.TestCase):
    def test_ancestors_and_time_boundary(self):
        def fault(name, t):
            return dict(id=name, device=name, fault="Link down", state="open", opened_at=start + timedelta(seconds=t))

        start = utc_now()
        groups = group_faults([fault("root", 0), fault("leaf", 120), fault("late", 121), fault("unrelated", 0)],
                              {"leaf": "root", "late": "root"})
        self.assertEqual(len(groups), 3)
        self.assertEqual(groups[0]["members"][1]["path"], ["root", "leaf"])
        self.assertEqual(len(group_faults([fault("leaf", 0), fault("root", 1)], {"leaf": "root"})), 2)
        self.assertEqual(len(group_faults([fault("leaf", 0), fault("root", 0)], {"leaf": "root"})), 1)

    def test_poll_episode(self):
        db = connect()
        try:
            name = "lab-router-17"
            db.execute("SELECT pg_advisory_xact_lock(421710)")
            db.execute("""UPDATE poll_faults SET cleared_at=now() WHERE cleared_at IS NULL
                       AND resource_id IN (SELECT id FROM resources WHERE name=%s)""",(name,))
            start = utc_now() + timedelta(seconds=1)
            def poll(t, success=False):
                item = {"device": name, "id": uuid4(), "source": "poll", "at": start + timedelta(seconds=t),
                        "reading": None if not success else {"interface_state": "up", "uptime_ticks": t,
                            "in_octets": 1, "out_octets": 1, "in_errors": 0}}
                batch = Batch(items=[item])
                self.assertEqual(accept_batch(db, batch)["accepted"], 1)
                self.assertEqual(accept_batch(db, batch)["duplicates"], 1)
                return item["id"]

            first = poll(1)
            def state():
                report = operations(db, 10, detail=False)
                a = next(a for a in report["alarms"] if a["id"] == first)
                i = [i["status"] for i in report["incidents"] if i["id"] == first]
                return a["state"], a["misses"], i

            self.assertEqual(state(), ("pending", 1, []))
            poll(3)
            poll(2, True)  # late poll must not change the state
            self.assertEqual(state(), ("open", 2, ["open"]))
            poll(4, True)
            self.assertEqual(state(), ("recovering", 2, ["recovering"]))
            poll(5)
            self.assertEqual(state(), ("open", 3, ["open"]))
            poll(6, True)
            poll(7, True)
            self.assertEqual(state(), ("cleared", 3, ["resolved"]))
            def replay(second):
                return operations(db, 10, name, view="incidents",
                                  replay=start + timedelta(seconds=second))["group"]
            self.assertIsNone(replay(2))  # pending
            saved = replay(3)["members"][0]
            self.assertEqual(saved["incident"]["id"], first)
            self.assertEqual([t["state"] for t in saved["history"]],
                             ["pending", "open", "recovering", "open", "recovering", "cleared"])
            self.assertIsNone(replay(7))  # resolved at the requested instant
        finally:
            db.rollback()
            db.close()


if __name__ == "__main__":
    unittest.main()
