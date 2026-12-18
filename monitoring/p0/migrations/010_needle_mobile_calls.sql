CREATE TABLE needle_mobile_calls (
  tenant_id uuid REFERENCES tenants(id),
  id uuid,
  platform text NOT NULL,
  operation text NOT NULL,
  outcome text NOT NULL,
  duration_us integer NOT NULL CHECK (duration_us >= 0),
  proposals integer CHECK (proposals >= 0),
  confidence double precision CHECK (confidence BETWEEN 0 AND 1),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,id)
);

CREATE INDEX needle_mobile_recent ON needle_mobile_calls (tenant_id,received_at DESC,id DESC);
