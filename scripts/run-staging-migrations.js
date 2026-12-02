import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { assertStagingEnvironment, assertStagingTarget } from "./staging-safety.js";
import { runStagingDiagnostics } from "./staging-diagnostics.js";

const { Client } = pg;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = [
  { file: "database/001_initial_v1.1.sql", version: "001_initial_v1.1" },
  { file: "database/002_catalog_source_order.sql", version: "002_catalog_source_order" },
  { file: "database/003_orders_idempotency_write_boundary.sql", version: "003_orders_idempotency_write_boundary" },
  { file: "database/004_phase_b_identity_outbox.sql", version: "004_phase_b_identity_outbox" },
  { file: "database/005_whatsapp_delivery_reconciliation.sql", version: "005_whatsapp_delivery_reconciliation" }
];
const LOCK_NAMESPACE = 73120;
const LOCK_ID = 12004;

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export async function runStagingMigrations({ env = process.env, logger = console } = {}) {
  assertStagingEnvironment(env);
  const connectionString = env.STAGING_DATABASE_URL;
  const client = new Client({
    connectionString,
    application_name: "almendras-staging-migrations",
    connectionTimeoutMillis: 10000
  });
  let connected = false;
  let locked = false;
  const applied = [];
  try {
    await client.connect();
    connected = true;
    const identity = await client.query(
      "SELECT current_database() AS database_name, current_setting('server_version_num')::int AS server_version_num"
    );
    assertStagingTarget({ env, connectionString, currentDatabase: identity.rows[0].database_name });
    if (identity.rows[0].server_version_num < 130000) throw new Error("Se requiere PostgreSQL 13 o superior");
    await client.query("SELECT pg_advisory_lock($1::int, $2::int)", [LOCK_NAMESPACE, LOCK_ID]);
    locked = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.staging_migration_audit (
        version TEXT PRIMARY KEY,
        checksum_sha256 CHAR(64) NOT NULL CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
        status TEXT NOT NULL CHECK (status IN ('applying','applied','failed')),
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        applied_at TIMESTAMPTZ,
        last_error TEXT
      )
    `);

    for (const migration of MIGRATIONS) {
      const current = await client.query("SELECT current_database() AS database_name");
      assertStagingTarget({ env, connectionString, currentDatabase: current.rows[0].database_name });
      const sql = await readFile(path.join(ROOT, migration.file), "utf8");
      const checksum = sha256(sql);
      const audit = await client.query(
        "SELECT checksum_sha256,status FROM public.staging_migration_audit WHERE version=$1",
        [migration.version]
      );
      const schemaReady = await client.query(
        "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS schema_table_exists"
      );
      let isApplied = false;
      if (schemaReady.rows[0].schema_table_exists) {
        const recorded = await client.query("SELECT 1 FROM public.schema_migrations WHERE version=$1", [migration.version]);
        isApplied = recorded.rowCount === 1;
      }

      if (audit.rowCount) {
        const prior = audit.rows[0];
        if (String(prior.checksum_sha256).trim() !== checksum) {
          throw new Error("Checksum distinto para " + migration.version + "; requiere revisión manual");
        }
        if ((prior.status === "failed" || prior.status === "applying") && !isApplied) {
          throw new Error("Migración " + migration.version + " quedó en estado " + prior.status + "; no se repetirá automáticamente");
        }
      }

      if (isApplied) {
        await client.query(
          "INSERT INTO public.staging_migration_audit(version,checksum_sha256,status,applied_at) VALUES($1,$2,'applied',now()) " +
          "ON CONFLICT(version) DO UPDATE SET status='applied',applied_at=COALESCE(staging_migration_audit.applied_at,now()),last_error=NULL",
          [migration.version, checksum]
        );
        applied.push({ version: migration.version, status: "already_applied" });
        continue;
      }

      await client.query(
        "INSERT INTO public.staging_migration_audit(version,checksum_sha256,status,started_at,applied_at,last_error) " +
        "VALUES($1,$2,'applying',now(),NULL,NULL) " +
        "ON CONFLICT(version) DO UPDATE SET status='applying',started_at=now(),applied_at=NULL,last_error=NULL",
        [migration.version, checksum]
      );
      try {
        await client.query(sql);
        const verification = await client.query(
          "SELECT current_database() AS database_name, EXISTS(SELECT 1 FROM public.schema_migrations WHERE version=$1) AS recorded",
          [migration.version]
        );
        assertStagingTarget({ env, connectionString, currentDatabase: verification.rows[0].database_name });
        if (!verification.rows[0].recorded) throw new Error("La migración no registró su versión en schema_migrations");
        await client.query(
          "UPDATE public.staging_migration_audit SET status='applied',applied_at=now(),last_error=NULL WHERE version=$1",
          [migration.version]
        );
        applied.push({ version: migration.version, status: "applied" });
      } catch (error) {
        await client.query(
          "UPDATE public.staging_migration_audit SET status='failed',last_error=$2 WHERE version=$1",
          [migration.version, String(error.message || "Error").slice(0, 2000)]
        ).catch(() => {});
        throw error;
      }
    }

    logger.log(JSON.stringify({ environment: "staging", database: "almendras_test", migrations: applied }, null, 2));
    return applied;
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock($1::int, $2::int)", [LOCK_NAMESPACE, LOCK_ID]).catch(() => {});
    if (connected) await client.end();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const task = process.env.STAGING_DIAGNOSTICS_ONLY === "true"
    ? runStagingDiagnostics()
    : runStagingMigrations();
  task.catch(error => {
    console.error("Migraciones staging abortadas:", error.message);
    process.exitCode = 1;
  });
}
