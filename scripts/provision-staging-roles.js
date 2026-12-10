import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { assertStagingEnvironment, assertStagingTarget } from "./staging-safety.js";

const { Client } = pg;
const ROLE = "almendras_order_writer";
const CATALOG_ROLE = "almendras_app_test";
const CATALOG_VIEW_ROLE = "almendras_app_ro";
const API_CATALOG_ROLE = "almendras_api_catalog";
const API_ORDER_ROLE = "almendras_api_orders";

function requiredPassword(env) {
  const value = env.STAGING_ORDER_WRITER_PASSWORD;
  if (typeof value !== "string" || value.length < 32) {
    throw new Error("STAGING_ORDER_WRITER_PASSWORD debe contener al menos 32 caracteres; longitud recibida: " + (value?.length ?? 0));
  }
  return value;
}

export async function provisionStagingRoles({ env = process.env, logger = console } = {}) {
  assertStagingEnvironment(env);
  const password = requiredPassword(env);
  const catalogPassword = env.STAGING_CATALOG_READER_PASSWORD;
  if (typeof catalogPassword !== "string" || catalogPassword.length < 32) {
    throw new Error("STAGING_CATALOG_READER_PASSWORD debe contener al menos 32 caracteres; longitud recibida: " + (catalogPassword?.length ?? 0));
  }
  const connectionString = env.STAGING_DATABASE_URL;
  const client = new Client({ connectionString, application_name: "almendras-staging-role-provisioner" });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const identity = await client.query("SELECT current_database() AS database_name");
    assertStagingTarget({ env, connectionString, currentDatabase: identity.rows[0].database_name });
    const databaseTarget = new URL(connectionString);
    logger.log("STAGING_DATABASE_TARGET " + JSON.stringify({
      host: databaseTarget.hostname,
      port: databaseTarget.port || "5432",
      database: databaseTarget.pathname.startsWith("/") ? databaseTarget.pathname.slice(1) : databaseTarget.pathname
    }));
    const role = await client.query(
      "SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",
      [ROLE]
    );
    if (role.rowCount !== 1) throw new Error("La migración 003 debe haber creado almendras_order_writer antes de provisionar el login");
    const flags = role.rows[0];
    if (!flags.rolcanlogin || flags.rolsuper || flags.rolcreatedb || flags.rolcreaterole || flags.rolreplication || flags.rolbypassrls) {
      throw new Error("El rol escritor no tiene la configuración LOGIN segura esperada");
    }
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
      "SELECT oid,rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",
      [CATALOG_ROLE]
    );
    const quotedReader = await client.query("SELECT format('%L',$1::text) AS literal", [catalogPassword]);
    if (!reader.rowCount) {
      await client.query(
        "CREATE ROLE almendras_app_test LOGIN PASSWORD " + quotedReader.rows[0].literal +
        " NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
      );
    } else {
      const flags = reader.rows[0];
      if (!flags.rolcanlogin || flags.rolsuper || flags.rolcreatedb || flags.rolcreaterole || flags.rolreplication || flags.rolbypassrls) {
        throw new Error("El rol lector de catálogo existe con atributos no esperados; no se modificará");
      }
      const memberships = await client.query("SELECT 1 FROM pg_auth_members WHERE member=$1 LIMIT 1", [flags.oid]);
      if (memberships.rowCount) throw new Error("El rol lector de catálogo no puede heredar permisos de otros roles");
    }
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
      "SELECT oid,rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",
      [CATALOG_VIEW_ROLE]
    );
    const quotedViewReader = await client.query("SELECT format('%L',$1::text) AS literal", [catalogPassword]);
    if (!viewRole.rowCount) {
      await client.query(
        "CREATE ROLE almendras_app_ro LOGIN PASSWORD " + quotedViewReader.rows[0].literal +
        " NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
      );
    } else {
      const flags = viewRole.rows[0];
      if (!flags.rolcanlogin || flags.rolsuper || flags.rolcreatedb || flags.rolcreaterole || flags.rolreplication || flags.rolbypassrls) {
        throw new Error("El rol lector de la vista existe con atributos no esperados; no se modificará");
      }
      const memberships = await client.query("SELECT 1 FROM pg_auth_members WHERE member=$1 LIMIT 1", [flags.oid]);
      if (memberships.rowCount) throw new Error("El rol lector de la vista no puede heredar permisos de otros roles");
    }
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

    const apiCatalogPassword = env.STAGING_API_CATALOG_PASSWORD;
    const apiOrderPassword = env.STAGING_API_ORDER_PASSWORD;
    for (const [name, value, baseRole] of [
      [API_CATALOG_ROLE, apiCatalogPassword, CATALOG_ROLE],
      [API_ORDER_ROLE, apiOrderPassword, ROLE]
    ]) {
      if (typeof value !== "string" || value.length < 32) {
        throw new Error(name + " requiere una contraseña de al menos 32 caracteres; longitud recibida: " + (value?.length ?? 0));
      }
      const existing = await client.query(
        "SELECT oid,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",
        [name]
      );
      if (!existing.rowCount) {
        const quoted = await client.query("SELECT format('%L',$1::text) AS literal", [value]);
        await client.query(
          "CREATE ROLE " + name + " LOGIN PASSWORD " + quoted.rows[0].literal +
          " INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"
        );
      } else {
        const flags = existing.rows[0];
        if (!flags.rolcanlogin || !flags.rolinherit || flags.rolsuper || flags.rolcreatedb ||
            flags.rolcreaterole || flags.rolreplication || flags.rolbypassrls) {
          throw new Error(name + " existe con atributos no esperados; no se modificará");
        }
      }
      await client.query(
        "GRANT " + baseRole + " TO " + name + " WITH INHERIT TRUE, SET FALSE"
      );
    }

    const apiCatalogCheck = await client.query(
      "SELECT has_table_privilege($1,'public.products','SELECT') AS can_read_products," +
      "has_table_privilege($1,'public.assistant_catalog_snapshot','SELECT') AS can_read_snapshot," +
      "has_table_privilege($1,'public.products','INSERT') AS can_write_products",
      [API_CATALOG_ROLE]
    );
    if (!apiCatalogCheck.rows[0]?.can_read_products || !apiCatalogCheck.rows[0]?.can_read_snapshot ||
        apiCatalogCheck.rows[0].can_write_products) {
      throw new Error("La conexión de catálogo API no tiene permisos de solo lectura esperados");
    }
    const databaseUrl = new URL(connectionString);
    async function verifyApiLogin(roleName, password, verifySql, verifyValues = []) {
      const roleUrl = new URL(databaseUrl);
      roleUrl.username = roleName;
      roleUrl.password = password;
      const login = new Client({ connectionString: roleUrl.toString(), application_name: "almendras-staging-role-verification" });
      try {
        await login.connect();
        const identity = await login.query("SELECT current_user AS role_name,current_database() AS database_name");
        if (identity.rows[0]?.role_name !== roleName || identity.rows[0]?.database_name !== "almendras_test") {
          throw new Error("La conexión real de " + roleName + " no autentica con el rol/base esperados");
        }
        const privileges = await login.query(verifySql, verifyValues);
        return { role: roleName, connected: true, privileges: privileges.rows[0] };
      } finally {
        await login.end().catch(() => {});
      }
    }
    const catalogLogin = await verifyApiLogin(API_CATALOG_ROLE, apiCatalogPassword,
      "SELECT has_table_privilege(current_user,'public.products','SELECT') AS can_read_products," +
      "has_table_privilege(current_user,'public.assistant_catalog_snapshot','SELECT') AS can_read_snapshot," +
      "has_table_privilege(current_user,'public.products','INSERT') AS can_write_products");
    if (!catalogLogin.privileges.can_read_products || !catalogLogin.privileges.can_read_snapshot || catalogLogin.privileges.can_write_products) {
      throw new Error("La conexión real almendras_api_catalog no tiene privilegios mínimos esperados");
    }
    const apiOrderCheck = await client.query(
      "SELECT count(*)::int AS function_count," +
      "count(*) FILTER (WHERE has_function_privilege($1,p.oid,'EXECUTE'))::int AS executable_count " +
      "FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace " +
      "WHERE n.nspname='public' AND p.proname IN (" +
      "'create_order_atomic','find_order_by_id','find_order_by_request_key','list_orders_for_customer'," +
      "'create_web_auth_challenge','verify_web_auth_challenge','resolve_web_session'," +
      "'enqueue_order_notification','enqueue_whatsapp_reply','claim_notification_outbox'," +
      "'complete_notification_outbox','fail_notification_outbox'," +
      "'reconcile_whatsapp_delivery_statuses','record_whatsapp_delivery_status','get_whatsapp_conversation_history')",
      [API_ORDER_ROLE]
    );
    if (!apiOrderCheck.rows[0]?.function_count ||
        apiOrderCheck.rows[0].executable_count !== apiOrderCheck.rows[0].function_count) {
      throw new Error("La conexión de pedidos API no hereda todos los permisos EXECUTE necesarios");
    }
    const orderLogin = await verifyApiLogin(API_ORDER_ROLE, apiOrderPassword,
      "SELECT has_function_privilege(current_user,'public.get_whatsapp_conversation_history(uuid,uuid,uuid,integer)','EXECUTE') AS can_read_whatsapp_history," +
      "has_table_privilege(current_user,'public.orders','SELECT') AS can_read_orders_directly");
    if (!orderLogin.privileges.can_read_whatsapp_history || orderLogin.privileges.can_read_orders_directly) {
      throw new Error("La conexión real almendras_api_orders no tiene privilegios mínimos esperados");
    }

    logger.log("Roles API verificados mediante conexiones reales: almendras_api_catalog (solo lectura) y almendras_api_orders (funciones autorizadas). Contraseñas no mostradas.");
    return {
      database: "almendras_test",
      writer: { role: ROLE, loginEnabled: true, elevatedPrivileges: false },
      catalogReader: { role: CATALOG_ROLE, loginEnabled: true, productWritePrivileges: false },
      catalogViewReader: { role: CATALOG_VIEW_ROLE, loginEnabled: true, baseTableReadPrivileges: false },
      apiCatalog: { role: API_CATALOG_ROLE, loginEnabled: true, productWritePrivileges: false },
      apiOrders: { role: API_ORDER_ROLE, loginEnabled: true, inheritsWriterFunctions: true }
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
