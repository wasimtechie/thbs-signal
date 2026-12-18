CREATE INDEX agent_jobs_history ON agent_jobs (tenant_id, created_at DESC, id DESC);
CREATE INDEX agent_observations_history ON agent_observations (tenant_id, received_at DESC, event_id DESC);

CREATE TABLE knowledge_datasets (
  tenant_id uuid REFERENCES tenants(id),
  id uuid,
  name text NOT NULL,
  filename text NOT NULL,
  row_count integer NOT NULL CHECK (row_count > 0),
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,id)
);

CREATE TABLE knowledge_entries (
  tenant_id uuid,
  dataset_id uuid,
  position integer,
  title text NOT NULL,
  content text NOT NULL,
  terms tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('simple', content), 'B')
  ) STORED,
  PRIMARY KEY (tenant_id,dataset_id,position),
  FOREIGN KEY (tenant_id,dataset_id) REFERENCES knowledge_datasets (tenant_id,id) ON DELETE CASCADE
);

CREATE INDEX knowledge_entry_terms ON knowledge_entries USING gin (terms);
