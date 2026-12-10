ALTER TABLE scenarios ADD COLUMN source text NOT NULL DEFAULT 'fixture'
  CHECK (source IN ('fixture', 'collector'));

ALTER TABLE incidents DROP CONSTRAINT incidents_status_check;
ALTER TABLE incidents ADD CONSTRAINT incidents_status_check
  CHECK (status IN ('investigating', 'awaiting approval', 'remediating', 'recovered', 'resolved'));
ALTER TABLE incidents ADD COLUMN acknowledged_at timestamptz;

CREATE TABLE collector_incidents (
  tenant_id uuid,
  resource_id uuid,
  incident_id uuid NOT NULL,
  opened_event_id uuid NOT NULL,
  transition_count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, resource_id, incident_id),
  FOREIGN KEY (tenant_id, resource_id) REFERENCES resources (tenant_id, id),
  FOREIGN KEY (tenant_id, incident_id) REFERENCES incidents (tenant_id, id),
  FOREIGN KEY (tenant_id, opened_event_id) REFERENCES network_observations (tenant_id, id)
);

CREATE TABLE checkout_probes (
  tenant_id uuid,
  scenario_id uuid,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  last_error text,
  http_status integer,
  latency_ms double precision,
  PRIMARY KEY (tenant_id, scenario_id),
  FOREIGN KEY (tenant_id, scenario_id) REFERENCES scenarios (tenant_id, id)
);

CREATE TABLE checkout_orders (
  tenant_id uuid REFERENCES tenants (id),
  reference text,
  state text NOT NULL,
  PRIMARY KEY (tenant_id, reference)
);

CREATE TABLE checkout_protection (
  tenant_id uuid,
  scenario_id uuid,
  PRIMARY KEY (tenant_id, scenario_id),
  FOREIGN KEY (tenant_id, scenario_id) REFERENCES scenarios (tenant_id, id)
);

ALTER TABLE agent_versions DROP CONSTRAINT agent_versions_status_check;
ALTER TABLE agent_versions ADD CONSTRAINT agent_versions_status_check
  CHECK (status IN ('draft', 'active', 'suspended'));

ALTER TABLE remediations DROP CONSTRAINT remediations_tenant_id_incident_id_key;
CREATE UNIQUE INDEX one_pending_recovery_per_incident ON remediations (tenant_id, incident_id)
 WHERE status IN ('awaiting approval', 'approved', 'queued');

CREATE UNIQUE INDEX one_active_triage_version ON agent_versions (tenant_id, agent_id)
 WHERE policy_version='p0-read-only-v2' AND status='active';
