from datetime import datetime, timedelta, timezone

from psycopg.types.json import Jsonb

from storage import AGENT, AGGREGATION, DEVICE, SERVICE, TENANT, UNRELATED, audit, seed_inventory, stable


def telemetry(scenario, trace_id, now):
    def otlp_time(offset):
        return str(int(now.timestamp() * 1_000) * 1_000_000 + offset * 1_000_000)

    def attr(key, value):
        return {"key": key, "value": {"stringValue": str(value)}}

    def resource(service):
        return {"attributes": [
            attr("service.name", service), attr("deployment.environment.name", "p0-sandbox"),
        ]}

    scope = {"name": "network-pulse.p0-fixture"}
    span_specs = [
        ("edge", "bt-p0-edge", "POST /checkout", "", -950, 0, 2),
        ("checkout", SERVICE, "POST /checkout", "edge", -920, -24, 2),
        ("database", "bt-p0-database", "SELECT checkout state", "checkout", -820, -42, 3),
    ]
    identifiers = {key: stable(key, scenario).hex[:16] for key, *_ in span_specs}
    spans = []
    for key, service, name, parent, start, end, kind in span_specs:
        span = {
            "traceId": trace_id, "spanId": identifiers[key], "name": name, "kind": kind,
            "startTimeUnixNano": otlp_time(start), "endTimeUnixNano": otlp_time(end),
            "status": {"code": 2},
            "attributes": [attr("pulse.scenario.id", scenario), attr("pulse.source", "synthetic fixture")],
        }
        if parent:
            span["parentSpanId"] = identifiers[parent]
        spans.append({"resource": resource(service), "scopeSpans": [{"scope": scope, "spans": [span]}]})

    log = {
        "timeUnixNano": otlp_time(-24), "traceId": trace_id, "spanId": identifiers["checkout"],
        "severityNumber": 17, "severityText": "ERROR",
        "body": {"stringValue": "P0 fixture: checkout database request timed out during the north transport fault"},
        "attributes": [attr("pulse.scenario.id", scenario)],
    }
    logs = [{"resource": resource(SERVICE), "scopeLogs": [{"scope": scope, "logRecords": [log]}]}]
    metrics = [{
        "name": name, "unit": unit, "gauge": {"dataPoints": [{
            "timeUnixNano": otlp_time(0), "asDouble": value,
            "attributes": [attr("pulse.source", "incident fixture")],
        }]},
    } for name, unit, value in [
        ("pulse.p0.checkout.request_rate", "{request}/s", 1),
        ("pulse.p0.checkout.error_rate", "%", 100),
        ("pulse.p0.checkout.latency", "ms", 896),
    ]]
    return {
        "traces": {"resourceSpans": spans},
        "logs": {"resourceLogs": logs},
        "metrics": {"resourceMetrics": [{
            "resource": resource(SERVICE), "scopeMetrics": [{"scope": scope, "metrics": metrics}],
        }]},
    }


def ingest_fixture_event(db, alarm_id, event_id, event_time, kind, evidence):
    accepted = db.execute(
        """INSERT INTO network_events (tenant_id,id,alarm_id,event_time,kind,evidence)
           VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id""",
        (TENANT, event_id, alarm_id, event_time, kind, Jsonb(evidence)),
    ).fetchone()
    if accepted:
        if kind == "fault":
            db.execute(
                """UPDATE alarms SET occurrence_count=occurrence_count+1,
                   first_seen=least(first_seen,%s), last_seen=greatest(last_seen,%s)
                   WHERE tenant_id=%s AND id=%s""", (event_time, event_time, TENANT, alarm_id),
            )
        else:
            db.execute(
                """UPDATE alarms SET status='cleared', last_seen=greatest(last_seen,%s)
                   WHERE tenant_id=%s AND id=%s AND last_seen<=%s""",
                (event_time, TENANT, alarm_id, event_time),
            )


def dependency_path(db, source, target):
    row = db.execute(
        """WITH RECURSIVE paths (id, visited) AS (
             SELECT %s::uuid, ARRAY[%s::uuid]
             UNION ALL
             SELECT d.target_id, p.visited || d.target_id FROM paths p
             JOIN dependencies d ON d.source_id=p.id
             WHERE d.tenant_id=%s AND d.confidence='verified fixture' AND NOT d.target_id=ANY(p.visited)
           )
           SELECT ARRAY(SELECT r.name FROM unnest(p.visited) WITH ORDINALITY AS hop(id,position)
                        JOIN resources r ON r.tenant_id=%s AND r.id=hop.id ORDER BY hop.position) AS names
           FROM paths p WHERE p.id=%s ORDER BY cardinality(p.visited) LIMIT 1""",
        (stable(source), stable(source), TENANT, TENANT, stable(target)),
    ).fetchone()
    return row["names"] if row else []


