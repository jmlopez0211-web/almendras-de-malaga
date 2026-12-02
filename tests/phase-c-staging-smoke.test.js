import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../server.js";

function fakePool() {
  return {
    async connect() {
      return {
        async query(sql) {
          assert.match(sql,/current_database/);
          return { rows: [{ database_name: "almendras_test", server_version_num: 160000 }] };
        },
        release() {}
      };
    }
  };
}

async function withServer(run) {
  const pool = fakePool();
  const server = createServer({ poolFactory: () => pool, orderPoolFactory: () => pool });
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

test("CORS acepta el origen web autorizado", async () => {
  await withServer(async base => {
    const response=await fetch(base+"/api/auth/session",{
      method:"OPTIONS",
      headers:{Origin:"https://jmlopez0211-web.github.io"}
    });
    assert.equal(response.status,204);
    assert.equal(response.headers.get("access-control-allow-origin"),"https://jmlopez0211-web.github.io");
    assert.match(response.headers.get("access-control-allow-credentials"),/true/);
  });
});
