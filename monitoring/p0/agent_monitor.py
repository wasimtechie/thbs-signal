"""Read recorded model sessions and normalized workload observations."""

from storage import AGENT, SERVICE, TENANT, stable


def session_runs(db, session_ids):
    sessions = {session: [] for session in session_ids}
    if not sessions:
        return sessions
    runs = db.execute(
        """SELECT r.*,v.name FROM agent_runs r JOIN agent_versions v
             ON (v.tenant_id,v.agent_id,v.version)=(r.tenant_id,r.agent_id,r.agent_version)
           WHERE r.tenant_id=%s AND r.session_id=ANY(%s)
           ORDER BY r.parent_run_id NULLS FIRST,r.created_at,r.id""",
        (TENANT, list(sessions)),
    ).fetchall()
    calls_by_run = {}
    for run in runs:
        run["model_calls"] = calls_by_run[run["id"]] = []
        sessions[run["session_id"]].append(run)
    if calls_by_run:
        calls = db.execute(
            """SELECT run_id,span_id,provider,model,status,duration_ms,input_tokens,
                      output_tokens,price_version,estimated_cost_usd,at
               FROM agent_model_calls WHERE tenant_id=%s AND run_id=ANY(%s) ORDER BY at,span_id""",
            (TENANT, list(calls_by_run)),
        ).fetchall()
        for call in calls:
            calls_by_run[call["run_id"]].append(call)
    return sessions


def monitor_snapshot(db):
    jobs = db.execute(
        """SELECT j.id,j.status,j.created_at,j.completed_at,j.scenario_id,s.trace_id,
                  i.title AS incident,o.delivered_at
           FROM agent_jobs j
           JOIN scenarios s ON (s.tenant_id,s.id)=(j.tenant_id,j.scenario_id)
           JOIN incidents i ON (i.tenant_id,i.scenario_id)=(j.tenant_id,j.scenario_id)
           LEFT JOIN agent_telemetry_outbox o ON (o.tenant_id,o.id)=(j.tenant_id,j.id)
           WHERE j.tenant_id=%s AND i.resource_id=%s
           ORDER BY j.created_at DESC,j.id DESC LIMIT 25""", (TENANT, stable(SERVICE)),
    ).fetchall()
    sessions = session_runs(db, [row["id"] for row in jobs])
    for job in jobs:
        job["runs"] = sessions[job["id"]]
        job["agent"] = job["runs"][0]["name"] if job["runs"] else AGENT
    observations = db.execute(
        """SELECT o.agent_id,v.name,o.agent_version,o.run_id,o.action,o.trace_id,o.span_id,
                  o.identity_state,o.received_at
           FROM agent_observations o LEFT JOIN agent_versions v
             ON (v.tenant_id,v.agent_id,v.version)=(o.tenant_id,o.agent_id,o.agent_version)
           WHERE o.tenant_id=%s ORDER BY o.received_at DESC,o.event_id DESC LIMIT 30""", (TENANT,),
    ).fetchall()
    return {"sessions": jobs, "observations": observations}
