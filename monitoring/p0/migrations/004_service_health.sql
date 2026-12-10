CREATE TABLE checkout_health_samples (
  tenant_id uuid REFERENCES tenants (id),
  id uuid,
  observed_at timestamptz NOT NULL DEFAULT now(),
  http_status integer NOT NULL,
  latency_ms double precision NOT NULL,
  active_requests integer NOT NULL,
  concurrency_limit integer NOT NULL,
  payloads jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  last_error text,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX checkout_health_recent ON checkout_health_samples (tenant_id, observed_at DESC);
CREATE INDEX checkout_health_pending ON checkout_health_samples (tenant_id, next_attempt)
 WHERE delivered_at IS NULL;

ALTER TABLE checkout_probes ADD COLUMN active_requests integer;
ALTER TABLE checkout_probes ADD COLUMN concurrency_limit integer;
