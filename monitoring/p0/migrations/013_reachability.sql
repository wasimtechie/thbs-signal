-- Poll faults are separate from operator-managed link and service incidents.
CREATE TABLE poll_checkpoints (
  tenant_id uuid NOT NULL,
  resource_id uuid NOT NULL,
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, resource_id),
  FOREIGN KEY (tenant_id, resource_id) REFERENCES resources(tenant_id, id)
);
CREATE TABLE poll_faults (
  tenant_id uuid NOT NULL,
  resource_id uuid NOT NULL,
  id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  opened_at timestamptz,
  recovery_at timestamptz,
  cleared_at timestamptz,
  misses integer NOT NULL DEFAULT 1,
  suppressed boolean NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, resource_id) REFERENCES resources(tenant_id, id),
  FOREIGN KEY (tenant_id, id) REFERENCES network_observations(tenant_id, id)
);
CREATE UNIQUE INDEX poll_fault_active ON poll_faults(tenant_id, resource_id) WHERE cleared_at IS NULL;
CREATE INDEX network_poll_time ON network_observations(tenant_id, observed_at DESC) WHERE source='poll';
