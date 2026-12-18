-- Store sanitized discovery evidence and action metadata, never the SSH transcript.
CREATE TABLE device_checks (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL,
    device text NOT NULL,
    operation text NOT NULL,
    actor text NOT NULL,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    status text NOT NULL CHECK (status IN ('started', 'succeeded', 'failed')),
    discovery jsonb,
    PRIMARY KEY (tenant_id,id),
    CHECK (discovery IS NULL OR operation='discover')
);
CREATE INDEX device_checks_latest ON device_checks (tenant_id,device,started_at DESC);
