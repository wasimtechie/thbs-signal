CREATE TABLE monitored_devices (
  tenant_id uuid, resource_id uuid, enabled boolean NOT NULL,
  origin text NOT NULL CHECK (origin IN ('physical','simulator')),
  identity_hash text NOT NULL,
  discovery_at timestamptz, changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,resource_id),
  FOREIGN KEY (tenant_id,resource_id) REFERENCES resources(tenant_id,id)
);
CREATE TABLE discovered_links (
  tenant_id uuid, resource_id uuid, protocol text, local_port text, peer text, remote_port text,
  first_seen timestamptz NOT NULL, last_seen timestamptz NOT NULL, present boolean NOT NULL,
  PRIMARY KEY (tenant_id,resource_id,protocol,local_port,peer,remote_port),
  FOREIGN KEY (tenant_id,resource_id) REFERENCES monitored_devices(tenant_id,resource_id)
);
CREATE TABLE poll_policies (
  tenant_id uuid, resource_id uuid, failures int NOT NULL CHECK (failures BETWEEN 1 AND 10),
  successes int NOT NULL CHECK (successes BETWEEN 1 AND 10), critical boolean NOT NULL,
  PRIMARY KEY (tenant_id,resource_id),
  FOREIGN KEY (tenant_id,resource_id) REFERENCES resources(tenant_id,id)
);
ALTER TABLE poll_faults ADD COLUMN good int NOT NULL DEFAULT 0,
  ADD COLUMN severity text, ADD COLUMN recover_after int, ADD COLUMN confirm_after int;
CREATE TABLE outage_incidents (
  tenant_id uuid, id uuid, detection_id uuid NOT NULL, resolution_id uuid,
  confirmed_at timestamptz NOT NULL, resolved_at timestamptz,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,id) REFERENCES poll_faults(tenant_id,id),
  FOREIGN KEY (tenant_id,detection_id) REFERENCES network_observations(tenant_id,id),
  FOREIGN KEY (tenant_id,resolution_id) REFERENCES network_observations(tenant_id,id)
);
INSERT INTO outage_incidents
SELECT tenant_id,id,id,NULL,opened_at,cleared_at FROM poll_faults WHERE opened_at IS NOT NULL AND NOT suppressed;
CREATE TABLE fault_transitions (
  tenant_id uuid, fault_id uuid, event_id uuid, observed_at timestamptz NOT NULL,
  previous text, state text NOT NULL, severity text NOT NULL,
  PRIMARY KEY (tenant_id,event_id),
  FOREIGN KEY (tenant_id,fault_id) REFERENCES poll_faults(tenant_id,id),
  FOREIGN KEY (tenant_id,event_id) REFERENCES network_observations(tenant_id,id)
);
CREATE INDEX fault_history ON fault_transitions (tenant_id,fault_id,observed_at);
ALTER TABLE network_observations ADD COLUMN kafka_topic text, ADD COLUMN kafka_partition int, ADD COLUMN kafka_offset bigint;
CREATE UNIQUE INDEX broker_position ON network_observations (tenant_id,kafka_topic,kafka_partition,kafka_offset)
WHERE kafka_topic IS NOT NULL;
CREATE TABLE monitoring_audit (
  tenant_id uuid REFERENCES tenants(id), device text NOT NULL, actor text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(), settings jsonb NOT NULL
);
