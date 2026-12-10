CREATE TABLE network_collector_health (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  heartbeat_at timestamptz NOT NULL,
  state jsonb NOT NULL
);

CREATE TABLE network_observations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  resource_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('poll','trap','syslog')),
  observed_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  detail jsonb NOT NULL,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,resource_id) REFERENCES resources (tenant_id,id)
);

CREATE INDEX network_observations_device_time
  ON network_observations (tenant_id, resource_id, source, observed_at DESC);
CREATE INDEX network_observations_events
  ON network_observations (tenant_id, observed_at DESC) WHERE source IN ('trap','syslog');

CREATE TABLE network_link_alarms (
  tenant_id uuid NOT NULL,
  resource_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('open','cleared')),
  last_event_id uuid NOT NULL,
  last_event_at timestamptz NOT NULL,
  occurrence_count integer NOT NULL CHECK (occurrence_count >= 1),
  PRIMARY KEY (tenant_id,resource_id),
  FOREIGN KEY (tenant_id,resource_id) REFERENCES resources (tenant_id,id)
);

CREATE TABLE network_telemetry_outbox (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  payloads jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  last_error text,
  PRIMARY KEY (tenant_id,id)
);
