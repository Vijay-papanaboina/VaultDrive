BEGIN;

ALTER TABLE storage_connections
  ALTER COLUMN google_subject DROP NOT NULL,
  ALTER COLUMN credential DROP NOT NULL;

CREATE TABLE IF NOT EXISTS storage_s3_connections (
  source_id uuid PRIMARY KEY REFERENCES storage_connections(id) ON DELETE CASCADE,
  role_arn text NOT NULL,
  bucket text NOT NULL,
  region text NOT NULL,
  prefix text NOT NULL
);

COMMIT;
