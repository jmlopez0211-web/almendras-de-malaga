import { URL } from "node:url";

const REQUIRED_DATABASE = "almendras_test";

function fail(message) {
  const error = new Error(message);
  error.code = "STAGING_GUARD";
  throw error;
}

export function parseStagingDatabaseUrl(value) {
  if (typeof value !== "string" || !value.trim()) fail("STAGING_DATABASE_URL es obligatoria");
  let parsed;
  try { parsed = new URL(value); }
  catch { fail("STAGING_DATABASE_URL no es una URL PostgreSQL válida"); }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) fail("STAGING_DATABASE_URL debe usar PostgreSQL");
  if (!parsed.hostname || parsed.hostname.includes("*")) fail("STAGING_DATABASE_URL debe declarar un host concreto");
  return parsed;
}

export function assertStagingEnvironment(env = process.env) {
  if (env.APP_ENV !== "staging") fail("Operación bloqueada: APP_ENV debe ser exactamente staging");
  const parsed = parseStagingDatabaseUrl(env.STAGING_DATABASE_URL);
  const allowlist = String(env.STAGING_DATABASE_HOST_ALLOWLIST || "")
    .split(",").map(host => host.trim().toLowerCase()).filter(Boolean);
  if (!allowlist.length) fail("STAGING_DATABASE_HOST_ALLOWLIST es obligatoria");
  if (allowlist.some(host => host.includes("*"))) fail("La lista de hosts staging no admite comodines");
  if (!allowlist.includes(parsed.hostname.toLowerCase())) {
    fail("Host PostgreSQL no autorizado para staging");
  }
  return { host: parsed.hostname.toLowerCase(), database: REQUIRED_DATABASE };
}

export function assertStagingTarget({
  env = process.env,
  connectionString = env.STAGING_DATABASE_URL,
  currentDatabase
} = {}) {
  const configured = assertStagingEnvironment(env);
  const parsed = parseStagingDatabaseUrl(connectionString);
  if (connectionString !== env.STAGING_DATABASE_URL) {
    fail("La conexión usada no coincide exactamente con STAGING_DATABASE_URL");
  }
  if (parsed.hostname.toLowerCase() !== configured.host) fail("El host conectado no coincide con el host autorizado");
  if (currentDatabase !== REQUIRED_DATABASE) {
    fail("Base de datos rechazada: current_database() debe ser exactamente almendras_test");
  }
  return { host: configured.host, database: REQUIRED_DATABASE };
}
