ALTER TABLE needle_mobile_calls ADD COLUMN journey varchar(32);
CREATE INDEX needle_visit_idx ON needle_mobile_calls (tenant_id, journey, received_at DESC)
    WHERE journey IS NOT NULL;

CREATE TABLE field_assist_requests (
    tenant_id uuid REFERENCES tenants(id),
    id uuid,
    started_at timestamptz NOT NULL,
    operation text NOT NULL,
    method text NOT NULL,
    channel text NOT NULL,
    status smallint NOT NULL CHECK (status BETWEEN 100 AND 599),
    duration_us bigint NOT NULL,
    db_calls integer NOT NULL,
    omitted integer NOT NULL,
    journey varchar(32),
    PRIMARY KEY (tenant_id, id)
);
CREATE INDEX field_requests_recent ON field_assist_requests (tenant_id, started_at DESC);
CREATE INDEX field_requests_journey ON field_assist_requests (tenant_id, journey, started_at DESC)
    WHERE journey IS NOT NULL;
CREATE INDEX telemetry_pending ON network_telemetry_outbox (tenant_id, next_attempt)
    WHERE delivered_at IS NULL;
