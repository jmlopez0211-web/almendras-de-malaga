import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseCatalogSource } from "../db/catalogContract.js";
import { listAssistantCatalog } from "../db/productRepository.js";

const DEFAULT_JSON_PATH = fileURLToPath(new URL("../data/catalog.js", import.meta.url));
export const DEFAULT_CATALOG_SOURCE = "json";

export class CatalogUnavailableError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "CatalogUnavailableError";
    this.code = "CATALOG_UNAVAILABLE";
  }
}

export function resolveCatalogSource(value = process.env.CATALOG_SOURCE) {
  const source = String(value ?? DEFAULT_CATALOG_SOURCE).trim().toLowerCase();
  if (source !== "json" && source !== "postgres") throw new Error("CATALOG_SOURCE debe ser json o postgres");
  return source;
}

/** Carga catálogo sin inicializar conexiones; PostgreSQL requiere selección y cliente explícitos. */
export async function loadAssistantCatalog({ source = resolveCatalogSource(), catalogPath = DEFAULT_JSON_PATH, client } = {}) {
  const selectedSource = resolveCatalogSource(source);
  if (selectedSource === "json") {
    return parseCatalogSource(await readFile(catalogPath, "utf8"));
  }
  if (!client || typeof client.query !== "function") {
    throw new Error("El modo postgres requiere un cliente PostgreSQL explícito");
  }
  let rows;
  try {
    rows = await listAssistantCatalog(client);
  } catch (error) {
    throw new CatalogUnavailableError("No se pudo consultar la vista PostgreSQL del catálogo", { cause: error });
  }
  if (rows.length === 0) throw new CatalogUnavailableError("La vista PostgreSQL del catálogo está vacía");

  const products = {};
  const seenIds = new Set();
  rows.forEach((row, index) => {
    if (!row.product_id || seenIds.has(row.product_id)) throw new CatalogUnavailableError("product_id ausente o duplicado en la lectura PostgreSQL");
    if (!Number.isInteger(row.source_position) || row.source_position !== index) {
      throw new CatalogUnavailableError("Orden incompleto o no contiguo en la lectura PostgreSQL");
    }
    let snapshot;
    try { snapshot = typeof row.source_snapshot === "string" ? JSON.parse(row.source_snapshot) : row.source_snapshot; }
    catch (error) { throw new CatalogUnavailableError("Snapshot JSON inválido: " + row.product_id, { cause: error }); }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) throw new CatalogUnavailableError("Snapshot de producto inválido: " + row.product_id);
    seenIds.add(row.product_id);
    products[row.product_id] = snapshot;
  });
  return products;
}
