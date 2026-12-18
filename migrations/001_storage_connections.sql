BEGIN;

CREATE TABLE IF NOT EXISTS storage_connections (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  provider text NOT NULL,
  label text NOT NULL,
  google_subject text NOT NULL,
  credential text NOT NULL,
  root_folder_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, provider, google_subject, root_folder_id)
);

CREATE INDEX IF NOT EXISTS storage_connections_owner_idx
  ON storage_connections (owner_id, created_at);

CREATE TABLE IF NOT EXISTS storage_oauth_attempts (
  state_hash text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  session_id text NOT NULL,
  verifier text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS storage_oauth_attempts_expiry_idx ON storage_oauth_attempts (expires_at);

COMMIT;
