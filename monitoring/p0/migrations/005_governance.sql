CREATE TABLE device_maintenance (
  tenant_id uuid,
  id uuid,
  resource_id uuid NOT NULL,
  starts_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ends_at timestamptz NOT NULL,
  created_by text NOT NULL,
  reason text NOT NULL,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,resource_id) REFERENCES resources (tenant_id,id),
  CHECK (ends_at > starts_at)
);

CREATE INDEX device_maintenance_by_resource ON device_maintenance (tenant_id, resource_id, ends_at);

ALTER TABLE agent_versions DROP CONSTRAINT agent_versions_status_check;
ALTER TABLE agent_versions ADD CONSTRAINT agent_versions_status_check
  CHECK (status IN ('draft', 'pending approval', 'active', 'suspended', 'retired'));

CREATE TABLE agent_audit (
  tenant_id uuid REFERENCES tenants (id),
  id uuid,
  agent_id uuid NOT NULL,
  agent_version text NOT NULL,
  actor text NOT NULL,
  action text NOT NULL,
  reason text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,id)
);
