import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

test("el webhook de WhatsApp no invoca el proveedor PostgreSQL del canal web", async () => {
  const env={CATALOG_SOURCE:"postgres",WHATSAPP_ACCESS_TOKEN:"test-token",WHATSAPP_PHONE_NUMBER_ID:"123456789",WHATSAPP_VERIFY_TOKEN:"verify",WHATSAPP_APP_SECRET:"secret",WHATSAPP_API_VERSION:"v23.0",OPENAI_API_KEY:"test-openai-key"};
  const previous={}; for(const [k,v] of Object.entries(env)){previous[k]=process.env[k];process.env[k]=v;}
  const {createServer}=await import("../server.js");
  let catalogLoads=0, openAiSawJsonCatalog=false, sentMessage="";
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (url,options)=>{
    if(String(url).includes("api.openai.com")) {
      const body=JSON.parse(options.body);
      openAiSawJsonCatalog=JSON.stringify(body.input).includes("Almendra cruda con piel");
      return new Response(JSON.stringify({error:{message:"fallo OpenAI simulado"}}),{status:500});
    }
    if(String(url).includes("graph.facebook.com")) {
      sentMessage=JSON.parse(options.body).text.body;
      return new Response(JSON.stringify({messages:[{id:"sent-1"}]}),{status:200});
    }
    throw new Error("URL inesperada");
  };
  const server=createServer({catalogLoader:async()=>{catalogLoads++;throw new Error("WhatsApp no debe cargar el catálogo web");}});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    const payload=JSON.stringify({entry:[{changes:[{value:{messages:[{id:"wamid-test-1",from:"34600000000",type:"text",text:{body:"Hola"}}]}}]}]});
    const signature="sha256="+crypto.createHmac("sha256","secret").update(payload).digest("hex");
    const result=await originalFetch("http://127.0.0.1:"+server.address().port+"/webhook/whatsapp",{method:"POST",headers:{"content-type":"application/json","x-hub-signature-256":signature},body:payload});
    assert.equal(result.status,200);
    await new Promise(resolve=>setTimeout(resolve,50));
    assert.equal(catalogLoads,0);
    assert.equal(openAiSawJsonCatalog,true,"WhatsApp debe seguir construyendo el contexto desde PRODUCTS cargado del JSON");
    assert.match(sentMessage,/no puedo consultar el asistente/i,"el webhook debe completar su ruta de fallback sin consultar PostgreSQL");
  } finally {
    await new Promise(resolve=>server.close(resolve));
    globalThis.fetch=originalFetch;
    for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
  }
});
