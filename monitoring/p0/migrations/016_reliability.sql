-- One incident per active failure. Keep the first symptom and the verification evidence.
CREATE TABLE reliability_cases (
  tenant_id uuid REFERENCES tenants(id),
  id uuid,
  kind text NOT NULL CHECK (kind IN ('availability','telemetry','probe','visit','poll')),
  scope text NOT NULL,
  owner text NOT NULL,
  state text NOT NULL CHECK (state IN ('open','verifying','recovered')),
  opened_at timestamptz NOT NULL,
  acknowledged_at timestamptz,
  acknowledged_by text,
  accepted_at timestamptz,
  recovered_at timestamptz,
  reason text NOT NULL,
  verification text,
  first_trace text,
  final_trace text,
  PRIMARY KEY (tenant_id,id),
  CHECK ((state='recovered') = (recovered_at IS NOT NULL))
);
CREATE UNIQUE INDEX active_reliability_case ON reliability_cases(tenant_id,kind,scope)
    WHERE recovered_at IS NULL;
CREATE INDEX reliability_history ON reliability_cases(tenant_id,opened_at DESC);

CREATE TABLE field_watch (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  started_at timestamptz NOT NULL,
  observed_at timestamptz NOT NULL,
  last_success timestamptz,
  first_failure timestamptz,
  successes integer NOT NULL,
  failures integer NOT NULL,
  duration_ms integer NOT NULL
);

-- Use the existing transactional outbox and receiver. New events are pinned to local delivery.
ALTER TABLE alert_deliveries
  ALTER COLUMN scenario_id DROP NOT NULL,
  ADD COLUMN case_id uuid,
  ADD CONSTRAINT alert_case_fk FOREIGN KEY (tenant_id,case_id) REFERENCES reliability_cases(tenant_id,id),
  ADD CONSTRAINT alert_once_per_phase UNIQUE (tenant_id,case_id,event_type),
  DROP CONSTRAINT alert_deliveries_event_type_check,
  ADD CONSTRAINT alert_type_target CHECK
    ((scenario_id IS NOT NULL AND case_id IS NULL AND event_type IN ('checkout.degraded','checkout.recovered'))
    OR (scenario_id IS NULL AND case_id IS NOT NULL AND event_type IN ('case.opened','case.recovered')));