def start_scenario(db, scenario, actor):
    now = datetime.now(timezone.utc)
    trace_id = stable("checkout-transaction", scenario).hex
    if not db.execute(
        "INSERT INTO scenarios (tenant_id,id,trace_id) VALUES (%s,%s,%s) ON CONFLICT DO NOTHING RETURNING id",
        (TENANT, scenario, trace_id),
    ).fetchone():
        return
    seed_inventory(db)
    path = dependency_path(db, SERVICE, DEVICE)
    if not path or dependency_path(db, SERVICE, UNRELATED):
        raise RuntimeError("The scenario inventory contradicts the expected dependency paths.")

    checkout_incident = stable("checkout-incident", scenario)
    west_incident = stable("west-incident", scenario)
    for incident, resource, title, candidate in [
        (checkout_incident, SERVICE, "Checkout degradation in North", {
            "summary": "The north optical link is the supported candidate cause.",
            "confidence": "Supported by fixture evidence",
            "reason": "Verified inventory path: " + " → ".join(path),
            "path": path,
        }),
        (west_incident, UNRELATED, "Unrelated firewall HA warning in West", {
            "summary": "Local firewall investigation is required.",
            "confidence": "Unconfirmed",
            "reason": "The West firewall has no verified dependency path to checkout.",
        }),
    ]:
        db.execute(
            """INSERT INTO incidents (tenant_id,id,scenario_id,resource_id,title,status,candidate)
               VALUES (%s,%s,%s,%s,%s,'investigating',%s)""",
            (TENANT, incident, scenario, stable(resource), title, Jsonb(candidate)),
        )

    optical = stable("optical", scenario)
    duplicate_fixtures = []
    for alarm_id, incident, source, fault, count, parent in [
        (optical, checkout_incident, DEVICE, "Optical loss of signal", 1, None),
        (stable("downstream", scenario), checkout_incident, AGGREGATION, "Interface link down", 100, optical),
        (stable("west", scenario), west_incident, UNRELATED, "HA peer warning", 1, None),
    ]:
        event_time = now - timedelta(seconds=1)
        db.execute(
            """INSERT INTO alarms
               (tenant_id,id,incident_id,resource_id,parent_id,fault_type,status,occurrence_count,first_seen,last_seen)
               VALUES (%s,%s,%s,%s,%s,%s,'open',0,%s,%s)""",
            (TENANT, alarm_id, incident, stable(source), parent, fault, event_time, event_time),
        )
        for number in range(count):
            evidence = {"schema_version": 1, "source": "SNMP trap fixture", "resource": source, "fault": fault}
            entry = (alarm_id, stable(str(number), alarm_id), event_time, "fault", evidence)
            ingest_fixture_event(db, *entry)
            if count > 1:
                duplicate_fixtures.append(entry)
    for entry in reversed(duplicate_fixtures):
        ingest_fixture_event(db, *entry)

    agent = db.execute(
        """SELECT status, tool_scopes FROM agent_versions
           WHERE tenant_id=%s AND agent_id=%s AND version='1.0'""", (TENANT, stable(AGENT)),
    ).fetchone()
    permitted = agent["status"] == "active" and "inspect-simulated-circuit" in agent["tool_scopes"]
    activity = [
        {"kind": "model fixture", "name": "Review incident evidence", "outcome": "Suggested a read-only circuit inspection"},
        {"kind": "tool fixture", "name": "inspect-simulated-circuit",
         "outcome": "Loss of signal confirmed in the network fixture" if permitted else "Denied by agent policy"},
    ]
    db.execute(
        """INSERT INTO agent_runs
           (tenant_id,id,scenario_id,agent_id,agent_version,trace_id,activity)
           VALUES (%s,%s,%s,%s,'1.0',%s,%s)""",
        (TENANT, stable("agent-run", scenario), scenario, stable(AGENT), trace_id, Jsonb(activity)),
    )
    db.execute(
        "INSERT INTO telemetry_outbox (tenant_id,scenario_id,payloads) VALUES (%s,%s,%s)",
        (TENANT, scenario, Jsonb(telemetry(scenario, trace_id, now))),
    )
    audit(db, checkout_incident, actor, "Scenario started", trace_id=trace_id)
    audit(db, checkout_incident, "correlation-rule-v1", "Alarm storm correlated",
          detail="Preserved the upstream fault and one downstream alarm with 100 occurrences.")
    audit(db, checkout_incident, "agent-fixture", "Diagnostic activity recorded",
          detail="Registered agent linked to the same checkout trace. Tool activity is a simulation.")
    audit(db, west_incident, "correlation-rule-v1", "Kept separate",
          detail="No verified dependency path to checkout.")
