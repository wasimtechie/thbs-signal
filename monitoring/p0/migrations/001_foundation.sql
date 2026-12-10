CREATE TABLE tenants (
  id uuid PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE resources (
  tenant_id uuid REFERENCES tenants(id),
  id uuid,
  name text NOT NULL,
  kind text NOT NULL,
  site text NOT NULL,
  profile jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE dependencies (
  tenant_id uuid,
  source_id uuid,
  target_id uuid,
  relation text NOT NULL,
  provenance text NOT NULL,
  confidence text NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source_id, target_id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES resources (tenant_id, id),
  FOREIGN KEY (tenant_id, target_id) REFERENCES resources (tenant_id, id)
);

CREATE TABLE scenarios (
  tenant_id uuid REFERENCES tenants(id),
  id uuid,
  trace_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE incidents (
  tenant_id uuid,
  id uuid,
  scenario_id uuid NOT NULL,
  resource_id uuid NOT NULL,
  title text NOT NULL,
  status text NOT NULL CHECK (status IN ('investigating', 'awaiting approval', 'remediating', 'recovered')),
  candidate jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, scenario_id) REFERENCES scenarios (tenant_id, id),
  FOREIGN KEY (tenant_id, resource_id) REFERENCES resources (tenant_id, id)
);

CREATE TABLE alarms (
  tenant_id uuid,
  id uuid,
  incident_id uuid NOT NULL,
  resource_id uuid NOT NULL,
  parent_id uuid,
  fault_type text NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'cleared')),
  occurrence_count integer NOT NULL CHECK (occurrence_count >= 0),
  first_seen timestamptz NOT NULL,
  last_seen timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, incident_id) REFERENCES incidents (tenant_id, id),
  FOREIGN KEY (tenant_id, resource_id) REFERENCES resources (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES alarms (tenant_id, id)
);

CREATE TABLE network_events (
  tenant_id uuid,
  id uuid,
  alarm_id uuid NOT NULL,
  event_time timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CHECK (kind IN ('fault', 'clear')),
  evidence jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, alarm_id) REFERENCES alarms (tenant_id, id)
);

CREATE TABLE agent_versions (
  tenant_id uuid REFERENCES tenants(id),
  agent_id uuid,
  version text,
  name text NOT NULL,
  owner text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'suspended')),
  tool_scopes text[] NOT NULL,
  policy_version text NOT NULL,
  description text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, agent_id, version)
);

CREATE TABLE agent_runs (
  tenant_id uuid,
  id uuid,
  scenario_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  agent_version text NOT NULL,
  trace_id text NOT NULL,
  activity jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, scenario_id) REFERENCES scenarios (tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id, agent_version) REFERENCES agent_versions (tenant_id, agent_id, version)
);

CREATE TABLE remediations (
  tenant_id uuid,
  id uuid,
  incident_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('awaiting approval', 'approved', 'queued', 'succeeded', 'rolled back', 'expired')),
  payload jsonb NOT NULL,
  payload_hash text NOT NULL,
  requester text NOT NULL,
  approver text,
  expires_at timestamptz NOT NULL,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, incident_id),
  FOREIGN KEY (tenant_id, incident_id) REFERENCES incidents (tenant_id, id)
);

CREATE TABLE audit_events (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid,
  incident_id uuid NOT NULL,
  actor text NOT NULL,
  action text NOT NULL,
  detail jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, incident_id) REFERENCES incidents (tenant_id, id)
);

CREATE TABLE telemetry_outbox (
  tenant_id uuid,
  scenario_id uuid,
  payloads jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  last_error text,
  PRIMARY KEY (tenant_id, scenario_id),
  FOREIGN KEY (tenant_id, scenario_id) REFERENCES scenarios (tenant_id, id)
);

CREATE INDEX scenarios_recent ON scenarios (tenant_id, created_at DESC);
CREATE INDEX audit_by_incident ON audit_events (tenant_id, incident_id, sequence);
