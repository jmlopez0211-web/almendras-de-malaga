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
  { file: "database/005_whatsapp_delivery_reconciliation.sql", version: "005_whatsapp_delivery_reconciliation" },
  { file: "database/006_whatsapp_conversation_history.sql", version: "006_whatsapp_conversation_history" }
];
const LOCK_NAMESPACE = 73120;
const LOCK_ID = 12004;

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function prepareMigration003Roles(client, env) {
  const identity = await client.query(
    "SELECT current_user AS role_name, r.rolcreaterole FROM pg_roles r WHERE r.rolname=current_user"
  );
  if (!identity.rows[0]?.rolcreaterole) {
    throw new Error("El usuario de staging no tiene CREATEROLE; no se pueden preparar los roles de la migración 003");
  }
  const writerPassword = env.STAGING_ORDER_WRITER_PASSWORD;
  if (typeof writerPassword !== "string" || writerPassword.length < 32) {
    throw new Error("STAGING_ORDER_WRITER_PASSWORD debe contener al menos 32 caracteres; longitud recibida: " + (writerPassword?.length ?? 0));
  }
  const quotedWriter = await client.query("SELECT format('%L',$1::text) AS literal", [writerPassword]);

  const executor = await client.query(
    "SELECT rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname='almendras_order_executor'"
  );
  if (!executor.rowCount) {
    await client.query(
      "CREATE ROLE almendras_order_executor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
    );
  } else {
    const flags = executor.rows[0];
    if (flags.rolcanlogin || flags.rolsuper || flags.rolcreatedb || flags.rolcreaterole ||
        flags.rolreplication || flags.rolbypassrls) {
      throw new Error("almendras_order_executor existe con atributos no esperados; requiere revisión manual");
    }
  }

  const writer = await client.query(
    "SELECT rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname='almendras_order_writer'"
  );
  if (!writer.rowCount) {
    await client.query(
      "CREATE ROLE almendras_order_writer LOGIN PASSWORD " + quotedWriter.rows[0].literal +
      " NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
    );
  } else {
    const flags = writer.rows[0];
    if (!flags.rolcanlogin || flags.rolsuper || flags.rolcreatedb || flags.rolcreaterole ||
        flags.rolreplication || flags.rolbypassrls) {
      throw new Error("almendras_order_writer existe con atributos no esperados; no se modificará");
    }
  }

  await client.query("GRANT almendras_order_executor TO CURRENT_USER WITH SET TRUE");
  const membership = await client.query(
    "SELECT bool_or(m.set_option) AS set_option FROM pg_auth_members m " +
    "JOIN pg_roles target ON target.oid=m.roleid " +
    "JOIN pg_roles member ON member.oid=m.member " +
    "WHERE target.rolname='almendras_order_executor' AND member.rolname=current_user"
  );
  if (!membership.rows[0]?.set_option) {
    throw new Error("No se pudo habilitar SET temporal para transferir las funciones al rol ejecutor");
  }
}

