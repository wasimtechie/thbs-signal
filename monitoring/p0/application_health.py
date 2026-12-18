"""Catalogue and rolling service-level evidence for the synthetic deployment."""

from storage import SERVICE, TENANT, stable


def objectives(db):
    return db.execute(
        "SELECT * FROM service_objectives WHERE tenant_id=%s", (TENANT,),
    ).fetchone()


def update_objectives(db, body, actor):
    return db.execute(
        """UPDATE service_objectives SET window_minutes=%s,latency_limit_ms=%s,target_percent=%s,
           inference_ttl_minutes=%s,evidence_window_minutes=%s,updated_at=clock_timestamp(),updated_by=%s
           WHERE tenant_id=%s RETURNING *""",
        (body.window_minutes, body.latency_limit_ms, body.target_percent, body.inference_ttl_minutes,
         body.evidence_window_minutes, actor, TENANT),
    ).fetchone()


def observe_dependencies(db, customer_spans, trace, ttl):
    by_id = {
        span["spanId"]: (section["resource"]["attributes"][0]["value"]["stringValue"], span)
        for section in customer_spans for scope in section["scopeSpans"] for span in scope["spans"]
    }
    for target, span in by_id.values():
        parent = by_id.get(span.get("parentSpanId"))
        if parent and parent[0] != target:
            db.execute(
                """INSERT INTO observed_dependencies VALUES (%s,%s,%s,%s,clock_timestamp(),
                       clock_timestamp() + %s * interval '1 minute')
                   ON CONFLICT (tenant_id,source,target) DO UPDATE SET trace_id=excluded.trace_id,
                     observed_at=excluded.observed_at,expires_at=excluded.expires_at""",
                (TENANT, parent[0], target, trace, ttl),
            )


def application_health(db):
    settings = objectives(db)
    window = settings["window_minutes"]
    limit = settings["latency_limit_ms"]
    samples = db.execute(
        """WITH measurements AS (
             SELECT observed_at AS at,http_status,latency_ms,active_requests,concurrency_limit,true AS scheduled
             FROM checkout_health_samples WHERE tenant_id=%s AND observed_at>=now() - %s * interval '1 minute'
             UNION ALL
             SELECT completed_at AS at,http_status,latency_ms,active_requests,concurrency_limit,false AS scheduled
             FROM checkout_probes WHERE tenant_id=%s AND completed_at>=now() - %s * interval '1 minute'
           )
           SELECT count(*) AS requests, count(*) FILTER (WHERE http_status=0 OR http_status>=400) AS errors,
                  count(*) FILTER (WHERE http_status BETWEEN 200 AND 399 AND latency_ms<=%s) AS good,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50_ms,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95_ms,
                  max(100.0 * active_requests / nullif(concurrency_limit,0))::float AS peak_saturation,
                  max(at) AS last_check_at,max(at) FILTER (WHERE scheduled) AS last_scheduled_at,
                  coalesce(max(at) FILTER (WHERE scheduled) >= now() - interval '45 seconds',false) AS probe_fresh
           FROM measurements""",
        (TENANT, window, TENANT, window, limit),
    ).fetchone()
    breach = db.execute(
        """SELECT id,trace_id,http_status,latency_ms,at,scenario_id FROM (
             SELECT h.id,CASE WHEN h.http_status<>0 THEN replace(h.id::text,'-','') END AS trace_id,
                    h.http_status,h.latency_ms,h.observed_at AS at,
                    NULL::uuid AS scenario_id
             FROM checkout_health_samples h WHERE h.tenant_id=%s AND h.delivered_at IS NOT NULL
             UNION ALL
             SELECT s.id,s.trace_id,p.http_status,p.latency_ms,p.completed_at AS at,s.id AS scenario_id
             FROM checkout_probes p JOIN scenarios s ON (s.tenant_id,s.id)=(p.tenant_id,p.scenario_id)
             JOIN telemetry_outbox o ON (o.tenant_id,o.scenario_id)=(p.tenant_id,p.scenario_id)
             WHERE s.tenant_id=%s AND o.delivered_at IS NOT NULL
           ) samples
           WHERE at>=now() - %s * interval '1 minute' AND (http_status=0 OR http_status>=400 OR latency_ms>%s)
           ORDER BY at DESC LIMIT 1""", (TENANT, TENANT, window, limit),
    ).fetchone()
    dependencies = db.execute(
        """SELECT source,target,trace_id,observed_at,expires_at,
                  CASE WHEN expires_at<=now() THEN 'expired' ELSE 'inferred' END AS status
           FROM observed_dependencies WHERE tenant_id=%s ORDER BY source,target""", (TENANT,),
    ).fetchall()
    count = samples["requests"]
    return {
        "service": {"id": stable(SERVICE), "name": SERVICE, "owner": "Demo applications team",
                    "criticality": "High", "business_service": "Checkout"},
        "deployments": [
            {"id": stable("checkout-local"), "environment": "Local", "status": "Instrumented",
             "runtime": "Python / FastAPI", "hosting": "Private Docker networks", "telemetry": "Connected locally"},
            {"id": stable("checkout-pilot"), "environment": "Pilot", "status": "Planned",
             "runtime": None, "hosting": None, "telemetry": None},
        ],
        "window_minutes": window, "latency_limit_ms": limit, "target_percent": settings["target_percent"],
        "objective": settings, "trace_dependencies": dependencies,
        "visibility_gaps": [{"dependency": "Order policy sandbox", "boundary": "Checkout observes the HTTP response",
                             "missing": "Server spans and logs"}],
        "observed_percent": 100 * samples["good"] / count if count else None,
        "error_percent": 100 * samples["errors"] / count if count else None,
        "requests_per_minute": count / window,
        "samples": samples, "breach": breach,
    }
