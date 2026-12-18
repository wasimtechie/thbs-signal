CREATE TABLE needle_datasets (
  tenant_id uuid REFERENCES tenants(id),
  id uuid,
  name text NOT NULL,
  filename text NOT NULL,
  examples jsonb NOT NULL,
  train_count integer NOT NULL,
  test_count integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,id)
);

CREATE TABLE needle_training_runs (
  tenant_id uuid,
  id uuid,
  dataset_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  completed_at timestamptz,
  result jsonb,
  failure text,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,dataset_id) REFERENCES needle_datasets (tenant_id,id)
);

CREATE UNIQUE INDEX one_active_needle_training_run ON needle_training_runs (tenant_id)
  WHERE status IN ('queued','running');