async function recoverRolledBackMigration(client, migrationVersion) {
  const versions = {
    "003_orders_idempotency_write_boundary": "003",
    "004_phase_b_identity_outbox": "004",
    "005_whatsapp_delivery_reconciliation": "005",
    "006_whatsapp_conversation_history": "006"
  };
  const kind = versions[migrationVersion];
  if (!kind) return false;
  const recorded = await client.query("SELECT 1 FROM public.schema_migrations WHERE version=$1", [migrationVersion]);
  if (recorded.rowCount) return false;

  let state;
  if (kind === "003") {
    state = await client.query(`
      SELECT
        EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public'
          AND table_name='orders' AND column_name='request_payload_sha256') AS object_a,
        EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.orders'::regclass
          AND conname='orders_request_payload_sha256_format') AS object_b,
        (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public' AND p.proname IN
          ('create_order_atomic','find_order_by_id','find_order_by_request_key','list_orders_for_customer')) AS function_count,
        EXISTS(SELECT 1 FROM pg_roles WHERE rolname='almendras_order_executor'
          AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) AS unsafe_executor,
        EXISTS(SELECT 1 FROM pg_roles WHERE rolname='almendras_order_writer'
          AND (NOT rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) AS unsafe_writer
    `);
    const s=state.rows[0];
    if(s.object_a||s.object_b||s.function_count!==0||s.unsafe_executor||s.unsafe_writer)return false;
  } else if (kind === "004") {
    state = await client.query(`
      SELECT
        to_regclass('public.web_auth_challenges') IS NOT NULL AS object_a,
        to_regclass('public.web_sessions') IS NOT NULL AS object_b,
        to_regclass('public.notification_outbox') IS NOT NULL AS object_c,
        (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public' AND p.proname IN (
            'resolve_whatsapp_customer','ensure_whatsapp_conversation','register_whatsapp_inbound',
            'claim_whatsapp_events','finish_whatsapp_event','create_web_auth_challenge',
            'verify_web_auth_challenge','resolve_web_session','enqueue_order_notification',
            'enqueue_whatsapp_reply','claim_notification_outbox','complete_notification_outbox',
            'fail_notification_outbox'
          )) AS function_count
    `);
    const s=state.rows[0];
    if(s.object_a||s.object_b||s.object_c||s.function_count!==0)return false;
  } else if (kind === "005") {
    state = await client.query(`
      SELECT to_regclass('public.whatsapp_delivery_status_events') IS NOT NULL AS object_a,
        (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public' AND p.proname IN
          ('reconcile_whatsapp_delivery_statuses','record_whatsapp_delivery_status')) AS function_count
    `);
    const s=state.rows[0];
    if(s.object_a||s.function_count!==0)return false;
  } else {
    state = await client.query("SELECT to_regprocedure('public.get_whatsapp_conversation_history(uuid,uuid,uuid,integer)') IS NOT NULL AS object_a");
    if(state.rows[0].object_a)return false;
  }
  await client.query(
    "DELETE FROM public.staging_migration_audit WHERE version=$1 AND status IN ('applying','failed')",
    [migrationVersion]
  );
  return true;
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
      const sourceSql = await readFile(path.join(ROOT, migration.file), "utf8");
      const checksum = sha256(sourceSql);
      let sql = sourceSql;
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
        if ((prior.status === "applying" || prior.status === "failed") && !isApplied) {
          const recovered = await recoverRolledBackMigration(client, migration.version);
          if (!recovered) {
            throw new Error("Migración " + migration.version + " quedó en estado " + prior.status +
              " y presenta objetos o registro parcial; requiere revisión manual");
          }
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

      if (["003_orders_idempotency_write_boundary", "004_phase_b_identity_outbox", "005_whatsapp_delivery_reconciliation", "006_whatsapp_conversation_history"].includes(migration.version)) {
        await prepareMigration003Roles(client, env);
      }
      if (["005_whatsapp_delivery_reconciliation", "006_whatsapp_conversation_history"].includes(migration.version)) {
        await client.query("GRANT CREATE ON SCHEMA public TO almendras_order_executor");
      }
      if (migration.version === "003_orders_idempotency_write_boundary") {
        const rolesBlock = /DO \$roles\$[\s\S]*?\$roles\$;/;
        if (!rolesBlock.test(sql)) {
          throw new Error("No se pudo identificar el bloque de roles de la migración 003; se aborta sin modificar el SQL");
        }
        sql = sql.replace(rolesBlock, "-- Roles preprovisionados de forma compatible con Render; checksum del SQL original conservado.");
        logger.log("Migración 003: roles preprovisionados con CREATE ROLE y SET temporal; se omite únicamente el bloque ALTER ROLE no permitido por Render.");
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
        if (["005_whatsapp_delivery_reconciliation", "006_whatsapp_conversation_history"].includes(migration.version)) {
          await client.query("REVOKE CREATE ON SCHEMA public FROM almendras_order_executor");
        }
        await client.query(
          "UPDATE public.staging_migration_audit SET status='applied',applied_at=now(),last_error=NULL WHERE version=$1",
          [migration.version]
        );
        applied.push({ version: migration.version, status: "applied" });
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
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
    if (connected) {
      const executorExists = await client.query(
        "SELECT 1 FROM pg_roles WHERE rolname='almendras_order_executor'"
      ).catch(() => ({ rowCount: 0 }));
      if (executorExists.rowCount) {
        await client.query("REVOKE CREATE ON SCHEMA public FROM almendras_order_executor").catch(() => {});
        await client.query("GRANT almendras_order_executor TO CURRENT_USER WITH SET FALSE").catch(() => {});
      }
    }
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
