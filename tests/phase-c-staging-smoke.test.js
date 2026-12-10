import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../server.js";
import { triggerPhaseBWorker } from "../scripts/trigger-phase-b-worker.js";

function fakePool() {
  return {
    async connect() {
      return {
        async query(sql) {
          if (sql.includes("current_database")) {
            return { rows: [{ database_name: "almendras_test", server_version_num: 160000 }] };
          }
          if (sql.includes("to_regclass")) {
            return { rows: [{ orders_table: true, outbox_table: true }] };
          }
          if (sql.includes("assistant_catalog_snapshot")) {
            return { rows: [{ product_count: 151 }] };
          }
          throw new Error("Consulta de readiness no esperada");
        },
        release() {}
      };
    }
  };
}

async function withServer(run, extraDeps = {}) {
  const pool = fakePool();
  const server = createServer({ poolFactory: () => pool, orderPoolFactory: () => pool, ...extraDeps });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  try { await run("http://127.0.0.1:"+server.address().port); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test("health/ready exige disponibilidad de ambos pools y no devuelve secretos", async () => {
  await withServer(async base => {
    const response = await fetch(base+"/health/ready");
    assert.equal(response.status,200);
    const data=await response.json();
    assert.equal(data.ok,true);
    assert.equal(data.checks.catalogDatabase,true);
    assert.equal(data.checks.ordersDatabase,true);
    assert.equal(JSON.stringify(data).includes("postgresql://"),false);
    assert.equal(JSON.stringify(data).includes("secret"),false);
  });
});

test("CORS rechaza orígenes que no están en ALLOWED_ORIGINS", async () => {
  await withServer(async base => {
    const response=await fetch(base+"/api/auth/session",{
      method:"OPTIONS",
      headers:{Origin:"https://evil.invalid"}
    });
    assert.equal(response.status,403);
  });
});

test("CORS acepta solo el origen web autorizado de staging", async () => {
  await withServer(async base => {
    const response=await fetch(base+"/api/auth/session",{
      method:"OPTIONS",
      headers:{Origin:"https://almendras-staging-web.onrender.com"}
    });
    assert.equal(response.status,204);
    assert.equal(response.headers.get("access-control-allow-origin"),"https://almendras-staging-web.onrender.com");
    assert.match(response.headers.get("access-control-allow-credentials"),/true/);
  }, {allowedOrigins:new Set(["https://almendras-staging-web.onrender.com"])});
});

test("CORS de staging rechaza explícitamente el origen de producción", async () => {
  await withServer(async base => {
    const response=await fetch(base+"/api/auth/session",{
      method:"OPTIONS",
      headers:{Origin:"https://jmlopez0211-web.github.io"}
    });
    assert.equal(response.status,403);
  }, {allowedOrigins:new Set(["https://almendras-staging-web.onrender.com"])});
});

test("el cliente Cron solo llama al worker interno de staging con Bearer token", async () => {
  let request;
  const result=await triggerPhaseBWorker({
    env:{
      APP_ENV:"staging",
      STAGING_API_INTERNAL_URL:"http://almendras-staging-api:10000",
      PHASE_B_WORKER_TOKEN:"ci-token-".padEnd(48,"x")
    },
    fetchImpl:async (url,options)=>{
      request={url,options};
      return new Response(JSON.stringify({webhooks:{claimed:0},outbox:{claimed:0}}),{status:200});
    }
  });
  assert.equal(request.url,"http://almendras-staging-api:10000/internal/workers/phase-b");
  assert.match(request.options.headers.Authorization,/^Bearer /);
  assert.equal(result.webhooks.claimed,0);
  await assert.rejects(triggerPhaseBWorker({
    env:{
      APP_ENV:"staging",
      STAGING_API_INTERNAL_URL:"https://almendras-de-malaga-assistant.onrender.com",
      PHASE_B_WORKER_TOKEN:"ci-token-".padEnd(48,"x")
    },
    fetchImpl:async()=>{throw new Error("No debe llamar producción")}
  }),/no identifica staging/);
});
