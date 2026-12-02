import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { parseCatalogSource, stableJson } from "../db/catalogContract.js";
import { loadAssistantCatalog, resolveCatalogSource } from "../services/assistantCatalogProvider.js";

const catalogPath = new URL("../data/catalog.js", import.meta.url);
async function loadJsonCatalog() {
  return parseCatalogSource(await readFile(catalogPath, "utf8"));
}

test("el modo por defecto es json y no consulta ni conecta con PostgreSQL", async () => {
  const previous = process.env.CATALOG_SOURCE;
  try {
    delete process.env.CATALOG_SOURCE;
    assert.equal(resolveCatalogSource(), "json");
    const noDatabaseClient = { query() { throw new Error("El modo JSON no debe ejecutar consultas PostgreSQL"); } };
    const defaultCatalog = await loadAssistantCatalog({ client: noDatabaseClient });
    assert.equal(Object.keys(defaultCatalog).length, 151);
    process.env.CATALOG_SOURCE = "json";
    assert.equal(resolveCatalogSource(), "json");
    const explicitJsonCatalog = await loadAssistantCatalog({ client: noDatabaseClient });
    assert.equal(stableJson(explicitJsonCatalog), stableJson(defaultCatalog));
  } finally {
    if (previous === undefined) delete process.env.CATALOG_SOURCE;
    else process.env.CATALOG_SOURCE = previous;
  }
});

test("PostgreSQL con almendras_app_ro reconstruye los 151 productos y el orden exacto del JSON", async (t) => {
  if (!process.env.APP_DATABASE_URL) {
    t.skip("APP_DATABASE_URL no está configurada; la prueba PostgreSQL se ejecuta en GitHub Actions");
    return;
  }
  const connectionString = process.env.APP_DATABASE_RO_URL || process.env.APP_DATABASE_URL;
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const identity = await client.query(`
      SELECT current_user AS role_name,
        has_table_privilege(current_user,'public.assistant_catalog_snapshot','SELECT') AS can_read_view,
        has_table_privilege(current_user,'public.products','SELECT') AS can_read_products,
        has_table_privilege(current_user,'public.product_revisions','SELECT') AS can_read_revisions
    `);
    assert.equal(identity.rows[0].role_name,"almendras_app_ro");
    assert.equal(identity.rows[0].can_read_view,true);
    assert.equal(identity.rows[0].can_read_products,false);
    assert.equal(identity.rows[0].can_read_revisions,false);

    const postgresCatalog = await loadAssistantCatalog({source:"postgres",client});
    const jsonCatalog = await loadJsonCatalog();
    assert.equal(Object.keys(postgresCatalog).length,151);
    assert.deepEqual(Object.keys(postgresCatalog),Object.keys(jsonCatalog));
    assert.equal(stableJson(postgresCatalog),stableJson(jsonCatalog));

    const status = await client.query(
      "SELECT count(*)::int AS total, count(*) FILTER (WHERE active=FALSE)::int AS inactive FROM public.assistant_catalog_snapshot"
    );
    assert.equal(status.rows[0].total,151,"la lectura no debe excluir fichas por active");
    if (process.env.EXPECT_INACTIVE_FIXTURE==="1") assert.ok(status.rows[0].inactive>0,"debe incluir una ficha marcada inactiva en la base efímera");
    for (const product of Object.values(postgresCatalog)) {
      assert.equal(Object.hasOwn(product,"active"),false,"active no existe en el JSON fuente");
      assert.equal(Object.hasOwn(product,"stock"),false,"stock no existe en el JSON fuente");
    }
  } finally {
    await client.end();
  }
});
