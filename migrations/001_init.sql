CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per observation. Title, body, URLs, and dates are never rewritten.
-- Later evidence only changes status and the link to the replacing or closing row.
CREATE TABLE signals (
  id UUID PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id),
  source_url TEXT NOT NULL,
  source_name TEXT NOT NULL,
  event_date DATE NOT NULL,
  date_checked TIMESTAMPTZ NOT NULL,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('company', 'person')),
  subject_name TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  observation TEXT NOT NULL CHECK (observation IN ('open', 'closed', 'update')),
  status TEXT NOT NULL CHECK (status IN ('open', 'superseded', 'closed', 'merged', 'retired')),
  superseded_by UUID REFERENCES signals (id),
  closed_by UUID REFERENCES signals (id),
  merged_into UUID REFERENCES signals (id),
  cluster_id UUID NOT NULL,
  embedding VECTOR(384) NOT NULL,
  search_document TSVECTOR GENERATED ALWAYS AS (
    to_tsvector(
      'english',
      coalesce(subject_name, '') || ' ' || coalesce(title, '') || ' ' || coalesce(body, '')
    )
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT signals_status_links CHECK (
    (status = 'open' AND superseded_by IS NULL AND closed_by IS NULL AND merged_into IS NULL)
    OR (status = 'superseded' AND superseded_by IS NOT NULL)
    OR (status = 'closed' AND closed_by IS NOT NULL)
    OR (status = 'merged' AND merged_into IS NOT NULL)
    OR (status = 'retired')
  )
);

CREATE INDEX signals_workspace_status_idx ON signals (workspace_id, status);
CREATE INDEX signals_workspace_subject_idx ON signals (workspace_id, subject_key);
CREATE INDEX signals_workspace_cluster_idx ON signals (workspace_id, cluster_id);
CREATE INDEX signals_search_idx ON signals USING GIN (search_document);
CREATE INDEX signals_embedding_idx ON signals USING hnsw (embedding vector_cosine_ops);

-- Append-only history of inserts and status changes.
CREATE TABLE signal_log (
  id BIGSERIAL PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id),
  signal_id UUID NOT NULL REFERENCES signals (id),
  action TEXT NOT NULL,
  related_signal_id UUID,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX signal_log_workspace_signal_idx ON signal_log (workspace_id, signal_id, created_at);
