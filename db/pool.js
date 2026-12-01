import pg from "pg";

const { Pool } = pg;
let pool;

export function createPool(options = {}) {
  if (pool) return pool;
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL es obligatoria para acceder a PostgreSQL");
  pool = new Pool({
    connectionString,
    max: Number(options.max ?? process.env.PGPOOL_MAX ?? 5),
    idleTimeoutMillis: Number(options.idleTimeoutMillis ?? 10000),
    connectionTimeoutMillis: Number(options.connectionTimeoutMillis ?? 5000),
    application_name: options.applicationName ?? "almendras-entrega-1.2",
    ...options.poolOptions
  });
  pool.on("error", (error) => {
    // No imprimir connection strings ni datos de conexión.
    console.error("Error inesperado en el pool PostgreSQL:", error.message);
  });
  return pool;
}

export function getPool() {
  if (!pool) return createPool();
  return pool;
}

export async function closePool() {
  if (!pool) return;
  const current = pool;
  pool = undefined;
  await current.end();
}
