"""Poll suppression on a private, rolled-back copy of the table definitions."""
from datetime import timedelta
from types import SimpleNamespace
from unittest import TestCase
from uuid import uuid4

from network_lab import utc_now
from reachability import record_poll
from storage import TENANT, connect


class Maintenance(TestCase):
    def setUp(self):
        self.db = connect()
        self.addCleanup(self.db.close)
        self.addCleanup(self.db.rollback)
        self.db.execute("SET LOCAL search_path = pg_temp")
        for table in ("poll_checkpoints", "poll_faults", "poll_policies", "device_maintenance",
                      "outage_incidents", "fault_transitions"):
            self.db.execute(f"CREATE TEMP TABLE {table} (LIKE public.{table} INCLUDING ALL)")
        self.resource = uuid4()
        self.start = utc_now() - timedelta(minutes=5)

    def at(self, seconds):
        return self.start + timedelta(seconds=seconds)

    def window(self, start, end):
        self.db.execute("""INSERT INTO device_maintenance VALUES (%s,%s,%s,%s,%s,'test','test')""",
                        (TENANT, uuid4(), self.resource, self.at(start), self.at(end)))

    def poll(self, seconds, ok=False):
        item = SimpleNamespace(device="lab-router-02", id=uuid4(), at=self.at(seconds),
                               reading={} if ok else None)
        record_poll(self.db, item, self.resource)
        return item.id

    def incidents(self):
        return self.db.execute("SELECT * FROM outage_incidents").fetchall()

    def test_outage_continues_after_expiry(self):
        self.window(0, 25)
        first = self.poll(0)
        self.poll(15)
        self.assertEqual(self.incidents(), [])
        detection = self.poll(30)
        self.poll(30)  # simultaneous sample
        self.poll(17)  # replayed maintenance-period sample
        self.poll(45)
        self.poll(60, True)
        self.poll(75)  # recovery interrupted
        self.poll(90, True)
        resolution = self.poll(105, True)
        incident, = self.incidents()
        self.assertEqual((incident["id"], incident["detection_id"], incident["resolution_id"]),
                         (first, detection, resolution))
        self.assertEqual(incident["confirmed_at"], self.at(30))
        alarm = self.db.execute("SELECT * FROM poll_faults").fetchone()
        self.assertEqual((alarm["started_at"], alarm["opened_at"], alarm["suppressed"], alarm["misses"]),
                         (self.at(0), self.at(15), False, 5))
        step = self.db.execute("SELECT state FROM fault_transitions WHERE event_id=%s", (detection,)).fetchone()
        self.assertEqual(step["state"], "open")

    def test_overlapping_windows_and_exact_end(self):
        self.window(0, 30)
        self.window(25, 45)
        for second in (0, 15, 30):
            self.poll(second)
        self.assertEqual(self.incidents(), [])
        detection = self.poll(45)
        self.assertEqual(self.incidents()[0]["detection_id"], detection)

    def test_recovery_in_maintenance_or_immediately_after(self):
        for end, start in ((60, 0), (100, 75)):
            self.window(start, end)
            self.poll(start)
            self.poll(start + 15)
            self.poll(start + 30, True)
            self.poll(start + 45, True)
        self.assertEqual(self.incidents(), [])

    def test_later_maintenance_does_not_reopen_existing_incident(self):
        self.window(20, 45)
        self.poll(0)
        detection = self.poll(15)
        self.poll(30)
        self.poll(45)
        incident, = self.incidents()
        self.assertEqual(incident["detection_id"], detection)
