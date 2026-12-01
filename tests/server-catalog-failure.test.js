import test from "node:test";
import assert from "node:assert/strict";

test("si PostgreSQL falla, /api/chat devuelve 503 explícito sin fallback ni sesión", async () => {
  const previous=process.env.CATALOG_SOURCE, previousKey=process.env.OPENAI_API_KEY; process.env.CATALOG_SOURCE="postgres"; process.env.OPENAI_API_KEY="test-openai-key";
  let aiCalls=0, releases=0, loads=0, capturedInput;
  const {createServer}=await import("../server.js");
  const server=createServer({
    poolFactory:()=>({connect:async()=>({query:async()=>{throw new Error("connection refused");},release:()=>{releases++;}})}),
    catalogLoader:async()=>{loads++;if(loads===1)throw new Error("connection refused");return {almendra:{name:"Almendra",desc:"",category:"Almendras",price:10}};},
    fetchImpl:async(_url,options)=>{aiCalls++;capturedInput=JSON.parse(options.body).input;return new Response(JSON.stringify({output:[{type:"message",content:[{type:"output_text",text:"Respuesta correcta"}]}]}),{status:200});}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    const base="http://127.0.0.1:"+server.address().port;
    const payload={session_id:"failure-session-0001"};
    const first=await fetch(base+"/api/chat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...payload,message:"mensaje fallido"})});
    const firstBody=await first.json();
    assert.equal(first.status,503); assert.equal(firstBody.code,"CATALOG_UNAVAILABLE");
    assert.equal(firstBody.mode,"unavailable"); assert.match(firstBody.error,/No se ha utilizado un catálogo alternativo/);
    const second=await fetch(base+"/api/chat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...payload,message:"mensaje válido"})});
    assert.equal(second.status,200);
    assert.equal(aiCalls,1); assert.equal(releases,2);
    assert.equal(capturedInput.some(item=>String(item.content||"").includes("mensaje fallido")),false,"la solicitud fallida no debe contaminar el historial");
  } finally {
    await new Promise(resolve=>server.close(resolve));
    if(previous===undefined)delete process.env.CATALOG_SOURCE;else process.env.CATALOG_SOURCE=previous; if(previousKey===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=previousKey;
  }
});
