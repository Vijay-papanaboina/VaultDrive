ALTER TABLE storage_connections ADD COLUMN display_name text;

CREATE UNIQUE INDEX storage_connections_owner_display_name
  ON storage_connections (owner_id, lower(display_name));

-- Assign a readable name on creation, activation, and backfill.
CREATE FUNCTION assign_storage_source_name() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  base_name text;
  suffix text := '';
  number integer := 1;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('storage_source_names'), hashtext(NEW.owner_id));
  IF TG_OP = 'UPDATE' AND OLD.display_name IS NOT NULL AND (OLD.root_folder_id IS NOT NULL OR NEW.root_folder_id IS NULL) THEN
    RETURN NEW;
  END IF;
  base_name := left(btrim(regexp_replace(NEW.label, '[[:cntrl:]]', ' ', 'g')), 80);
  IF base_name = '' THEN base_name := 'Storage'; END IF;
  LOOP
    NEW.display_name := left(base_name, 80 - length(suffix)) || suffix;
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM storage_connections
      WHERE owner_id = NEW.owner_id AND id <> NEW.id AND lower(display_name) = lower(NEW.display_name)
    );
    number := number + 1;
    suffix := ' (' || number || ')';
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER storage_source_name_before_activation
  BEFORE INSERT OR UPDATE OF root_folder_id, display_name ON storage_connections
  FOR EACH ROW EXECUTE FUNCTION assign_storage_source_name();

UPDATE storage_connections SET root_folder_id = root_folder_id;

ALTER TABLE storage_connections ALTER COLUMN display_name SET NOT NULL;
ALTER TABLE storage_connections ADD CONSTRAINT storage_connections_display_name_valid CHECK (
  length(display_name) BETWEEN 1 AND 80 AND display_name = btrim(display_name) AND display_name !~ '[[:cntrl:]]'
);
