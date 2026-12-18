"""Isolated local checks for the monitored fleet. Test rows are rolled back."""
from datetime import timedelta
from unittest import TestCase
from uuid import uuid4

from fastapi import HTTPException
from pydantic import ValidationError
from network_collector import parse_syslog
from network_ingest import Batch,accept_batch
from network_lab import NOTICES,utc_now
from storage import TENANT,connect,stable


class Monitoring(TestCase):
    def setUp(self):
        self.db = connect()
        self.addCleanup(self.db.close)
        self.addCleanup(self.db.rollback)
        self.name = "lab-router-13"
        self.start = utc_now()+timedelta(seconds=1)
        self.device = stable(self.name)
        self.db.execute("SELECT pg_advisory_xact_lock(421710)")
        # Isolate this case from pending faults during a lab restart. All changes roll back.
        self.db.execute("UPDATE poll_faults SET cleared_at=now() WHERE resource_id=%s AND cleared_at IS NULL",(self.device,))

    def send(self, row):
        return accept_batch(self.db,Batch(items=[row]))

    def test_thresholds_and_repeated_recovery(self):
        self.db.execute("""INSERT INTO poll_policies VALUES (%s,%s,3,3,true)
            ON CONFLICT (tenant_id,resource_id) DO UPDATE SET failures=3,successes=3,critical=true""",(TENANT,self.device))
        ids = []
        for i,up in enumerate([False,False,False,True,False,True,True,True]):
            ids.append(uuid4())
            self.send({"source":"poll","at":self.start+timedelta(seconds=i),"id":ids[-1],"device":self.name,
                "reading":{"interface_state":"up","uptime_ticks":i,"in_octets":1,"out_octets":1,"in_errors":0} if up else None})
        row = self.db.execute("SELECT * FROM outage_incidents WHERE id=%s",(ids[0],)).fetchone()
        self.assertEqual((row["detection_id"],row["resolution_id"]),(ids[2],ids[7]))
        transitions = self.db.execute("SELECT state,severity FROM fault_transitions WHERE fault_id=%s ORDER BY observed_at",(ids[0],)).fetchall()
        self.assertEqual([r["state"] for r in transitions],["pending","open","recovering","open","recovering","cleared"])
        self.assertEqual(transitions[1]["severity"],"critical")

    def test_notice_types_and_redaction(self):
        for oid in [*NOTICES, "1.3.6.1.4.1.32473.99"]:
            event = {"source":"trap","at":self.start,"id":uuid4(),"device":self.name,
                     "message":"unused","severity":13,"trap_oid":oid}
            self.send(event)
            data=self.db.execute("SELECT detail FROM network_observations WHERE id=%s",(event["id"],)).fetchone()["detail"]
            self.assertEqual(data["category"],NOTICES.get(oid,("other",))[0])
            with self.assertRaises(ValidationError):
                self.send({**event,"interface_state":"down"})
        self.assertEqual(parse_syslog(b"<12>Dec 18 09:34:00 lab-router-13 system: Configuration saved")["message"],"Configuration saved")
        self.assertNotIn("sensitive",parse_syslog(b"<12>Dec 18 09:34:00 lab-router-13 system: sensitive text")["message"])

    def test_conflicting_replays(self):
        event={"source":"poll","device":self.name,"id":uuid4(),"at":self.start,"reading":None,
               "position":{"topic":"signal.polls","partition":1,"offset":900000000000}}
        self.assertEqual(self.send(event)["accepted"],1)
        self.assertEqual(self.send(event)["duplicates"],1)
        for change in ({"id":uuid4()},{"at":self.start+timedelta(seconds=1)}):
            with self.assertRaises(HTTPException) as err:
                self.send({**event,**change})
            self.assertEqual(err.exception.status_code,409)
