import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { getMigrations } from "better-auth/db/migration";

const root = new URL("../", import.meta.url);
const migrationDirectory = new URL("../migrations/", import.meta.url);
const LOCK_ID = "528841388479257053";
const BASELINE = "005_azure_sources.sql";

// Earlier deployments ran these SQL files directly. Check the shape before
// recording the adopted baseline. Additional columns on old tables are allowed.
const baseline = {
  storage_connections: "id:uuid! owner_id:text! provider:text! label:text! google_subject:text credential:text root_folder_id:text created_at:timestamptz!",
  storage_oauth_attempts: "state_hash:text! owner_id:text! session_id:text! verifier:text! expires_at:timestamptz!",
  storage_s3_connections: "source_id:uuid! role_arn:text! bucket:text! region:text! prefix:text! allow_uploads:bool!",
  storage_s3_uploads: "id:uuid! source_id:uuid! object_key:text! meta_upload_id:text! meta_size:int4! meta_accepted:bool! payload_upload_id:text payload_size:int8 completed_at:timestamptz created_at:timestamptz!",
  storage_gcs_connections: "source_id:uuid! project_id:text! bucket:text! prefix:text! allow_uploads:bool!",
  storage_gcs_uploads: "id:uuid! source_id:uuid! object_key:text! meta_size:int4! meta_generation:text payload_size:int8 completed_at:timestamptz created_at:timestamptz!",
  storage_azure_connections: "source_id:uuid! tenant_id:uuid! client_id:uuid! account:text! container:text! prefix:text! allow_uploads:bool!",
  storage_azure_uploads: "id:uuid! source_id:uuid! object_key:text! meta_size:int4! payload_size:int8 completed_at:timestamptz created_at:timestamptz! meta_etag:text",
};

async function verifyBaseline(client) {
  const { rows } = await client.query(
    `SELECT table_name, column_name, udt_name, is_nullable
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
    [Object.keys(baseline)],
  );
  const columns = new Map(rows.map((column) => [`${column.table_name}.${column.column_name}`, column]));
  for (const [table, fields] of Object.entries(baseline)) {
    for (const field of fields.split(" ")) {
      const [name, spec] = field.split(":");
      const key = `${table}.${name}`;
      const column = columns.get(key);
      const required = spec.endsWith("!");
      if (!column || column.udt_name !== spec.replace(/!$/, "") || (column.is_nullable === "NO") !== required) {
        throw new Error(`Existing storage schema differs at ${key}. Repair the schema before recording the baseline.`);
      }
    }
  }

  const { rows: constraints } = await client.query(
    `SELECT cls.relname AS table_name,
            count(*) FILTER (WHERE c.contype = 'p')::int AS primary_keys,
            count(*) FILTER (WHERE c.contype = 'f' AND c.convalidated)::int AS foreign_keys,
            count(*) FILTER (WHERE c.contype = 'u')::int AS unique_keys
       FROM pg_constraint c JOIN pg_class cls ON cls.oid = c.conrelid
       JOIN pg_namespace ns ON ns.oid = cls.relnamespace
      WHERE ns.nspname = current_schema() AND cls.relname = ANY($1::text[])
      GROUP BY cls.relname`,
    [Object.keys(baseline)],
  );
  const byTable = new Map(constraints.map((row) => [row.table_name, row]));
  for (const table of Object.keys(baseline)) {
    const actual = byTable.get(table);
    const needsUniqueKey = table === "storage_connections" || table.endsWith("_uploads");
    if (actual?.primary_keys !== 1 || actual.foreign_keys < 1 || (needsUniqueKey && actual.unique_keys < 1)) {
      throw new Error(`Existing storage constraints differ at ${table}. Repair the schema before recording the baseline.`);
    }
  }
}

export async function runStorageMigrations(client, directory = migrationDirectory) {
  const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  const numbers = new Set();
  const migrations = [];
  for (const name of names) {
    const match = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(name);
    if (!match || numbers.has(match[1])) throw new Error(`Invalid or duplicate storage migration number: ${name}`);
    numbers.add(match[1]);
    const raw = await readFile(new URL(name, directory), "utf8");
    const checksum = createHash("sha256").update(raw).digest("hex");
    // Files 001 through 005 predate the runner and contain transaction wrappers.
    // The runner owns the transaction so DDL and history commit together.
    const sql = name <= BASELINE ? raw.trim().replace(/^BEGIN;\s*/i, "").replace(/\s*COMMIT;$/i, "") : raw;
    migrations.push({ name, sql, checksum });
  }
  if (!names.includes(BASELINE)) throw new Error("The initial storage migration files are missing.");

  await client.query("BEGIN");
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS vaultdrive_schema_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query("SELECT name, checksum FROM vaultdrive_schema_migrations ORDER BY name");
    for (const [index, applied] of rows.entries()) {
      const expected = migrations[index];
      if (!expected || expected.name !== applied.name || expected.checksum !== applied.checksum) {
        throw new Error(`Migration history does not match the checked-in files at ${applied.name}.`);
      }
    }

    const pending = migrations.slice(rows.length);
    for (const migration of pending) {
      await client.query(migration.sql);
      if (migration.name === BASELINE) await verifyBaseline(client);
      await client.query("INSERT INTO vaultdrive_schema_migrations (name, checksum) VALUES ($1, $2)", [migration.name, migration.checksum]);
    }
    await client.query("COMMIT");
    return pending.map(({ name }) => name);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function main() {
  for (const name of [".env.local", ".env"]) {
    const path = new URL(name, root);
    if (existsSync(path)) process.loadEnvFile(path);
  }
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) return { url: new URL(specifier.slice(2) + ".ts", root).href, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  const [{ auth }, { database }] = await Promise.all([import("../lib/auth.ts"), import("../lib/database.ts")]);
  try {
    const client = await database.connect();
    try {
      await client.query("SET lock_timeout = '30s'");
      await client.query("SELECT pg_advisory_lock($1::bigint)", [LOCK_ID]);
      const betterAuth = await getMigrations(auth.options);
      await betterAuth.runMigrations();
      const applied = await runStorageMigrations(client);
      console.log(applied.length ? `Applied storage migrations: ${applied.join(", ")}` : "Storage schema is up to date.");
    } finally {
      // Close the physical connection to release the session-level lock.
      client.release(true);
    }
  } finally {
    await database.end();
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Database migration failed.");
    process.exitCode = 1;
  }
}
