"""Read-only network reports. Times are observation times, rates are counter deltas."""

from datetime import timedelta

from network_ingest import network_snapshot
import fleet
from network_lab import AGGREGATION, DEVICE, DEVICES, POLL_STALE_AFTER, utc_now
from storage import TENANT

WINDOWS = (10, 30, 60, 360, 1440)
CORRELATION_SECONDS = 120
TOPOLOGY_TTL = 420


def performance(db, since, seconds):
    # SQL collapses up to 115,200 observations into <= 100 buckets per device.
    # Skip resets and missing samples instead of displaying a zero or negative rate.
    rows = db.execute(
        """WITH raw AS (
             SELECT resource_id, observed_at AS ts, detail->'reading' AS reading
             FROM network_observations WHERE tenant_id=%s AND source='poll' AND observed_at BETWEEN %s AND %s
           ), samples AS (
             SELECT resource_id, ts, reading, lag(reading) OVER w AS prev,
                    extract(epoch FROM ts-lag(ts) OVER w)::float8 AS elapsed
             FROM raw WINDOW w AS (PARTITION BY resource_id ORDER BY ts)
           ), checks AS (
             SELECT *, (reading->>'latency_us')::float8 / 1000 AS latency,
                    elapsed>0 AND elapsed<=%s AND (reading->>'interface') IS NOT DISTINCT FROM (prev->>'interface') AND
                    (reading->>'uptime_ticks')::bigint >= (prev->>'uptime_ticks')::bigint AS valid
             FROM samples WHERE ts >= %s
           ), rates AS (
             SELECT *, date_bin(%s::interval,ts,%s) AS bucket,
                    CASE WHEN valid THEN 8*((reading->>'in_octets')::numeric-(prev->>'in_octets')::numeric)/elapsed END AS rx,
                    CASE WHEN valid THEN 8*((reading->>'out_octets')::numeric-(prev->>'out_octets')::numeric)/elapsed END AS tx
             FROM checks
           )
           SELECT resource_id, bucket, count(*) AS polls, count(*) FILTER (WHERE reading <> 'null'::jsonb) AS ok,
                  count(*) FILTER (WHERE reading->>'interface_state'='up') AS up,
                  count(latency) AS latency_samples, min(latency) AS min_ms, max(latency) AS max_ms,
                  avg(latency) AS latency_ms, percentile_cont(0.95) WITHIN GROUP (ORDER BY latency) AS p95_ms,
                  count(*) FILTER (WHERE rx>=0 AND tx>=0) AS traffic_samples,
                  avg(rx+tx) FILTER (WHERE rx>=0 AND tx>=0) AS combined_bps,
                  avg(rx) FILTER (WHERE rx>=0) AS in_bps, avg(tx) FILTER (WHERE tx>=0) AS out_bps
           FROM rates GROUP BY GROUPING SETS ((resource_id, bucket), (resource_id))
           ORDER BY bucket""",
        (TENANT, since - timedelta(seconds=POLL_STALE_AFTER), since + timedelta(seconds=seconds),
         POLL_STALE_AFTER, since, timedelta(seconds=max(15, seconds / 96)), since),
    ).fetchall()
    stats, series = {}, {}
    for row in rows:
        device = row.pop("resource_id")
        row["availability"] = round(100 * row["ok"] / row["polls"], 2)
        if row["bucket"] is None:
            stats[device] = row
        else:
            series.setdefault(device, []).append(row)
    return stats, series


