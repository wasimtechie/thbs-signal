"""Independent read-only local console. It does not call the Signal web server or API."""
from html import escape
from fastapi import FastAPI
from fastapi.responses import HTMLResponse

from storage import TENANT, connect

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/")
def index():
    try:
        with connect() as db:
            db.execute("SET TRANSACTION READ ONLY")
            db.execute("SET LOCAL statement_timeout='3s'")
            rows = db.execute("""SELECT r.name,p.observed_at,
                CASE WHEN p.observed_at IS NULL THEN 'Waiting'
                     WHEN p.observed_at < now()-interval '45 seconds' THEN 'Stale'
                     WHEN p.detail->'reading'='null'::jsonb THEN 'No SNMP reply' ELSE 'Online' END AS status,
                p.detail->'reading'->>'interface_state' AS link,
                (SELECT count(*) FROM poll_faults f WHERE f.tenant_id=r.tenant_id AND f.resource_id=r.id
                 AND f.opened_at IS NOT NULL AND f.cleared_at IS NULL) AS faults
                FROM resources r LEFT JOIN LATERAL (SELECT n.observed_at,n.detail FROM network_observations n
                    WHERE n.tenant_id=r.tenant_id AND n.resource_id=r.id AND n.source='poll'
                    ORDER BY n.observed_at DESC LIMIT 1) p ON true
                LEFT JOIN monitored_devices m ON (r.id,r.tenant_id)=(m.resource_id,m.tenant_id)
                WHERE r.tenant_id=%s AND r.kind<>'application' AND m.origin IS DISTINCT FROM 'physical'
                  AND m.enabled IS DISTINCT FROM false ORDER BY status,r.name""",(TENANT,)).fetchall()
    except Exception:
        return HTMLResponse("<title>Signal</title><h1>Monitoring database unavailable</h1>",status_code=503)
    table = "".join("<tr>"+"".join("<td>"+escape(str(x if x is not None else "—"))+"</td>" for x in
        (d["name"],d["observed_at"] and d["observed_at"].strftime("%Y-%m-%d %H:%M:%S"),d["status"],d["link"],d["faults"]))+"</tr>" for d in rows)
    return HTMLResponse("""<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="refresh" content="15">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>Signal · Standby</title>
    <style>body{font:15px system-ui;background:#141915;color:#fafdfa;max-width:960px;margin:auto;padding:3vw}
    th,h1{color:#daff8a}table{width:100%;border-collapse:collapse}td,th{padding:12px;text-align:left;border-bottom:1px solid #394339}
    main{overflow:auto}</style><main><h1>Signal · Standby</h1><p>Read-only lab inventory · Direct database view · Refreshes every 15 seconds</p>
    <table><thead><tr><th>Device</th><th>Last poll UTC</th><th>SNMP</th><th>Interface</th><th>Confirmed faults</th></tr></thead>
    <tbody>""" + table + "</tbody></table></main></html>",headers={"Cache-Control":"no-store",
        "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"})
