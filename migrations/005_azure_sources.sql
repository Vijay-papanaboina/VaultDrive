BEGIN;

CREATE TABLE IF NOT EXISTS storage_azure_connections (
  source_id uuid PRIMARY KEY REFERENCES storage_connections(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  client_id uuid NOT NULL,
  account text NOT NULL,
  container text NOT NULL,
  prefix text NOT NULL,
  allow_uploads boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS storage_azure_uploads (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES storage_azure_connections(source_id) ON DELETE CASCADE,
  object_key text NOT NULL,
  meta_size integer NOT NULL CHECK (meta_size > 0),
  payload_size bigint CHECK (payload_size > 0),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, object_key)
);

ALTER TABLE storage_azure_uploads ADD COLUMN IF NOT EXISTS meta_etag text;

COMMIT;
