import pg from "pg";
import { assertStagingEnvironment, assertStagingTarget } from "./staging-safety.js";

const { Client } = pg;

export async function runStagingDiagnostics({ env = process.env, logger = console } = {}) {
  assertStagingEnvironment(env);
  const connectionString = env.STAGING_DATABASE_URL;
  const client = new Client({
    connectionString,
    application_name: "almendras-staging-readonly-diagnostics",
    connectionTimeoutMillis: 10000
  });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const identity = await client.query(`
      SELECT current_database() AS database_name,
             current_user AS connected_user,
             current_setting('server_version') AS server_version,
             r.rolsuper AS current_user_is_superuser,
             r.rolcreaterole AS current_user_can_create_roles,
             r.rolcreatedb AS current_user_can_create_databases
      FROM pg_roles r WHERE r.rolname = current_user
    `);
    assertStagingTarget({ env, connectionString, currentDatabase: identity.rows[0].database_name });

    const auditExists = await client.query("SELECT to_regclass('public.staging_migration_audit') IS NOT NULL AS exists");
    let audit = [];
    if (auditExists.rows[0].exists) {
      const result = await client.query(`
        SELECT version, status, checksum_sha256, started_at, applied_at, last_error
        FROM public.staging_migration_audit
        ORDER BY version
      `);
      audit = result.rows;
    }

    const schemaExists = await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists");
    let migrationRecords = [];
    if (schemaExists.rows[0].exists) {
      const result = await client.query(
        "SELECT version, description FROM public.schema_migrations ORDER BY version"
      );
      migrationRecords = result.rows;
    }

    const roles = await client.query(`
      SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
             rolinherit, rolreplication, rolbypassrls
      FROM pg_roles
      WHERE rolname IN (
        'almendras_order_executor','almendras_order_writer',
        'almendras_app_test','almendras_app_ro'
      )
      ORDER BY rolname
    `);

    const membership = await client.query(`
      SELECT target.rolname,
             pg_has_role(current_user, target.oid, 'MEMBER') AS is_member,
             COALESCE(m.admin_option, false) AS admin_option,
             COALESCE(m.set_option, true) AS set_option,
             COALESCE(m.inherit_option, false) AS inherit_option
      FROM pg_roles target
      LEFT JOIN pg_auth_members m
        ON m.roleid=target.oid
       AND m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user)
      WHERE target.rolname IN ('almendras_order_executor','almendras_order_writer')
      ORDER BY target.rolname
    `);

    let alterRoleProbe = { status: "NOT_RUN", detail: null };
    if (roles.rows.some(role => role.rolname === "almendras_order_executor")) {
      try {
        await client.query("BEGIN");
        await client.query("ALTER ROLE almendras_order_executor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS");
        await client.query("ROLLBACK");
        alterRoleProbe = { status: "PASS_ROLLED_BACK", detail: "ALTER ROLE permitido para el ejecutor" };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        alterRoleProbe = { status: "DENIED", detail: String(error.message || "error").slice(0, 300) };
      }
    }

    let setRoleProbe = { status: "NOT_RUN", detail: null };
    let ownerTransferProbe = { status: "NOT_RUN", detail: null };
    if (roles.rows.some(role => role.rolname === "almendras_order_executor")) {
      try {
        await client.query("BEGIN");
        await client.query("GRANT almendras_order_executor TO CURRENT_USER WITH SET TRUE");
        await client.query("ROLLBACK");
        setRoleProbe = { status: "PASS_ROLLED_BACK", detail: "Se puede habilitar SET temporalmente" };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        setRoleProbe = { status: "DENIED", detail: String(error.message || "error").slice(0, 300) };
      }

      try {
        await client.query("BEGIN");
        await client.query("CREATE FUNCTION public._almendras_staging_owner_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'");
        await client.query("GRANT CREATE ON SCHEMA public TO almendras_order_executor");
        await client.query("ALTER FUNCTION public._almendras_staging_owner_probe() OWNER TO almendras_order_executor");
        await client.query("ROLLBACK");
        ownerTransferProbe = { status: "PASS_ROLLED_BACK", detail: "La transferencia de propiedad es posible" };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        ownerTransferProbe = { status: "DENIED", detail: String(error.message || "error").slice(0, 300) };
      }
    }

    let ownerTransferWithSetProbe = { status: "NOT_RUN", detail: null };
    if (roles.rows.some(role => role.rolname === "almendras_order_executor")) {
      try {
        await client.query("BEGIN");
        await client.query("GRANT almendras_order_executor TO CURRENT_USER WITH SET TRUE");
        await client.query("CREATE FUNCTION public._almendras_staging_owner_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'");
        await client.query("GRANT CREATE ON SCHEMA public TO almendras_order_executor");
        await client.query("ALTER FUNCTION public._almendras_staging_owner_probe() OWNER TO almendras_order_executor");
        await client.query("GRANT almendras_order_executor TO CURRENT_USER WITH SET FALSE");
        const reset = await client.query(
          "SELECT bool_and(NOT m.set_option) AS set_disabled FROM pg_auth_members m " +
          "JOIN pg_roles target ON target.oid=m.roleid " +
          "JOIN pg_roles member ON member.oid=m.member " +
          "WHERE target.rolname='almendras_order_executor' AND member.rolname=current_user"
        );
        await client.query("ROLLBACK");
        ownerTransferWithSetProbe = reset.rows[0]?.set_disabled
          ? { status: "PASS_ROLLED_BACK", detail: "Transferencia válida; SET puede volver a deshabilitarse" }
          : { status: "PARTIAL", detail: "La transferencia funciona, pero no se verificó el reset SET FALSE" };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        ownerTransferWithSetProbe = { status: "DENIED", detail: String(error.message || "error").slice(0, 300) };
      }
    }

    const schemaPrivileges = await client.query(`
      SELECT
        pg_get_userbyid(n.nspowner) AS public_schema_owner,
        has_schema_privilege(current_user,'public','USAGE') AS current_user_usage,
        has_schema_privilege(current_user,'public','CREATE') AS current_user_create,
        has_schema_privilege('almendras_order_executor','public','USAGE') AS executor_usage,
        has_schema_privilege('almendras_order_executor','public','CREATE') AS executor_create,
        has_schema_privilege('almendras_order_writer','public','USAGE') AS writer_usage,
        has_schema_privilege('almendras_order_writer','public','CREATE') AS writer_create
      FROM pg_namespace n WHERE n.nspname='public'
    `);

    const objects = await client.query(`
      SELECT
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema='public' AND table_name='orders'
            AND column_name='request_payload_sha256'
        ) AS request_hash_column_exists,
        EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid='public.orders'::regclass
            AND conname='orders_request_payload_sha256_format'
        ) AS request_hash_constraint_exists,
        (SELECT count(*)::int FROM pg_proc p
          JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='public'
            AND p.proname IN ('create_order_atomic','find_order_by_id',
              'find_order_by_request_key','list_orders_for_customer')
        ) AS idempotency_function_count
    `);

    const result = {
      diagnostic: "read-only",
      database: identity.rows[0],
      audit_table_exists: auditExists.rows[0].exists,
      migration_003_audit: audit,
      schema_migrations_exists: schemaExists.rows[0].exists,
      migration_003_schema_records: migrationRecords,
      staging_roles: roles.rows,
      current_user_role_memberships: membership.rows,
      public_schema_privileges: schemaPrivileges.rows[0],
      alter_role_probe: alterRoleProbe,
      set_role_probe: setRoleProbe,
      owner_transfer_probe: ownerTransferProbe,
      owner_transfer_with_set_probe: ownerTransferWithSetProbe,
      migration_003_objects: objects.rows[0]
    };
    logger.log("STAGING_READONLY_DIAGNOSTICS " + JSON.stringify(result));
    return result;
  } finally {
    if (connected) await client.end();
  }
}

const isMain = process.argv[1] && new URL(import.meta.url).pathname === process.argv[1];
if (isMain) {
  runStagingDiagnostics().catch(error => {
    console.error("Diagnóstico staging abortado:", error.message);
    process.exitCode = 1;
  });
}
