ALTER TABLE scenarios DROP CONSTRAINT scenarios_source_check;
ALTER TABLE scenarios ADD CONSTRAINT scenarios_source_check
  CHECK (source IN ('fixture','collector','application'));

ALTER TABLE incidents DROP CONSTRAINT incidents_status_check;
ALTER TABLE incidents ADD CONSTRAINT incidents_status_check
  CHECK (status IN ('new','acknowledged','investigating','awaiting approval','remediating','recovered','resolved'));

ALTER TABLE remediations DROP CONSTRAINT remediations_status_check;
ALTER TABLE remediations ADD CONSTRAINT remediations_status_check
  CHECK (status IN ('awaiting approval','approved','queued','executing','succeeded','rolled back','expired',
                   'cancelled','escalated'));
DROP INDEX one_pending_recovery_per_incident;
CREATE UNIQUE INDEX one_pending_recovery_per_incident ON remediations (tenant_id,incident_id)
  WHERE status IN ('awaiting approval','approved','queued','executing');
ALTER TABLE remediations ADD COLUMN effect_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE remediations ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE service_objectives (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  window_minutes integer NOT NULL CHECK (window_minutes BETWEEN 5 AND 60),
  latency_limit_ms integer NOT NULL CHECK (latency_limit_ms BETWEEN 50 AND 5000),
  target_percent double precision NOT NULL CHECK (target_percent BETWEEN 50 AND 100),
  inference_ttl_minutes integer NOT NULL CHECK (inference_ttl_minutes BETWEEN 1 AND 1440),
  evidence_window_minutes integer NOT NULL CHECK (evidence_window_minutes BETWEEN 1 AND 60),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by text NOT NULL
);

CREATE TABLE observed_dependencies (
  tenant_id uuid REFERENCES tenants(id),
  source text,
  target text,
  trace_id text NOT NULL,
  observed_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,source,target)
);

CREATE TABLE independent_app_probes (
  tenant_id uuid,
  scenario_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  http_status integer,
  PRIMARY KEY (tenant_id,scenario_id),
  FOREIGN KEY (tenant_id,scenario_id) REFERENCES scenarios (tenant_id,id)
);

CREATE TABLE agent_profiles (
  tenant_id uuid REFERENCES tenants(id),
  agent_id uuid,
  name text NOT NULL,
  owner text NOT NULL,
  runtime text NOT NULL,
  deployment text NOT NULL,
  model_provider text NOT NULL,
  model_name text NOT NULL,
  risk text NOT NULL CHECK (risk IN ('low','medium','high')),
  loop_limit integer NOT NULL CHECK (loop_limit BETWEEN 2 AND 30),
  PRIMARY KEY (tenant_id,agent_id),
  UNIQUE (tenant_id,name)
);
CREATE UNIQUE INDEX one_active_registered_agent_version ON agent_versions (tenant_id,agent_id)
  WHERE policy_version='p0-observe-only-v1' AND status='active';

CREATE TABLE agent_observations (
  tenant_id uuid REFERENCES tenants(id),
  event_id uuid,
  agent_id uuid NOT NULL,
  agent_version text NOT NULL,
  run_id uuid,
  action text NOT NULL,
  trace_id text NOT NULL,
  span_id text NOT NULL,
  identity_state text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,event_id)
);
CREATE INDEX agent_observation_action ON agent_observations (tenant_id,agent_id,agent_version,run_id,action);

CREATE TABLE agent_loop_alerts (
  tenant_id uuid REFERENCES tenants(id),
  id uuid,
  agent_id uuid NOT NULL,
  agent_version text NOT NULL,
  run_id uuid NOT NULL,
  action text NOT NULL,
  threshold integer NOT NULL,
  trace_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,id)
);
