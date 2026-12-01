import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const { Pool } = pg;

const catalog = {
  almendraCrudaPiel: { name: "Almendra cruda con piel", desc: "Almendra cruda con piel", tag: "Frutos secos", category: "frutos", price: 13.2, image: null, imageVerified: false }
};
async function withServer(source, fetchImpl, run) {
  const previous = process.env.CATALOG_SOURCE, previousKey=process.env.OPENAI_API_KEY;
  process.env.CATALOG_SOURCE = source; process.env.OPENAI_API_KEY="test-openai-key";
  const {createServer}=await import("../server.js");
  const realPostgres = Boolean(process.env.APP_DATABASE_URL);
  const pool = source === "postgres" && realPostgres ? new Pool({ connectionString: process.env.APP_DATABASE_URL }) : null;
  const catalogLoader = realPostgres ? undefined : async ({ source: selected }) => { assert.equal(selected, source); return catalog; };
  const server = createServer({ ...(catalogLoader ? { catalogLoader } : {}), ...(pool ? { poolFactory: () => pool } : {}), fetchImpl });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try { await run("http://127.0.0.1:"+server.address().port); }
  finally { await new Promise(resolve => server.close(resolve)); if(pool)await pool.end(); if(previous===undefined)delete process.env.CATALOG_SOURCE;else process.env.CATALOG_SOURCE=previous; if(previousKey===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=previousKey; }
}
function responseQueue() {
  let calls=0;
  return async (_url, options) => {
    calls++;
    const request=JSON.parse(options.body);
    if(calls===1) {
      assert.match(JSON.stringify(request.input),/almendraCrudaPiel/,"el contexto del asistente debe contener el catálogo seleccionado");
      return new Response(JSON.stringify({output:[{type:"function_call",name:"price_pack",call_id:"call-1",arguments:JSON.stringify({product_id:"almendraCrudaPiel",grams:250,quantity:2})}]}),{status:200});
    }
    const toolOutput=request.input.find(x=>x.type==="function_call_output");
    assert.ok(toolOutput);
    const computed=JSON.parse(toolOutput.output);
    assert.equal(computed.subtotal,6.6);
    assert.equal(computed.pricePerKg,13.2);
    return new Response(JSON.stringify({output:[{type:"message",content:[{type:"output_text",text:"Precio calculado: 6,25 €"}]}]}),{status:200});
  };
}
async function chat(base) {
  const res=await fetch(base+"/api/chat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({message:"precio de almendra",session_id:"session-test-000001"})});
  return {status:res.status,body:await res.json()};
}
test("las rutas web producen el mismo resultado de herramienta con JSON y PostgreSQL", async () => {
  const results=[];
  for(const source of ["json","postgres"]){
    await withServer(source,responseQueue(),async base=>results.push(await chat(base)));
  }
  assert.equal(results[0].status,200);
  assert.deepEqual(results[1],results[0]);
  assert.deepEqual(results[0].body.actions,[]);
  assert.match(results[0].body.reply,/6,25/);
});
test("el modo JSON es el predeterminado y no necesita pool PostgreSQL", async () => {
  const previous=process.env.CATALOG_SOURCE; delete process.env.CATALOG_SOURCE;
  try {
    await withServer("json",async()=>new Response(JSON.stringify({output:[{type:"message",content:[{type:"output_text",text:"Respuesta JSON"}]}]}),{status:200}),async base=>{
      const result=await chat(base);assert.equal(result.status,200);assert.equal(result.body.reply,"Respuesta JSON");
    });
  } finally { if(previous===undefined)delete process.env.CATALOG_SOURCE;else process.env.CATALOG_SOURCE=previous; }
});
