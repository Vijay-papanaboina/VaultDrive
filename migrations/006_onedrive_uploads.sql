CREATE TABLE storage_onedrive_uploads (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES storage_connections(id) ON DELETE CASCADE,
  folder_id text NOT NULL,
  opaque_id text NOT NULL,
  meta_size integer NOT NULL,
  payload_size bigint,
  meta_id text,
  payload_id text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX storage_onedrive_pending_pair
  ON storage_onedrive_uploads (source_id, folder_id, opaque_id) WHERE completed_at IS NULL;
