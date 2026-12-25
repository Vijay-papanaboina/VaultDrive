ALTER TABLE storage_s3_connections ADD COLUMN allow_deletes boolean NOT NULL DEFAULT false;
ALTER TABLE storage_gcs_connections ADD COLUMN allow_deletes boolean NOT NULL DEFAULT false;
ALTER TABLE storage_azure_connections ADD COLUMN allow_deletes boolean NOT NULL DEFAULT false;
