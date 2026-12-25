-- An account-wide key cannot be assigned to a source without the owner's choice.
-- Preserve the encrypted record for recovery and start each source independently.
ALTER TABLE vault_keys RENAME TO vault_key_archive;
ALTER TABLE vault_key_backups RENAME TO vault_key_backup_archive;

CREATE TABLE vault_keys (
  source_id uuid PRIMARY KEY REFERENCES storage_connections(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  vault_id text NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  envelope jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, vault_id)
);

CREATE TABLE vault_key_backups (
  source_id uuid PRIMARY KEY REFERENCES vault_keys(source_id) ON DELETE CASCADE,
  revision bigint NOT NULL CHECK (revision > 0),
  synced_at timestamptz NOT NULL DEFAULT now()
);