def status_changes(db, since, now, physical):
    # Include a preceding poll at the boundary, without implying uninterrupted
    # availability across a collector outage.
    return db.execute(
        """WITH polls AS (
             SELECT id,resource_id,observed_at,
                 CASE WHEN detail->'reading'='null'::jsonb THEN 'unreachable' ELSE 'reachable' END AS state,
                 detail->'reading'->>'interface_state' AS link
             FROM network_observations
             WHERE tenant_id=%s AND source='poll' AND observed_at BETWEEN %s AND %s
           ), changes AS (
             SELECT *, lag(state) OVER w AS prior, lag(link) OVER w AS old_link,
                    lag(observed_at) OVER w AS previous_at
             FROM polls WINDOW w AS (PARTITION BY resource_id ORDER BY observed_at,id)
           )
           SELECT c.id,r.name AS device,c.observed_at,c.prior,c.state,c.old_link,c.link
           FROM changes c JOIN resources r ON c.resource_id=r.id AND r.tenant_id=%s
           WHERE c.observed_at>=%s AND c.observed_at-c.previous_at<=%s AND (%s OR r.profile->>'environment'<>'physical')
             AND (prior<>state OR old_link<>link)
           ORDER BY observed_at DESC LIMIT 10001""",
        (TENANT, since - timedelta(seconds=POLL_STALE_AFTER), now, TENANT, since,
         timedelta(seconds=POLL_STALE_AFTER),physical),
    ).fetchall()


def alarms(db, since, until=None):
    # A trap episode spans the first down through the next up. Retain its real start
    # even when the operator selects a shorter reporting window.
    rows = db.execute(
        """WITH transitions AS (
             SELECT resource_id, id, observed_at, detail->>'interface_state' AS state,
                    lag(detail->>'interface_state') OVER w AS previous
             FROM network_observations WHERE tenant_id=%s AND source='trap' AND detail ? 'interface_state'
             WINDOW w AS (PARTITION BY resource_id ORDER BY observed_at,id)
           ), runs AS (
             SELECT *, sum((state IS DISTINCT FROM previous)::int) OVER
                        (PARTITION BY resource_id ORDER BY observed_at,id) AS episode
             FROM transitions
           ), history AS (
             SELECT resource_id, state, (array_agg(id ORDER BY observed_at,id))[1] AS id,
                    min(observed_at) AS started_at, count(*) AS misses,
                    lead(min(observed_at)) OVER (PARTITION BY resource_id ORDER BY episode) AS cleared_at
             FROM runs GROUP BY resource_id, state, episode
           )
           SELECT id, resource_id, 'Link down' AS fault, started_at, started_at AS opened_at,
                  NULL::timestamptz AS recovery_at, cleared_at, misses, false AS suppressed,NULL::text AS level
           FROM history WHERE state='down' AND (cleared_at IS NULL OR cleared_at>=%s)
             AND started_at <= coalesce(%s::timestamptz,'infinity')
           UNION ALL
           SELECT id, resource_id, 'Poll loss', started_at, opened_at, recovery_at, cleared_at, misses, suppressed,severity
           FROM poll_faults WHERE tenant_id=%s AND (cleared_at IS NULL OR cleared_at>=%s)
             AND started_at <= coalesce(%s::timestamptz,'infinity')
           ORDER BY started_at DESC""", (TENANT, since, until, TENANT, since, until),
    ).fetchall()
    return rows


def group_faults(items, parents):
    """Group only time-compatible ancestor/descendant faults, never just neighbours in time."""
    def ancestry(name):
        path = [name]
        while parents.get(path[-1]) and parents[path[-1]] not in path:
            path.append(parents[path[-1]])
        return path

    active = [a for a in items if a["state"] in ("open", "recovering")]
    active.sort(key=lambda a: (a["opened_at"], len(ancestry(a["device"])), a["device"], a["fault"]))
    groups = []
    for alarm in active:
        path = ancestry(alarm["device"])
        candidates = [g for g in groups if g["root"] in path and
                      (alarm["opened_at"] - g["started_at"]).total_seconds() <= CORRELATION_SECONDS]
        if candidates:
            group = max(candidates, key=lambda g: path.index(g["root"]))
        else:
            group = {"root": alarm["device"], "fault": alarm["fault"],
                     "started_at": alarm["opened_at"], "members": []}
            groups.append(group)
        group["members"].append({"device": alarm["device"], "fault": alarm["fault"],
                                 "delay_s": (alarm["opened_at"] - group["started_at"]).total_seconds(),
                                 "path": path[:path.index(group["root"]) + 1][::-1]})
    return groups


