import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { assertStagingEnvironment, assertStagingTarget } from "./staging-safety.js";

const { Client } = pg;
const ROLE = "almendras_order_writer";
const CATALOG_ROLE = "almendras_app_test";
const CATALOG_VIEW_ROLE = "almendras_app_ro";

function requiredPassword(env) {
  const value = env.STAGING_ORDER_WRITER_PASSWORD;
  if (typeof value !== "string" || value.length < 40) {
    throw new Error("STAGING_ORDER_WRITER_PASSWORD debe contener al menos 40 caracteres");
  }
  return value;
}

export async function provisionStagingRoles({ env = process.env, logger = console } = {}) {
  assertStagingEnvironment(env);
  const password = requiredPassword(env);
  const catalogPassword = env.STAGING_CATALOG_READER_PASSWORD;
  if (typeof catalogPassword !== "string" || catalogPassword.length < 40) {
    throw new Error("STAGING_CATALOG_READER_PASSWORD debe contener al menos 40 caracteres");
  }
  const connectionString = env.STAGING_DATABASE_URL;
  const client = new Client({ connectionString, application_name: "almendras-staging-role-provisioner" });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const identity = await client.query("SELECT current_database() AS database_name");
    assertStagingTarget({ env, connectionString, currentDatabase: identity.rows[0].database_name });
    const role = await client.query(
      "SELECT rolname,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",
      [ROLE]
    );
    if (role.rowCount !== 1) throw new Error("La migración 003 debe haber creado almendras_order_writer antes de provisionar el login");
    const flags = role.rows[0];
    if (flags.rolsuper || flags.rolcreatedb || flags.rolcreaterole || flags.rolreplication || flags.rolbypassrls) {
      throw new Error("El rol escritor tiene privilegios elevados; no se modificará");
    }
    await client.query("GRANT almendras_order_writer TO CURRENT_USER WITH ADMIN OPTION");
    const quoted = await client.query("SELECT format('%L',$1::text) AS literal", [password]);
    await client.query(
      "ALTER ROLE almendras_order_writer WITH LOGIN PASSWORD " + quoted.rows[0].literal +
      " NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
    );
    const verify = await client.query(
      "SELECT rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",
      [ROLE]
    );
    const actual = verify.rows[0];
    if (!actual?.rolcanlogin || actual.rolsuper || actual.rolcreatedb || actual.rolcreaterole ||
        actual.rolinherit || actual.rolreplication || actual.rolbypassrls) {
      throw new Error("La verificación del rol escritor de staging ha fallado");
    }

    const reader = await client.query(
      "SELECT oid,rolname,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",
      [CATALOG_ROLE]
    );
    if (!reader.rowCount) {
      await client.query("CREATE ROLE almendras_app_test NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS");
    } else {
      const flags = reader.rows[0];
      if (flags.rolsuper || flags.rolcreatedb || flags.rolcreaterole || flags.rolreplication || flags.rolbypassrls) {
        throw new Error("El rol lector de catálogo tiene privilegios elevados; no se modificará");
      }
      const memberships = await client.query("SELECT 1 FROM pg_auth_members WHERE member=$1 LIMIT 1", [flags.oid]);
      if (memberships.rowCount) throw new Error("El rol lector de catálogo no puede heredar permisos de otros roles");
    }
    const quotedReader = await client.query("SELECT format('%L',$1::text) AS literal", [catalogPassword]);
    await client.query(
      "ALTER ROLE almendras_app_test WITH LOGIN PASSWORD " + quotedReader.rows[0].literal +
      " NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
    );
    await client.query("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM almendras_app_test");
    await client.query("REVOKE ALL ON SCHEMA public FROM almendras_app_test");
    await client.query("GRANT USAGE ON SCHEMA public TO almendras_app_test");
    await client.query("GRANT CONNECT ON DATABASE almendras_test TO almendras_app_test");
    await client.query("GRANT SELECT ON public.products,public.assistant_catalog_snapshot TO almendras_app_test");
    const verifyReader = await client.query(
      "SELECT r.rolcanlogin,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolinherit,r.rolreplication,r.rolbypassrls," +
      "has_table_privilege(r.oid,'public.products','SELECT') AS can_select_products," +
      "has_table_privilege(r.oid,'public.products','INSERT') AS can_insert_products," +
      "has_table_privilege(r.oid,'public.products','UPDATE') AS can_update_products," +
      "has_table_privilege(r.oid,'public.products','DELETE') AS can_delete_products," +
      "has_table_privilege(r.oid,'public.products','TRUNCATE') AS can_truncate_products," +
      "has_table_privilege(r.oid,'public.assistant_catalog_snapshot','SELECT') AS can_read_snapshot " +
      "FROM pg_roles r WHERE r.rolname=$1",
      [CATALOG_ROLE]
    );
    const readFlags = verifyReader.rows[0];
    if (!readFlags?.rolcanlogin || readFlags.rolsuper || readFlags.rolcreatedb || readFlags.rolcreaterole ||
        readFlags.rolinherit || readFlags.rolreplication || readFlags.rolbypassrls ||
        !readFlags.can_select_products || !readFlags.can_read_snapshot ||
        readFlags.can_insert_products || readFlags.can_update_products || readFlags.can_delete_products || readFlags.can_truncate_products) {
      throw new Error("La verificación del rol lector de catálogo ha fallado");
    }

    const viewRole = await client.query(
      "SELECT oid,rolname,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",
      [CATALOG_VIEW_ROLE]
    );
    if (!viewRole.rowCount) {
      await client.query("CREATE ROLE almendras_app_ro NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS");
    } else {
      const flags = viewRole.rows[0];
      if (flags.rolsuper || flags.rolcreatedb || flags.rolcreaterole || flags.rolreplication || flags.rolbypassrls) {
        throw new Error("El rol lector de la vista PostgreSQL tiene privilegios elevados; no se modificará");
      }
      const memberships = await client.query("SELECT 1 FROM pg_auth_members WHERE member=$1 LIMIT 1", [flags.oid]);
      if (memberships.rowCount) throw new Error("El rol lector de la vista no puede heredar permisos de otros roles");
    }
    const quotedViewReader = await client.query("SELECT format('%L',$1::text) AS literal", [catalogPassword]);
    await client.query(
      "ALTER ROLE almendras_app_ro WITH LOGIN PASSWORD " + quotedViewReader.rows[0].literal +
      " NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
    );
    await client.query("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM almendras_app_ro");
    await client.query("REVOKE ALL ON SCHEMA public FROM almendras_app_ro");
    await client.query("GRANT USAGE ON SCHEMA public TO almendras_app_ro");
    await client.query("GRANT CONNECT ON DATABASE almendras_test TO almendras_app_ro");
    await client.query("GRANT SELECT ON public.assistant_catalog_snapshot TO almendras_app_ro");
    const verifyViewReader = await client.query(
      "SELECT r.rolcanlogin,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolinherit,r.rolreplication,r.rolbypassrls," +
      "has_table_privilege(r.oid,'public.assistant_catalog_snapshot','SELECT') AS can_read_snapshot," +
      "has_table_privilege(r.oid,'public.products','SELECT') AS can_read_products," +
      "has_table_privilege(r.oid,'public.product_revisions','SELECT') AS can_read_revisions " +
      "FROM pg_roles r WHERE r.rolname=$1",
      [CATALOG_VIEW_ROLE]
    );
    const viewFlags = verifyViewReader.rows[0];
    if (!viewFlags?.rolcanlogin || viewFlags.rolsuper || viewFlags.rolcreatedb || viewFlags.rolcreaterole ||
        viewFlags.rolinherit || viewFlags.rolreplication || viewFlags.rolbypassrls ||
        !viewFlags.can_read_snapshot || viewFlags.can_read_products || viewFlags.can_read_revisions) {
      throw new Error("La verificación del rol lector exclusivo de la vista ha fallado");
    }

    await client.query("REVOKE almendras_order_executor, almendras_order_writer FROM CURRENT_USER");
    logger.log("Roles de pedidos, catálogo y vista PostgreSQL provisionados en staging con permisos mínimos. Membresías administrativas temporales retiradas; contraseñas no mostradas.");
    return {
      database: "almendras_test",
      writer: { role: ROLE, loginEnabled: true, elevatedPrivileges: false },
      catalogReader: { role: CATALOG_ROLE, loginEnabled: true, productWritePrivileges: false },
      catalogViewReader: { role: CATALOG_VIEW_ROLE, loginEnabled: true, baseTableReadPrivileges: false }
    };
  } finally {
    if (connected) await client.end();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.env.STAGING_DIAGNOSTICS_ONLY === "true") {
    console.log("STAGING_DIAGNOSTICS_ONLY=true: se omite el provisionamiento de roles.");
  } else provisionStagingRoles().catch(error => {
    console.error("Provisionamiento staging abortado:", error.message);
    process.exitCode = 1;
  });
}
