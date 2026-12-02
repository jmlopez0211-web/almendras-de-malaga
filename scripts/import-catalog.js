import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPool, closePool } from "../db/pool.js";
import { parseCatalogSource, sha256, buildCatalogRows, stableJson } from "../db/catalogContract.js";
import { importCatalogSnapshot } from "../db/catalogRepository.js";
import { assertStagingEnvironment, assertStagingTarget } from "./staging-safety.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const stagingMode = args.includes("--staging");
const dryRun = args.includes("--dry-run") || !apply;
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const expectedDatabase = valueAfter("--expect-database");
const reportPath = valueAfter("--report");

async function main() {
  if (process.env.STAGING_DIAGNOSTICS_ONLY === "true") {
    console.log("STAGING_DIAGNOSTICS_ONLY=true: se omite la importación del catálogo.");
    return;
  }
  const source = await readFile(resolve(root, "data/catalog.js"), "utf8");
  const products = parseCatalogSource(source);
  const rows = buildCatalogRows(products);
  const sourceSha256 = sha256(source);
  const ids = new Set(rows.map((row) => row.product_id));
  if (ids.size !== rows.length) throw new Error("Hay product_id duplicados");
  if (rows.length !== 151) throw new Error("Recuento inesperado: " + rows.length + "; se exigen 151 productos");

  const report = {
    mode: dryRun ? "dry-run" : "apply",
    sourcePath: "data/catalog.js",
    sourceSha256,
    sourceRef: process.env.GITHUB_SHA ?? process.env.CATALOG_SOURCE_REF ?? null,
    expectedProducts: 151,
    parsedProducts: rows.length,
    priceCurrency: "EUR",
    saleMode: "weight",
    variantsCreated: 0,
    imageMetadataPolicy: "Los campos ausentes o vacíos se guardan como NULL; source_snapshot conserva el JSON original.",
    comparison: null
  };

  if (stagingMode) assertStagingEnvironment(process.env);

  if (dryRun) {
    report.comparison = {
      status: "NOT_RUN_DATABASE_NOT_CONNECTED",
      note: "Validación local de estructura y mapeo. No se ha abierto ninguna conexión ni escrito en PostgreSQL."
    };
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (expectedDatabase !== "almendras_test") throw new Error("Para --apply es obligatorio --expect-database almendras_test");
  if (!stagingMode && !process.env.DATABASE_URL) throw new Error("DATABASE_URL no está definida");
  if (stagingMode) assertStagingEnvironment(process.env);
  const connectionString = stagingMode ? process.env.STAGING_DATABASE_URL : process.env.DATABASE_URL;
  const pool = createPool({ connectionString, applicationName: stagingMode ? "almendras-staging-catalog-import" : "almendras-test-catalog-import" });
  const client = await pool.connect();
  try {
    const identity = await client.query("SELECT current_database() AS database_name, current_setting('server_version_num')::int AS server_version_num");
    const dbName = identity.rows[0].database_name;
    if (stagingMode) assertStagingTarget({ env: process.env, connectionString, currentDatabase: dbName });
    else if (dbName !== expectedDatabase) throw new Error("Base rechazada: " + dbName + "; se esperaba " + expectedDatabase);
    if (identity.rows[0].server_version_num < 130000) throw new Error("Se requiere PostgreSQL 13 o superior");

    await client.query("BEGIN");
    const imported = await importCatalogSnapshot(client, {
      sourcePath: "data/catalog.js",
      sourceRef: report.sourceRef,
      sourceSha256,
      rows
    });

    const dbResult = await client.query(
      "SELECT p.product_id, p.name, p.description, p.tag, p.category, " +
      "p.default_sale_mode, p.price_per_kg::text AS price_per_kg, " +
      "p.image, p.image_verified, p.image_credit, p.image_source, p.image_license, " +
      "r.source_position, r.source_snapshot " +
      "FROM products p JOIN product_revisions r " +
      "ON r.product_id = p.product_id AND r.catalog_version_id = p.catalog_version_id " +
      "WHERE p.catalog_version_id = $1 ORDER BY r.source_position, p.product_id",
      [imported.versionId]
    );
    const dbRows = new Map(dbResult.rows.map((row) => [row.product_id, row]));
    const differences = [];
    for (const sourceRow of rows) {
      const actual = dbRows.get(sourceRow.product_id);
      if (!actual) {
        differences.push({ productId: sourceRow.product_id, field: "*", expected: "present", actual: "missing" });
        continue;
      }
      const checks = {
        name: [sourceRow.name, actual.name],
        description: [sourceRow.description, actual.description],
        tag: [sourceRow.tag, actual.tag],
        category: [sourceRow.category, actual.category],
        default_sale_mode: [sourceRow.default_sale_mode, actual.default_sale_mode],
        price_per_kg: [sourceRow.price_per_kg, actual.price_per_kg],
        image: [sourceRow.image, actual.image],
        image_verified: [sourceRow.image_verified, actual.image_verified],
        image_credit: [sourceRow.image_credit, actual.image_credit],
        image_source: [sourceRow.image_source, actual.image_source],
        image_license: [sourceRow.image_license, actual.image_license],
        source_position: [sourceRow.source_position, actual.source_position]
      };
      for (const [field, values] of Object.entries(checks)) {
        if (values[0] !== values[1]) differences.push({ productId: sourceRow.product_id, field, expected: values[0], actual: values[1] });
      }
      const snapshot = typeof actual.source_snapshot === "string" ? JSON.parse(actual.source_snapshot) : actual.source_snapshot;
      if (stableJson(snapshot) !== stableJson(sourceRow.source_snapshot)) {
        differences.push({ productId: sourceRow.product_id, field: "source_snapshot", expected: "exact source JSON", actual: "different JSON" });
      }
    }
    const expectedIds = rows.map((row) => row.product_id);
    const sourceOrderPreserved =
      dbResult.rows.length === rows.length &&
      dbResult.rows.every((row, index) =>
        row.source_position === index && row.product_id === expectedIds[index]
      );
    if (!sourceOrderPreserved) {
      differences.push({
        productId: null,
        field: "source_order",
        expected: "151 productos en las posiciones 0..150 del JSON",
        actual: "orden o posiciones diferentes"
      });
    }
    const globalCount = await client.query("SELECT count(*)::int AS count FROM products");
    report.database = { name: dbName, postgresVersion: identity.rows[0].server_version_num };
    report.catalogVersionId = imported.versionId;
    report.importedProducts = imported.imported;
    report.databaseProductsForVersion = dbRows.size;
    report.totalProductsInTestDatabase = globalCount.rows[0].count;
    report.comparison = {
      status: differences.length === 0 && dbRows.size === 151 && globalCount.rows[0].count === 151 && sourceOrderPreserved ? "PASS" : "FAIL",
      sourceProducts: rows.length,
      comparedProducts: dbRows.size,
      differences: differences.slice(0, 100),
      differenceCount: differences.length,
      exactPrices: differences.every((d) => d.field !== "price_per_kg"),
      imageMetadataPreserved: differences.every((d) => !["image", "image_verified", "image_credit", "image_source", "image_license", "source_snapshot"].includes(d.field)),
      sourceOrderPreserved
    };
    if (report.comparison.status !== "PASS") throw new Error("La comparación del catálogo no ha superado los criterios exactos");
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
    await closePool();
  }

  const output = JSON.stringify(report, null, 2);
  if (reportPath) {
    const target = resolve(reportPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, output + "\n", "utf8");
  }
  console.log(output);
}

main().catch(async (error) => {
  console.error("Importación de catálogo fallida:", error.message);
  try { await closePool(); } catch {}
  process.exitCode = 1;
});
