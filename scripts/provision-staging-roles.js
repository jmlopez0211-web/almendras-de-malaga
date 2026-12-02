import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { assertStagingEnvironment, assertStagingTarget } from "./staging-safety.js";

const { Client } = pg;
const ROLE = "almendras_order_writer";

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
    const quoted = await client.query("SELECT format('%L',$1) AS literal", [password]);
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
    logger.log("Rol almendras_order_writer provisionado en staging con permisos mínimos. Contraseña no mostrada.");
    return { role: ROLE, database: "almendras_test", loginEnabled: true, elevatedPrivileges: false };
  } finally {
    if (connected) await client.end();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  provisionStagingRoles().catch(error => {
    console.error("Provisionamiento staging abortado:", error.message);
    process.exitCode = 1;
  });
}
