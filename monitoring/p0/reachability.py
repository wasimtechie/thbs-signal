"""Persist one incident per confirmed poll failure. Caller holds the ingest transaction lock."""
from network_lab import DEVICE, AGGREGATION
from storage import TENANT


def record_poll(db, item, resource, notify=None):
    key = TENANT, resource
    if not db.execute(
        """INSERT INTO poll_checkpoints VALUES (%s,%s,%s)
           ON CONFLICT (tenant_id,resource_id) DO UPDATE SET observed_at=excluded.observed_at
           WHERE poll_checkpoints.observed_at<excluded.observed_at RETURNING observed_at""",
        (*key, item.at),
    ).fetchone():
        return
    fault = db.execute("""SELECT * FROM poll_faults WHERE tenant_id=%s AND resource_id=%s
        AND cleared_at IS NULL FOR UPDATE""", key).fetchone()
    if not fault and item.reading is not None:
        return
    previous = None
    if not fault:
        rules = db.execute("SELECT * FROM poll_policies WHERE tenant_id=%s AND resource_id=%s", key).fetchone()
        critical = rules["critical"] if rules else item.device in (DEVICE, AGGREGATION)
        fault = db.execute("""INSERT INTO poll_faults
            (tenant_id,resource_id,id,started_at,misses,suppressed,severity,confirm_after,recover_after)
            VALUES (%s,%s,%s,%s,0,false,%s,%s,%s) RETURNING *""",
            (*key,item.id,item.at,"critical" if critical else "major",
             rules["failures"] if rules else 2,rules["successes"] if rules else 2)).fetchone()
    else:
        previous = "pending" if not fault["opened_at"] else "recovering" if fault["recovery_at"] else "open"
    fid = TENANT, fault["id"]
    incident_opened = False
    if item.reading is None:
        fault["misses"] += 1
        fault["good"] = 0
        fault["recovery_at"] = None
        # A confirmed alarm can outlive one or more overlapping maintenance
        # windows. Keep the original alarm time, but require a fresh miss
        # outside maintenance before creating an actionable incident.
        confirming = not fault["opened_at"] and fault["misses"] >= (fault["confirm_after"] or 2)
        if confirming or fault["suppressed"]:
            fault["opened_at"] = fault["opened_at"] or item.at
            fault["suppressed"] = bool(db.execute("""SELECT 1 FROM device_maintenance
                WHERE tenant_id=%s AND resource_id=%s AND starts_at<=%s AND ends_at>%s""",(*key,item.at,item.at)).fetchone())
            if not fault["suppressed"]:
                db.execute("""INSERT INTO outage_incidents(tenant_id,id,detection_id,confirmed_at)
                              VALUES (%s,%s,%s,%s)""", (*fid,item.id,item.at))
                incident_opened = True
                if notify:
                    notify(db, item, fault["id"], True)
        state = "open" if fault["opened_at"] else "pending"
    else:
        fault["good"] += 1
        fault["recovery_at"] = fault["recovery_at"] or item.at
        state = "recovering"
        if not fault["opened_at"] or fault["good"] >= (fault["recover_after"] or 2):
            state = "cleared"
            fault["cleared_at"] = item.at
            closed = db.execute("UPDATE outage_incidents SET resolution_id=%s,resolved_at=%s WHERE tenant_id=%s AND id=%s",
                       (item.id,item.at,*fid))
            if closed.rowcount and notify:
                notify(db, item, fault["id"], False)
    db.execute("""UPDATE poll_faults SET opened_at=%s,recovery_at=%s,cleared_at=%s,misses=%s,
        good=%s,suppressed=%s WHERE tenant_id=%s AND id=%s""",
        (fault["opened_at"],fault["recovery_at"],fault["cleared_at"],fault["misses"],fault["good"],fault["suppressed"],*fid))
    # Keep the incident's detection observation in the replay, including
    # the first actionable miss when the alarm was already open.
    if state != previous or incident_opened:
        severity = "clear" if state=="cleared" else "warning" if state=="pending" else fault["severity"] or "major"
        db.execute("INSERT INTO fault_transitions VALUES (%s,%s,%s,%s,%s,%s,%s)",
                   (*fid,item.id,item.at,previous,state,severity))
