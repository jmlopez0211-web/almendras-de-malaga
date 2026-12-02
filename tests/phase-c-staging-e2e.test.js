import test from "node:test";
import assert from "node:assert/strict";

const apiBase = String(process.env.STAGING_API_BASE_URL || "").replace(/\/$/,"");
const webBase = String(process.env.STAGING_FRONTEND_URL || "").replace(/\/$/,"");
const enabled = Boolean(apiBase && webBase);

test("E2E live staging: frontend y API pertenecen al entorno de pruebas", { skip: !enabled }, async () => {
  const api = new URL(apiBase);
  const web = new URL(webBase);
  assert.match(api.hostname,/staging/i,"La API no debe apuntar a producción");
  assert.match(web.hostname,/staging/i,"El frontend no debe apuntar a producción");
  const [healthResponse,readyResponse,webResponse]=await Promise.all([
    fetch(apiBase+"/health"),
    fetch(apiBase+"/health/ready"),
    fetch(webBase+"/")
  ]);
  assert.equal(healthResponse.status,200);
  assert.equal(readyResponse.status,200);
  assert.ok(webResponse.ok);
  const health=await healthResponse.json();
  const ready=await readyResponse.json();
  assert.equal(health.environment,"staging");
  assert.equal(ready.environment,"staging");
  assert.equal(ready.ok,true);
});
