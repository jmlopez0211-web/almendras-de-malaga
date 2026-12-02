import test from "node:test";
import assert from "node:assert/strict";
import { assertStagingEnvironment, assertStagingTarget, parseStagingDatabaseUrl } from "../scripts/staging-safety.js";

const good = {
  APP_ENV: "staging",
  STAGING_DATABASE_URL: "postgresql://staging_user:secret@staging-db.internal:5432/almendras_test",
  STAGING_DATABASE_HOST_ALLOWLIST: "staging-db.internal"
};

test("acepta solo staging con URL y host interno explícitos", () => {
  assert.deepEqual(assertStagingEnvironment(good), { host: "staging-db.internal", database: "almendras_test" });
  assert.deepEqual(assertStagingTarget({ env: good, currentDatabase: "almendras_test" }), {
    host: "staging-db.internal", database: "almendras_test"
  });
});

test("rechaza APP_ENV ausente o distinto de staging", () => {
  for (const value of [undefined, "", "production", "test", "STAGING"]) {
    assert.throws(() => assertStagingEnvironment({ ...good, APP_ENV: value }), /APP_ENV/);
  }
});

test("exige STAGING_DATABASE_URL y lista de hosts no vacía", () => {
  assert.throws(() => assertStagingEnvironment({ ...good, STAGING_DATABASE_URL: "" }), /STAGING_DATABASE_URL/);
  assert.throws(() => assertStagingEnvironment({ ...good, STAGING_DATABASE_HOST_ALLOWLIST: "" }), /HOST_ALLOWLIST/);
});

test("rechaza comodines, hosts no permitidos y URLs que no sean PostgreSQL", () => {
  assert.throws(() => assertStagingEnvironment({ ...good, STAGING_DATABASE_HOST_ALLOWLIST: "*" }), /comodines/);
  assert.throws(() => assertStagingEnvironment({ ...good, STAGING_DATABASE_HOST_ALLOWLIST: "otro.internal" }), /no autorizado/);
  assert.throws(() => parseStagingDatabaseUrl("https://staging-db.internal/almendras_test"), /PostgreSQL/);
});

test("rechaza cualquier base distinta de almendras_test", () => {
  for (const name of ["postgres", "production", "almendras", "almendras_test_copy", null, undefined]) {
    assert.throws(() => assertStagingTarget({ env: good, currentDatabase: name }), /current_database/);
  }
});

test("rechaza conexión distinta de STAGING_DATABASE_URL aunque use un host permitido", () => {
  assert.throws(() => assertStagingTarget({
    env: good,
    connectionString: "postgresql://other:secret@staging-db.internal:5432/almendras_test",
    currentDatabase: "almendras_test"
  }), /no coincide exactamente/);
});
