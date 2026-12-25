import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { runStorageMigrations } from "./migrate-database.mjs";

const url = process.env.VAULTDRIVE_STORAGE_TEST_DATABASE_URL;
assert.ok(url, "Set VAULTDRIVE_STORAGE_TEST_DATABASE_URL to a disposable test database.");

for (const index of [0, 1]) {
  const result = spawnSync(process.execPath, ["tools/migrate-database.mjs"], {
    env: { ...process.env, DATABASE_URL: url },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  if (index === 1) assert.match(result.stdout, /up to date/);
}

const client = new Client({ connectionString: url });
const schema = `legacy_${randomUUID().replaceAll("-", "")}`;
const scratch = await mkdtemp(join(tmpdir(), "vaultdrive-migration-test-"));
const migrations = pathToFileURL(scratch + "/");
await cp(new URL("../migrations/", import.meta.url), scratch, { recursive: true });
await client.connect();
try {
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`SET search_path TO ${schema}`);
  await client.query('CREATE TABLE "user" (id text PRIMARY KEY)');
  // Simulate an existing site that applied the first storage migration by hand.
  await client.query(await readFile(new URL("001_storage_connections.sql", migrations), "utf8"));
  const id = randomUUID();
  await client.query('INSERT INTO "user" (id) VALUES ($1)', [id]);
  await client.query("INSERT INTO storage_connections (id, owner_id, provider, label, google_subject, credential) VALUES ($1, $2, 'google-drive', 'Existing vault', 'subject', 'fixture')", [randomUUID(), id]);
  await client.query("INSERT INTO storage_connections (id, owner_id, provider, label, google_subject, credential) VALUES ($1, $2, 'google-drive', 'Existing vault', 'other', 'fixture')", [randomUUID(), id]);
  const perSource = new URL("010_source_vault_keys.sql", migrations);
  const migration = await readFile(perSource, "utf8");
  const deletion = new URL("011_object_deletion.sql", migrations);
  const deletionSql = await readFile(deletion, "utf8");
  await rm(deletion);
  await rm(perSource);
  assert.equal((await runStorageMigrations(client, migrations)).length, 9);
  await client.query("INSERT INTO vault_keys (owner_id, vault_id, revision, envelope) VALUES ($1, 'old-vault', 1, $2)", [id, { fixture: true }]);
  await client.query("INSERT INTO vault_key_backups (source_id, revision) SELECT id, 1 FROM storage_connections WHERE owner_id = $1", [id]);
  await writeFile(perSource, migration);
  await writeFile(deletion, deletionSql);
  assert.deepEqual(await runStorageMigrations(client, migrations), ["010_source_vault_keys.sql", "011_object_deletion.sql"]);
  assert.deepEqual((await client.query("SELECT envelope FROM vault_key_archive WHERE owner_id = $1", [id])).rows[0].envelope, { fixture: true });
  assert.equal((await client.query("SELECT count(*) FROM vault_key_backup_archive")).rows[0].count, "2");
  assert.equal((await client.query("SELECT count(*) FROM vault_keys")).rows[0].count, "0");
  const names = await client.query("SELECT display_name FROM storage_connections ORDER BY display_name");
  assert.deepEqual(names.rows.map(row => row.display_name), ["Existing vault", "Existing vault (2)"]);
  await assert.rejects(client.query("UPDATE storage_connections SET display_name = NULL"), { code: "23502" });
  assert.equal((await client.query("SELECT label FROM storage_connections")).rows[0].label, "Existing vault");
  assert.deepEqual(await runStorageMigrations(client, migrations), []);

  const forward = new URL("012_fixture.sql", migrations);
  await writeFile(forward, "CREATE TABLE rollback_probe (id integer); SELECT * FROM nonexistent_fixture;");
  await assert.rejects(runStorageMigrations(client, migrations));
  const { rows } = await client.query("SELECT to_regclass('rollback_probe') AS probe");
  assert.equal(rows[0].probe, null);
  await writeFile(forward, "CREATE TABLE rollback_probe (id integer);");
  assert.deepEqual(await runStorageMigrations(client, migrations), ["012_fixture.sql"]);

  await writeFile(forward, "-- changed after application\nCREATE TABLE rollback_probe (id integer);");
  await assert.rejects(runStorageMigrations(client, migrations), /history does not match/);
  console.log("PASS migration bootstrapping, legacy adoption, rerun, rollback, and checksum validation");
} finally {
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await client.end();
    await rm(scratch, { recursive: true, force: true });
  }
}
