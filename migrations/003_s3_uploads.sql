BEGIN;

ALTER TABLE storage_s3_connections
  ADD COLUMN IF NOT EXISTS allow_uploads boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS storage_s3_uploads (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES storage_s3_connections(source_id) ON DELETE CASCADE,
  object_key text NOT NULL,
  meta_upload_id text NOT NULL,
  meta_size integer NOT NULL CHECK (meta_size > 0),
  meta_accepted boolean NOT NULL DEFAULT false,
  payload_upload_id text,
  payload_size bigint,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, object_key),
  CHECK ((payload_upload_id IS NULL) = (payload_size IS NULL))
);

COMMIT;
