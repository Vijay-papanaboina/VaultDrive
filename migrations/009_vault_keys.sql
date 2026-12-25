CREATE TABLE vault_keys (
  owner_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  vault_id text NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  envelope jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vault_key_backups (
  source_id uuid PRIMARY KEY REFERENCES storage_connections(id) ON DELETE CASCADE,
  revision bigint NOT NULL CHECK (revision > 0),
  synced_at timestamptz NOT NULL DEFAULT now()
);