def replay_group(db, at, root, devices):
    """Use the neighbour cache and alarm overlap at the requested instant, never today's links."""
    samples = db.execute("""
        SELECT DISTINCT ON (resource_id) resource_id, detail->'reading'->>'upstream' AS upstream
        FROM network_observations
        WHERE tenant_id=%s AND source='poll' AND observed_at BETWEEN %s AND %s
          AND detail->'reading' <> 'null'::jsonb
        ORDER BY resource_id, observed_at DESC""", (TENANT, at - timedelta(seconds=TOPOLOGY_TTL), at))
    names = {d["name"] for d in devices.values()}
    parents = {devices[s["resource_id"]]["name"]: s["upstream"] for s in samples
               if s["resource_id"] in devices and s["upstream"] in names}
    active = [dict(a, device=devices[a["resource_id"]]["name"], state="open")
              for a in alarms(db, at, at) if a["resource_id"] in devices and a["opened_at"]
              and a["opened_at"] <= at and (not a["cleared_at"] or a["cleared_at"] > at)]
    group = next((g for g in group_faults(active, parents) if g["root"] == root), None)
    if not group:
        return None
    # Membership is historical. Include the subsequent lifecycle only for those exact faults.
    for member in group["members"]:
        alarm = next(a for a in active if a["device"] == member["device"] and a["fault"] == member["fault"])
        member["alarm_id"] = alarm["id"]
        member["cleared_at"] = alarm["cleared_at"]
        if alarm["fault"] != "Poll loss":
            continue
        incident = db.execute("""SELECT id, detection_id, resolution_id, confirmed_at, resolved_at
            FROM outage_incidents WHERE tenant_id=%s AND id=%s""", (TENANT, alarm["id"])).fetchone()
        member["incident"] = incident
        member["history"] = db.execute("""SELECT observed_at, state, severity, event_id
            FROM fault_transitions WHERE tenant_id=%s AND fault_id=%s ORDER BY observed_at""",
            (TENANT, alarm["id"])).fetchall()
    return group


