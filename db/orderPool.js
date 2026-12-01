import pg from "pg";

const { Pool } = pg;
let orderPool;

export function createOrderPool(options = {}) {
  if (orderPool) return orderPool;
  const connectionString = options.connectionString ??
    process.env.ORDER_DATABASE_URL ??
    process.env.ORDER_WRITER_DATABASE_URL;
  if (!connectionString) {
    throw new Error("ORDER_DATABASE_URL es obligatoria para el servicio de pedidos; DATABASE_URL permanece reservado al acceso de catálogo");
  }
  orderPool = new Pool({
    connectionString,
    max: Number(options.max ?? process.env.ORDER_PGPOOL_MAX ?? 5),
    idleTimeoutMillis: Number(options.idleTimeoutMillis ?? 10000),
    connectionTimeoutMillis: Number(options.connectionTimeoutMillis ?? 5000),
    application_name: options.applicationName ?? "almendras-phase-b-orders",
    ...options.poolOptions
  });
  orderPool.on("error", (error) => {
    console.error("Error inesperado en el pool de pedidos PostgreSQL:", error.message);
  });
  return orderPool;
}

export function getOrderPool() {
  if (!orderPool) return createOrderPool();
  return orderPool;
}

export async function closeOrderPool() {
  if (!orderPool) return;
  const current = orderPool;
  orderPool = undefined;
  await current.end();
}
