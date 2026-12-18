import os
from pathlib import Path
from uuid import UUID, uuid5

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from network_lab import ESTATE

NAMESPACE = UUID("26de7340-469e-4eb5-bf76-e9d925d820aa")
TENANT = uuid5(NAMESPACE, "network-pulse-local")
DEVICE = "north-fiber-01"
AGGREGATION = "north-aggregation-01"
SERVICE = "bt-pilot-checkout"
CATALOGUE = "bt-p0-catalogue"
UNRELATED = "west-firewall-01"
AGENT = "Circuit triage assistant"
DELEGATE = "Network evidence reviewer"


def stable(name, namespace=TENANT):
    return uuid5(namespace, name)


def connect():
    if os.getenv("PULSE_DATABASE_URL"):
        return psycopg.connect(os.environ["PULSE_DATABASE_URL"], connect_timeout=4, row_factory=dict_row)
    return psycopg.connect(
        host="database", dbname=os.environ.get("PULSE_DB_NAME", "pulse"), user="pulse",
        password=os.environ["PULSE_DB_PASSWORD"], connect_timeout=3, row_factory=dict_row,
    )


def audit(db, incident_id, actor, action, **detail):
    db.execute(
        "INSERT INTO audit_events (tenant_id, incident_id, actor, action, detail) VALUES (%s,%s,%s,%s,%s)",
        (TENANT, incident_id, actor, action, Jsonb(detail)),
    )


def seed_inventory(db):
    rows = [
        (TENANT, stable(name), name, kind, site, Jsonb({
            "model": model, "interface": interface, "source": "inventory fixture",
            "management_address": f"192.0.2.{index}", "environment": "P0 sandbox",
        }))
        for index, (name, kind, site, model, interface) in enumerate(ESTATE, 1)
    ]
    rows.append((TENANT, stable(SERVICE), SERVICE, "application", "North", Jsonb({
        "owner": "Demo applications team", "environment": "P0 sandbox", "source": "OpenTelemetry fixture",
    })))
    rows.append((TENANT, stable(CATALOGUE), CATALOGUE, "application", "Lab", Jsonb({
        "owner": "Demo applications team", "environment": "P0 sandbox", "source": "Independent application probe",
    })))
    for row in rows:
        db.execute("INSERT INTO resources VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING", row)
    for source, target in [(SERVICE, AGGREGATION), (AGGREGATION, DEVICE)]:
        db.execute(
            """INSERT INTO dependencies (tenant_id, source_id, target_id, relation, provenance, confidence)
               VALUES (%s,%s,%s,'depends on','verified scenario inventory','verified fixture')
               ON CONFLICT DO NOTHING""",
            (TENANT, stable(source), stable(target)),
        )
    return len(ESTATE)


def initialize():
    with connect() as db:
        db.execute("SELECT pg_advisory_xact_lock(421709)")
        db.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)")
        for migration in sorted(Path(__file__).with_name("migrations").glob("*.sql")):
            if not db.execute("SELECT 1 FROM schema_migrations WHERE name=%s", (migration.name,)).fetchone():
                db.execute(migration.read_text())
                db.execute("INSERT INTO schema_migrations VALUES (%s)", (migration.name,))
        db.execute("INSERT INTO tenants VALUES (%s,'Network Pulse local') ON CONFLICT DO NOTHING", (TENANT,))
        if os.getenv("PULSE_INTERNAL_PILOT") == "1":
            return
        seed_inventory(db)
        db.execute(
            """INSERT INTO service_objectives
               (tenant_id,window_minutes,latency_limit_ms,target_percent,inference_ttl_minutes,evidence_window_minutes,updated_by)
               VALUES (%s,15,250,99.9,30,15,'seed') ON CONFLICT DO NOTHING""", (TENANT,),
        )
        db.execute(
            """INSERT INTO agent_versions
               (tenant_id, agent_id, version, name, owner, status, tool_scopes, policy_version, description)
               VALUES (%s,%s,'1.0',%s,'Demo network operations','active',%s,'p0-read-only-v1',%s)
               ON CONFLICT DO NOTHING""",
            (TENANT, stable(AGENT), AGENT, ["inspect-simulated-circuit"], "Registered sample agent with fixture activity."),
        )
        db.execute(
            """INSERT INTO agent_versions
               (tenant_id,agent_id,version,name,owner,status,tool_scopes,policy_version,description)
               VALUES (%s,%s,'2.0',%s,'Demo network operations','active',
                       ARRAY['inspect-checkout-evidence'],'p0-read-only-v2','Local checkout incident triage')
               ON CONFLICT DO NOTHING""", (TENANT, stable(AGENT), AGENT),
        )
        db.execute(
            """INSERT INTO agent_versions
               (tenant_id,agent_id,version,name,owner,status,tool_scopes,policy_version,description)
               VALUES (%s,%s,'1.0',%s,'Demo network operations','active',
                       ARRAY['inspect-checkout-evidence'],'p0-evidence-review-v1',
                       'Delegated model review of verified checkout dependencies')
               ON CONFLICT DO NOTHING""", (TENANT, stable(DELEGATE), DELEGATE),
        )
        db.execute(
            "INSERT INTO checkout_orders VALUES (%s,'P0-001','ready') ON CONFLICT DO NOTHING", (TENANT,),
        )
