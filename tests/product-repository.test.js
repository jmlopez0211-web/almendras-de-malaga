import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { findById, listActive } from "../db/productRepository.js";

const { Client } = pg;
let client;

before(async () => {
  if (!process.env.APP_DATABASE_URL) {
    throw new Error("APP_DATABASE_URL es obligatoria; usa el rol de aplicación de pruebas");
  }
  client = new Client({ connectionString: process.env.APP_DATABASE_URL });
  await client.connect();
});

after(async () => {
  if (client) await client.end();
});

test("el rol de aplicación solo tiene lectura de products", async () => {
  const result = await client.query(`
    SELECT current_user AS role_name,
           rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls,
           has_table_privilege(current_user, 'public.products', 'SELECT') AS can_select,
           has_table_privilege(current_user, 'public.products', 'INSERT') AS can_insert,
           has_table_privilege(current_user, 'public.products', 'UPDATE') AS can_update,
           has_table_privilege(current_user, 'public.products', 'DELETE') AS can_delete,
           has_table_privilege(current_user, 'public.products', 'TRUNCATE') AS can_truncate
      FROM pg_roles WHERE rolname = current_user
  `);
  assert.equal(result.rowCount, 1);
  const role = result.rows[0];
  assert.equal(role.role_name, "almendras_app_test");
  for (const flag of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls"]) {
    assert.equal(role[flag], false, `${flag} debe estar desactivado`);
  }
  assert.equal(role.can_select, true);
  for (const privilege of ["can_insert", "can_update", "can_delete", "can_truncate"]) {
    assert.equal(role[privilege], false, `${privilege} debe estar denegado`);
  }
});

test("findById devuelve un producto existente y null para un ID inexistente", async () => {
  const [sample] = await listActive(client, { limit: 1 });
  assert.ok(sample, "la importación de prueba debe contener al menos un producto activo");
  const found = await findById(client, sample.product_id);
  assert.equal(found.product_id, sample.product_id);
  assert.equal(found.name, sample.name);
  assert.equal(await findById(client, "__producto_que_no_existe__"), null);
});

test("listActive devuelve solo productos activos y respeta el orden SQL", async () => {
  const rows = await listActive(client);
  assert.ok(rows.length > 0);
  assert.ok(rows.every((row) => row.active === true));
  const expected = await client.query(
    "SELECT product_id FROM public.products WHERE active = TRUE ORDER BY product_id LIMIT 200"
  );
  assert.deepEqual(rows.map((row) => row.product_id), expected.rows.map((row) => row.product_id));
});

test("listActive filtra categorías y devuelve lista vacía si no hay coincidencias", async () => {
  const [sample] = await listActive(client, { limit: 1 });
  assert.ok(sample);
  const filtered = await listActive(client, { category: sample.category });
  assert.ok(filtered.length > 0);
  assert.ok(filtered.every((row) => row.category === sample.category && row.active === true));
  assert.deepEqual(await listActive(client, { category: "__categoria_inexistente__" }), []);
});

test("listActive aplica limit y offset y trata el filtro como dato parametrizado", async () => {
  const first = await listActive(client, { limit: 2, offset: 0 });
  const second = await listActive(client, { limit: 2, offset: 1 });
  assert.ok(first.length <= 2);
  assert.ok(second.length <= 2);
  if (first.length === 2 && second.length > 0) {
    assert.equal(second[0].product_id, first[1].product_id);
  }
  assert.deepEqual(await listActive(client, { category: "' OR 1=1 --" }), []);
});

test("PostgreSQL rechaza límites y desplazamientos negativos", async () => {
  await assert.rejects(() => listActive(client, { limit: -1 }), /LIMIT|limit|negative/i);
  await assert.rejects(() => listActive(client, { offset: -1 }), /OFFSET|offset|negative/i);
});