def operations(db, minutes, device=None, *, detail=True, view=None, physical=False, replay=None):
    now = utc_now()
    since = now - timedelta(minutes=minutes)
    report = network_snapshot(db,managed=True,physical=physical)
    if replay is not None:
        devices = {d["id"]: d for d in report["devices"] if d["name"] in DEVICES}
        return {"at": now, "replay_at": replay, "collector": report["collector"],
                "correlation_seconds": CORRELATION_SECONDS,
                "group": replay_group(db, replay, device, devices)}
    if view == "changes":
        changes = status_changes(db, since, now,physical)
        return {"collector": report["collector"], "at": now, "changes": changes[:10000],
                "truncated": len(changes) > 10000}
    stats, series = performance(db, since, minutes * 60)
    devices = {d["id"]: d for d in report["devices"]}
    parents = {}
    for key, row in devices.items():
        row["stats"] = stats.get(key, {})
        row["upstream"] = (row["last_reading"] or {}).get("upstream")
        row["neighbor_fresh"] = bool(row["last_seen"] and 0 <= (now - row["last_seen"]).total_seconds() <= TOPOLOGY_TTL)
        if row["neighbor_fresh"]:
            parents[row["name"]] = row["upstream"]
        if detail and view in (None, "overview", "performance") and (not device or device == row["name"]):
            row["series"] = series.get(key, [])
    report["links"] = fleet.links(db, devices.values(), now)
    for d in devices.values():
        if d["upstream"] and d["neighbor_fresh"]:
            parents[d["name"]] = d["upstream"]
    faults = [row for row in alarms(db, since) if row["resource_id"] in devices]
    outages = {r["id"]:r for r in db.execute("""SELECT * FROM outage_incidents WHERE tenant_id=%s AND
        (resolved_at IS NULL OR resolved_at>=%s)""",(TENANT,since))}
    transitions = {}
    if view in ("incidents","alarms",None):
        for entry in db.execute("""SELECT t.* FROM fault_transitions t JOIN poll_faults f
            ON (f.tenant_id,f.id)=(t.tenant_id,t.fault_id)
            WHERE t.tenant_id=%s AND (f.cleared_at IS NULL OR f.cleared_at>=%s) ORDER BY t.observed_at""",(TENANT,since)):
            transitions.setdefault(entry.pop("fault_id"),[]).append(entry)
    incidents = db.execute(
        """SELECT i.scenario_id, i.id, r.name AS device, i.title, i.status, i.created_at, i.updated_at,
                  c.transition_count FROM collector_incidents c JOIN incidents i
                  ON (c.tenant_id,c.incident_id)=(i.tenant_id,i.id)
           JOIN resources r ON (r.tenant_id,r.id)=(c.tenant_id,c.resource_id)
           WHERE c.tenant_id=%s AND (i.status<>'resolved' OR i.updated_at>=%s)
           ORDER BY i.created_at DESC""", (TENANT, since),
    ).fetchall()
    for a in faults:
        row = devices[a.pop("resource_id")]
        a["device"] = row["name"]
        a["state"] = ("cleared" if a["cleared_at"] else "pending" if not a["opened_at"]
                      else "recovering" if a["recovery_at"] else "open")
        a["severity"] = ("warning" if not a["opened_at"] else
                         "critical" if row["name"] in (DEVICE, AGGREGATION) else "major")
        if a["level"] and a["opened_at"]:
            a["severity"] = a["level"]
        a["history"] = transitions.get(a["id"], [])
        a["duration_s"] = ((a["cleared_at"] or now)-(a["opened_at"] or a["started_at"])).total_seconds()
        if a["id"] in outages:
            incident = outages[a["id"]]
            # Maintenance may delay the incident until after alarm confirmation.
            confirmed = incident["confirmed_at"]
            incidents.append({"device": row["name"], "id": a["id"], "title": "SNMP poll loss",
                              "status": "resolved" if a["cleared_at"] else a["state"], "created_at": confirmed,
                              "updated_at": a["cleared_at"] or a["recovery_at"] or confirmed,
                              "detection_id": incident["detection_id"], "resolution_id": incident["resolution_id"],
                              "duration_s": ((a["cleared_at"] or now) - confirmed).total_seconds(), "history": a["history"]})
    resolved = [i["duration_s"] for i in incidents if i.get("resolution_id")]
    report["mttr_s"] = sum(resolved)/len(resolved) if resolved else None
    if detail and view in (None, "events", "overview"):
        report["events"] = db.execute(
            """SELECT n.id,r.name AS device,n.source,n.observed_at,n.received_at,n.detail,n.kafka_topic,n.kafka_partition,n.kafka_offset
               FROM network_observations n JOIN resources r ON (r.tenant_id,r.id)=(n.tenant_id,n.resource_id)
               WHERE n.tenant_id=%s AND n.source IN ('trap','syslog') AND n.observed_at >= %s
               ORDER BY n.observed_at DESC,n.id LIMIT 10001""", (TENANT, since),
        ).fetchall()
        report["events_truncated"] = len(report["events"]) > 10000
        report["events"] = report["events"][:10000]
        report["event_count"] = len(report["events"])
        if view == "overview":
            report["events"] = report["events"][:5]
    report.update({"at": now, "since": since, "minutes": minutes, "alarms": faults,
                   "groups": group_faults(faults, parents), "correlation_seconds": CORRELATION_SECONDS,
                   "incidents": sorted(incidents, key=lambda i: i["created_at"], reverse=True)})
    return report
