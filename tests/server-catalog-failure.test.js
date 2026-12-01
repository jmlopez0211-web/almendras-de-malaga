import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../server.js";

test("si PostgreSQL falla, /api/chat devuelve 503 explícito sin fallback ni sesión", async () => {
  const previous=process.env.CATALOG_SOURCE; process.env.CATALOG_SOURCE="postgres";
  let aiCalls=0, releases=0;
  const server=createServer({
    poolFactory:()=>({connect:async()=>({query:async()=>{throw new Error("connection refused");},release:()=>{releases++;}})}),
    catalogLoader:async()=>{throw new Error("connection refused");},
    fetchImpl:async()=>{aiCalls++;throw new Error("No debe llamar a IA");}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    const base="http://127.0.0.1:"+server.address().port;
    const payload={message:"precio de almendra",session_id:"failure-session-0001"};
    const first=await fetch(base+"/api/chat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)});
    const firstBody=await first.json();
    assert.equal(first.status,503); assert.equal(firstBody.code,"CATALOG_UNAVAILABLE");
    assert.equal(firstBody.mode,"unavailable"); assert.match(firstBody.error,/No se ha utilizado un catálogo alternativo/);
    const second=await fetch(base+"/api/chat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)});
    assert.equal(second.status,503);
    assert.equal(aiCalls,0); assert.equal(releases,2);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    if(previous===undefined)delete process.env.CATALOG_SOURCE;else process.env.CATALOG_SOURCE=previous;
  }
});
