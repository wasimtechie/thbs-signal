ALTER TABLE agent_runs
  ADD COLUMN parent_run_id uuid,
  ADD COLUMN session_id uuid,
  ADD COLUMN span_id text,
  ADD COLUMN execution text NOT NULL DEFAULT 'legacy',
  ADD COLUMN status text NOT NULL DEFAULT 'recorded',
  ADD CONSTRAINT agent_runs_parent_fk FOREIGN KEY (tenant_id,parent_run_id)
    REFERENCES agent_runs (tenant_id,id);

CREATE INDEX agent_runs_scenario_recent ON agent_runs (tenant_id,scenario_id,created_at DESC);
CREATE INDEX agent_runs_session ON agent_runs (tenant_id,session_id);
CREATE UNIQUE INDEX one_active_evidence_reviewer_version ON agent_versions (tenant_id,agent_id)
  WHERE policy_version='p0-evidence-review-v1' AND status='active';

CREATE TABLE agent_jobs (
  tenant_id uuid,
  id uuid,
  scenario_id uuid NOT NULL,
  checkout_span_id text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','succeeded','failed','denied')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,scenario_id) REFERENCES scenarios (tenant_id,id)
);

CREATE UNIQUE INDEX agent_jobs_one_pending ON agent_jobs (tenant_id,scenario_id) WHERE status='queued';
CREATE INDEX agent_jobs_recent ON agent_jobs (tenant_id,scenario_id,created_at DESC);

CREATE TABLE agent_model_prices (
  provider text,
  model text,
  version text,
  input_usd_per_million numeric(14,6) NOT NULL CHECK (input_usd_per_million >= 0),
  output_usd_per_million numeric(14,6) NOT NULL CHECK (output_usd_per_million >= 0),
  PRIMARY KEY (provider,model,version)
);

INSERT INTO agent_model_prices VALUES ('llama.cpp','qwen2.5-0.5b-instruct-q4_k_m','local-v1',0,0);

CREATE TABLE agent_model_calls (
  tenant_id uuid,
  run_id uuid,
  span_id text,
  provider text NOT NULL,
  model text NOT NULL,
  status text NOT NULL CHECK (status IN ('succeeded','unavailable','invalid response')),
  duration_ms double precision NOT NULL,
  input_tokens integer CHECK (input_tokens >= 0),
  output_tokens integer CHECK (output_tokens >= 0),
  price_version text,
  estimated_cost_usd numeric(22,12) CHECK (estimated_cost_usd >= 0),
  at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id,run_id,span_id),
  FOREIGN KEY (tenant_id,run_id) REFERENCES agent_runs (tenant_id,id),
  FOREIGN KEY (provider,model,price_version) REFERENCES agent_model_prices(provider,model,version)
);

CREATE TABLE agent_telemetry_outbox (
  tenant_id uuid,
  id uuid,
  payloads jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  last_error text,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,id) REFERENCES agent_jobs (tenant_id,id)
);

CREATE TABLE alert_deliveries (
  tenant_id uuid,
  id uuid,
  scenario_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('checkout.degraded','checkout.recovered')),
  destination text NOT NULL,
  route_hash text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','retrying','delivered','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  last_http_status integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at timestamptz,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,scenario_id,event_type),
  FOREIGN KEY (tenant_id,scenario_id) REFERENCES scenarios (tenant_id,id)
);

CREATE INDEX pending_alert_deliveries ON alert_deliveries (tenant_id,next_attempt)
  WHERE status IN ('queued','retrying');
