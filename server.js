import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getPool } from "./db/pool.js";
import { getOrderPool } from "./db/orderPool.js";
import { loadAssistantCatalog, resolveCatalogSource } from "./services/assistantCatalogProvider.js";
import { createWebAuthChallenge, verifyWebAuthChallenge, resolveWebSession } from "./services/customerIdentityService.js";
import { createCustomerOrder, getCustomerOrder, listCustomerOrders } from "./services/orderService.js";
import { dispatchNotificationOutbox } from "./services/outboxService.js";
import { persistWhatsAppWebhook, persistWhatsAppStatuses, reconcileWhatsAppDeliveryStatuses, loadWhatsAppConversationHistory } from "./services/whatsappWebhookService.js";
import { processWhatsAppQueue } from "./services/whatsappQueueProcessor.js";

const PORT=Number(process.env.PORT||3000);
const OPENAI_API_KEY=process.env.OPENAI_API_KEY;
const OPENAI_MODEL=process.env.OPENAI_MODEL||"gpt-4.1-mini";
const WA_TOKEN=process.env.WHATSAPP_ACCESS_TOKEN;
const WA_PHONE_ID=process.env.WHATSAPP_PHONE_NUMBER_ID;
const WA_VERIFY=process.env.WHATSAPP_VERIFY_TOKEN;
const WA_APP_SECRET=process.env.WHATSAPP_APP_SECRET;
const WA_API_VERSION=process.env.WHATSAPP_API_VERSION;
const SITE_ORIGIN="https://jmlopez0211-web.github.io";
const APP_ENV = process.env.APP_ENV || (process.env.NODE_ENV === "test" ? "test" : "production");
const KNOWN_APP_ENVS = new Set(["staging", "production", "test", "development"]);
if (!KNOWN_APP_ENVS.has(APP_ENV)) throw new Error("APP_ENV debe ser staging, production, test o development");
function parseAllowedOrigins() {
 const raw = String(process.env.ALLOWED_ORIGINS || "").trim();
 if (APP_ENV === "staging" && !raw) throw new Error("ALLOWED_ORIGINS es obligatoria en staging");
 const values = raw ? raw.split(",").map(value => value.trim()).filter(Boolean) : [SITE_ORIGIN];
 const origins = new Set();
 for (const value of values) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("ALLOWED_ORIGINS contiene una URL inválida"); }
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.origin !== value || parsed.username || parsed.password) {
   throw new Error("ALLOWED_ORIGINS solo admite orígenes HTTP(S) exactos, sin rutas ni credenciales");
  }
  origins.add(parsed.origin);
 }
 if (APP_ENV === "test" || APP_ENV === "development") {
  origins.add("http://localhost:8080");
  origins.add("http://127.0.0.1:8080");
 }
 return origins;
}
const ALLOWED_ORIGINS = parseAllowedOrigins();
function isAllowedOrigin(origin) { return !origin || ALLOWED_ORIGINS.has(origin); }
const CATALOG_PATH=path.join(process.cwd(),"data","catalog.js");
const catalogSource=fs.readFileSync(CATALOG_PATH,"utf8");
const catalogMatch=catalogSource.match(/window\.PRODUCTS\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
if(!catalogMatch)throw new Error("No se pudo leer data/catalog.js");
const PRODUCTS=JSON.parse(catalogMatch[1]);
const COMMERCIAL=JSON.parse(fs.readFileSync(path.join(process.cwd(),"data","commercial.json"),"utf8"));

const sessions=new Map();
const rateLimits=new Map();
const processedWebhookIds=new Set();
function saveSession(key,history){
 sessions.set(key,history);
 if(sessions.size>MAX_SESSIONS)sessions.delete(sessions.keys().next().value);
}
const MAX_HISTORY=12;
const MAX_SESSIONS=5000;
const RATE_LIMIT=30;
const RATE_WINDOW_MS=60*60*1000;
const MAX_RATE_LIMIT_KEYS=10000;
const MAX_WEBHOOK_IDS=10000;
const ALLOWED_PACK_FORMATS=[100,250,500,1000,5000,10000,20000];
const MAX_ORDER_WEIGHT_GRAMS=500000;

function send(res,status,data,headers={}){
 const body=typeof data==="string"?data:JSON.stringify(data);
 res.writeHead(status,{"Content-Type":typeof data==="string"?"text/plain; charset=utf-8":"application/json; charset=utf-8","Cache-Control":"no-store",...headers});
 res.end(body);
}
function readBody(req,max=100000){
 return new Promise((resolve,reject)=>{
  let size=0,chunks=[],tooLarge=false,settled=false;
  const fail=(message,statusCode)=>{if(settled)return;settled=true;const error=new Error(message);error.statusCode=statusCode;reject(error)};
  req.on("data",chunk=>{size+=chunk.length;if(size>max){tooLarge=true;chunks=[];return;}if(!tooLarge)chunks.push(chunk)});
  req.on("end",()=>{if(tooLarge)return fail("Body demasiado grande",413);if(!settled){settled=true;resolve(Buffer.concat(chunks).toString("utf8"))}});
  req.on("aborted",()=>fail("Solicitud interrumpida",400));
  req.on("error",error=>fail(error.message,400));
 });
}
function parseJson(raw){try{return JSON.parse(raw)}catch{const error=new Error("JSON inválido");error.statusCode=400;throw error}}
function getClientKey(req){
 const forwarded=String(req.headers["x-forwarded-for"]||"").split(",").map(value=>value.trim()).filter(Boolean);
 return (forwarded.length?forwarded[forwarded.length-1]:String(req.socket.remoteAddress||"unknown")).slice(0,64);
}
function normalise(s){return String(s||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g," ").trim()}
function productContext(query,products=PRODUCTS){
 const words=normalise(query).split(/\s+/).filter(w=>w.length>2&&!["precio","precios","quiero","busco","necesito","cuanto","cuesta","formato","gramos","kilos","producto","productos"].includes(w));
 const scored=Object.entries(products).map(([id,p])=>{
  const hay=normalise([id,p.name,p.desc,p.tag,p.category].join(" "));
  const score=words.reduce((n,w)=>n+(hay.includes(w)?2:0),0);
  return {id,p,score};
 }).sort((a,b)=>b.score-a.score);
 const selected=scored.filter(x=>x.score>0).slice(0,20);
 const list=(selected.length?selected:scored.slice(0,40)).map(({id,p})=>({id,name:p.name,category:p.category,description:p.desc,pricePerKg:Number(p.price),image:p.imageVerified===true?p.image:null}));
 return JSON.stringify({products:list,commercial:COMMERCIAL});
}
const SYSTEM="Eres el asistente comercial oficial de Almendras de Málaga. Atiendes tanto la web como WhatsApp con el mismo criterio, catálogo y reglas. Tu misión es recomendar, informar y ayudar a preparar pedidos de frutos secos, almendras, aperitivos, semillas, frutas deshidratadas, caramelos y productos relacionados. Habla en español salvo que el cliente escriba en otro idioma. Usa únicamente los datos del catálogo y la información comercial JSON proporcionados en cada consulta. Los precios son orientativos por kilogramo; calcula formatos proporcionalmente y redondea a 2 decimales. Respeta los formatos y tarifas de envío que aparecen en el contexto; si las tarifas figuran como provisionales, comunícalo claramente y no las presentes como confirmadas. No inventes stock, ingredientes, certificaciones, alérgenos, origen, descuentos, tarifas, plazos ni fechas de entrega. Para alérgenos, remite a etiqueta o ficha técnica del lote; nunca garantices ausencia de trazas. Puedes recomendar productos para recetas, aperitivos, repostería, regalos, hostelería y compras al por mayor. Pregunta solo lo necesario para avanzar. Cuando quieran comprar, confirma productos, formatos y cantidades, y ofrece preparar un resumen de pedido. No solicites DNI ni CIF, no pidas datos de pago y no afirmes que has realizado pedidos, reservado stock o cobrado. Contacto: "+COMMERCIAL.contact.primaryPhone+". Web: "+COMMERCIAL.contact.web+". Si necesitas información que no tienes, dilo claramente y ofrece contacto humano.";function rateLimit(key){
 const now=Date.now();let data=rateLimits.get(key);
 if(data&&now-data.start>=RATE_WINDOW_MS){rateLimits.delete(key);data=null}
 if(!data){if(rateLimits.size>=MAX_RATE_LIMIT_KEYS){const oldest=rateLimits.keys().next().value;if(oldest!==undefined)rateLimits.delete(oldest)}data={count:0,start:now}}
 data.count++;rateLimits.set(key,data);return data.count<=RATE_LIMIT;
}
const AI_TOOLS=[
 {type:"function",name:"search_products",description:"Busca productos reales en el catálogo. Usa antes de añadir productos.",parameters:{type:"object",properties:{query:{type:"string"}},required:["query"],additionalProperties:false}},
 {type:"function",name:"price_pack",description:"Calcula el precio exacto orientativo de un formato a partir del precio/kg del catálogo.",parameters:{type:"object",properties:{product_id:{type:"string"},grams:{type:"integer",enum:[100,250,500,1000,5000,10000,20000]},quantity:{type:"integer",minimum:1,maximum:50}},required:["product_id","grams","quantity"],additionalProperties:false}},
 {type:"function",name:"calculate_shipping",description:"Calcula envío por peso usando las tarifas configuradas, marcadas provisionales.",parameters:{type:"object",properties:{weight_grams:{type:"integer",minimum:0}},required:["weight_grams"],additionalProperties:false}},
 {type:"function",name:"add_to_cart",description:"Solicita añadir una referencia real al carrito del navegador. No confirma compra.",parameters:{type:"object",properties:{product_id:{type:"string"},grams:{type:"integer",enum:[100,250,500,1000,5000,10000,20000]},quantity:{type:"integer",minimum:1,maximum:50}},required:["product_id","grams","quantity"],additionalProperties:false}}
];
function runStoreTool(name,args,products=PRODUCTS){
 if(!args||typeof args!=="object"||Array.isArray(args))return {error:"Argumentos inválidos"};
 if(name==="search_products"){
  if(typeof args.query!=="string"||!args.query.trim()||args.query.length>160)return {error:"Consulta de búsqueda inválida"};
  const q=normalise(args.query);const aliases={almendras:"almendra",pistachos:"pistacho",cacahuetes:"cacahuete",anacardos:"anacardo",nueces:"nuez",avellanas:"avellana"};
  const words=q.split(/\s+/).map(w=>aliases[w]||w).filter(w=>w.length>2&&!["quiero","busco","necesito","precio","precios"].includes(w));
  return Object.entries(products).map(([id,p])=>({id,name:p.name,category:p.category,description:p.desc,pricePerKg:Number(p.price),score:words.reduce((s,w)=>s+(normalise([id,p.name,p.desc,p.tag,p.category].join(" ")).includes(w)?1:0),0)})).filter(p=>p.score>0).sort((a,b)=>b.score-a.score).slice(0,12);
 }
 if(name==="price_pack"){
  const p=products[args.product_id];if(!p)return {error:"Producto no encontrado"};
  const grams=Number(args.grams),quantity=Number(args.quantity),price=Number(p.price);
  if(!ALLOWED_PACK_FORMATS.includes(grams)||!Number.isInteger(quantity)||quantity<1||quantity>50||!Number.isFinite(price)||price<=0)return {error:"Formato, cantidad o precio inválido"};
  return {productId:args.product_id,name:p.name,grams,quantity,unitPrice:Number((price*grams/1000).toFixed(2)),subtotal:Number((price*grams/1000*quantity).toFixed(2)),weightGrams:grams*quantity,pricePerKg:price,availability:"No conectada; confirmar con el comercio"};
 }
 if(name==="calculate_shipping"){
  const grams=Number(args.weight_grams),tiers=COMMERCIAL.shipping.tiers||[];
  if(!Number.isInteger(grams)||grams<0||grams>MAX_ORDER_WEIGHT_GRAMS)return {error:"Peso inválido"};
  const tier=tiers.find(t=>t.maxGrams===null||grams<=t.maxGrams)||tiers[tiers.length-1];
  return {weightGrams:grams,label:tier?.label||"Pendiente de confirmar",price:Number(tier?.price||0),status:COMMERCIAL.shipping.status||"provisional",note:COMMERCIAL.shipping.note||"Tarifa pendiente de confirmar"};
 }
 if(name==="add_to_cart"){
  const p=products[args.product_id];if(!p)return {error:"Producto no encontrado",action:null};
  const grams=Number(args.grams),quantity=Number(args.quantity);
  if(!ALLOWED_PACK_FORMATS.includes(grams)||!Number.isInteger(quantity)||quantity<1||quantity>50||!Number.isFinite(Number(p.price))||Number(p.price)<=0)return {error:"Formato, cantidad o precio no válido",action:null};
  return {action:{type:"add_to_cart",productId:args.product_id,grams,quantity,name:p.name},message:"Añadido al carrito del navegador; aún no es un pedido confirmado."};
 }
 return {error:"Herramienta desconocida"};
}
async function aiReply(history,message,channel="web",products=PRODUCTS,fetchImpl=fetch){
 if(!OPENAI_API_KEY)throw new Error("IA no configurada");
 const context=productContext(message,products);
 let input=[...history.slice(-MAX_HISTORY),{role:"user",content:"Consulta del cliente: "+message+"\n\nCatálogo y reglas comerciales (JSON): "+context}];
 const availableTools=channel==="whatsapp"?AI_TOOLS.filter(tool=>tool.name!=="add_to_cart"):AI_TOOLS;
 const explicitCartIntent=channel==="web"&&/\b(anade|anadir|anadas|anademe|agrega|agregar|agregame|mete|meteme|pon|ponme|ponga|comprar|compra|pedido|dame|lleva|echame|sumame)\b/.test(normalise(message));
 let actions=[];
 const deadline=Date.now()+22000;
 for(let turn=0;turn<5;turn++){
  if(Date.now()>=deadline)throw new Error("Tiempo máximo de respuesta del asistente agotado");
  const r=await fetchImpl("https://api.openai.com/v1/responses",{method:"POST",headers:{"Authorization":"Bearer "+OPENAI_API_KEY,"Content-Type":"application/json"},signal:AbortSignal.timeout(Math.max(1000,deadline-Date.now())),body:JSON.stringify({model:OPENAI_MODEL,instructions:SYSTEM+"\n\nPuedes usar herramientas para buscar productos, calcular formatos y calcular envío. Para pedidos, busca primero el producto exacto, calcula cada formato y el peso total, y consulta el envío. "+(channel==="whatsapp"?"En WhatsApp no existe un carrito web: no afirmes haber añadido productos a un carrito ni que el pedido está registrado; ofrece un resumen para que el cliente confirme con el comercio.":"Puedes solicitar acciones de carrito para la web, pero nunca confirmes una compra. No afirmes que el carrito está actualizado hasta que el cliente reciba la confirmación de la web.")+" No inventes IDs: utiliza IDs devueltos por search_products. Si hay ambigüedad, pregunta.",input,tools:availableTools,max_output_tokens:700})});
  const data=await r.json();if(!r.ok)throw new Error(data.error?.message||"Error en OpenAI API");
  const calls=(data.output||[]).filter(o=>o.type==="function_call");
  if(!calls.length){const text=(data.output||[]).flatMap(o=>o.content||[]).filter(c=>c.type==="output_text").map(c=>c.text).join("\n").trim();if(!text)throw new Error("Respuesta vacía de la IA");const safeReply=channel==="whatsapp"&&/(añadid[oa]s? al carrito|carrito actualizado|pedido registrado|pedido confirmado|compra confirmada)/i.test(text)?text+"\n\nNota: este chat no modifica el carrito de la web ni registra una compra. El pedido debe confirmarse con la tienda.":text;return {reply:safeReply,actions}}
  input=[...input,...data.output];
  for(const call of calls){
   let args;try{args=JSON.parse(call.arguments||"{}")}catch{args={}}
   let result=runStoreTool(call.name,args,products);
   if(call.name==="add_to_cart"&&!explicitCartIntent)result={error:"Para modificar el carrito, el cliente debe solicitarlo expresamente",action:null};
   if(call.name==="add_to_cart"&&result.action){
    const already=actions.filter(action=>action.productId===result.action.productId&&action.grams===result.action.grams).reduce((sum,action)=>sum+action.quantity,0);
    if(already+result.action.quantity>50)result={error:"El máximo acumulado es de 50 unidades por producto y formato",action:null};
    else actions.push(result.action);
   }
   input.push({type:"function_call_output",call_id:call.call_id,output:JSON.stringify(result)});
  }
 }
 throw new Error("La IA ha excedido el límite de herramientas");
}
async function handleChat(req,res,deps={}){
 const origin=req.headers.origin||"";
 if(origin&&!isAllowedOrigin(origin))return send(res,403,{error:"Origen no permitido"});
 res.setHeader("Access-Control-Allow-Origin",origin||Array.from(ALLOWED_ORIGINS)[0]);res.setHeader("Vary","Origin");
 if(req.method==="OPTIONS"){res.writeHead(204,{"Access-Control-Allow-Methods":"POST, OPTIONS","Access-Control-Allow-Headers":"Content-Type"});return res.end()}
 if(!String(req.headers["content-type"]||"").toLowerCase().startsWith("application/json"))return send(res,415,{error:"Content-Type debe ser application/json"});
 if(!rateLimit(getClientKey(req)))return send(res,429,{error:"Has enviado demasiadas consultas. Inténtalo más tarde."});
 let body;try{body=parseJson(await readBody(req,16000))}catch(error){return send(res,error.statusCode||400,{error:error.statusCode===413?"Solicitud demasiado grande":"JSON inválido"})}
 if(!body||typeof body!=="object"||Array.isArray(body))return send(res,400,{error:"El cuerpo debe ser un objeto JSON"});
 const message=typeof body.message==="string"?body.message.trim():"";
 const sessionId=typeof body.session_id==="string"?body.session_id.trim():"";
 if(!message||message.length>2000||! /^[\w-]{16,100}$/.test(sessionId)||Object.keys(body).some(key=>!["message","session_id"].includes(key)))return send(res,400,{error:"Cuerpo inválido: message, session_id y ningún otro campo son admitidos"});
 let history=sessions.get("web:"+sessionId)||[];
 try{
  const source=resolveCatalogSource();
  let catalog;
  try{
   if(source==="postgres"){
    const client=await (deps.poolFactory||getPool)().connect();
    try{catalog=await (deps.catalogLoader||loadAssistantCatalog)({source,client});}finally{client.release();}
   }else catalog=await (deps.catalogLoader||loadAssistantCatalog)({source});
  }catch(catalogError){catalogError.code="CATALOG_UNAVAILABLE";throw catalogError;}
  const result=await aiReply(history,message,"web",catalog,deps.fetchImpl||fetch);const answer=result.reply;
  history=[...history,{role:"user",content:message},{role:"assistant",content:answer}].slice(-MAX_HISTORY);
  saveSession("web:"+sessionId,history);
  return send(res,200,{reply:answer,mode:"ai",actions:result.actions||[]});
 }catch(error){
  console.error("Chat error:",error.message);
  if(error.code==="CATALOG_UNAVAILABLE")return send(res,503,{error:"El catálogo configurado no está disponible. No se ha utilizado un catálogo alternativo. Inténtalo más tarde.",code:"CATALOG_UNAVAILABLE",mode:"unavailable"});
  return send(res,503,{error:"El asistente inteligente no está disponible ahora. Puedes consultar el catálogo o contactar por WhatsApp.",mode:"fallback"});
 }
}

function getPhaseBPool(deps={}) { return (deps.orderPoolFactory || deps.poolFactory || getOrderPool)(); }
function parseCookies(header="") {
 const result={};
 for(const part of String(header).split(";")){
  const index=part.indexOf("=");if(index<0)continue;
  const name=part.slice(0,index).trim(),value=part.slice(index+1).trim();
  if(name)result[name]=value;
 }
 return result;
}
async function readJsonRequest(req,max=20000) {
 if(!String(req.headers["content-type"]||"").toLowerCase().startsWith("application/json")){
  const error=new Error("Content-Type debe ser application/json");error.statusCode=415;throw error;
 }
 return parseJson(await readBody(req,max));
}
function setPhaseBCors(req,res,allowedOrigins=ALLOWED_ORIGINS) {
 const origin=req.headers.origin||"";
 if(origin&&!allowedOrigins.has(origin)){
  send(res,403,{error:"Origen no permitido"});return false;
 }
 const url=new URL(req.url,"http://localhost");
 if(req.method==="POST"&&url.pathname.startsWith("/api/")&&!origin){
  send(res,403,{error:"Se requiere un origen de navegador permitido"});return false;
 }
 res.setHeader("Access-Control-Allow-Origin",origin||Array.from(allowedOrigins)[0]);
 res.setHeader("Access-Control-Allow-Credentials","true");
 res.setHeader("Vary","Origin");
 if(req.method==="OPTIONS"){
  res.writeHead(204,{"Access-Control-Allow-Methods":"GET, POST, OPTIONS","Access-Control-Allow-Headers":"Content-Type, Idempotency-Key, Authorization"});
  res.end();return false;
 }
 return true;
}
async function resolveRequestIdentity(req,deps={}) {
 const token=parseCookies(req.headers.cookie)["almendras_session"];
 if(!token)return null;
 return resolveWebSession(getPhaseBPool(deps),token);
}
async function loadWorkerCatalog(deps={}) {
 const source=resolveCatalogSource();
 if(source!=="postgres")return await (deps.catalogLoader||loadAssistantCatalog)({source});
 const catalogPool=(deps.catalogPoolFactory||deps.poolFactory||getPool)();
 const client=await catalogPool.connect();
 try{return await (deps.catalogLoader||loadAssistantCatalog)({source,client});}
 finally{client.release();}
}
async function runPhaseBWorker(deps={}) {
 const pool=getPhaseBPool(deps);
 const catalog=await loadWorkerCatalog(deps);
 const processResult=await processWhatsAppQueue({
  pool,
  aiReply:(history,message,channel)=>aiReply(history,message,channel,catalog,deps.fetchImpl||fetch),
  createOrder:(args)=>createCustomerOrder({
   pool,input:args.input,context:args.context,requestKey:args.requestKey,
   phoneNumberId:WA_PHONE_ID,originatingMessageId:args.originatingMessageId,
   conversationId:args.conversationId
  }),
  getHistory:({conversationId,customerId,messageId})=>loadWhatsAppConversationHistory(pool,{
   conversationId,customerId,excludeMessageId:messageId,limit:MAX_HISTORY
  }),
  // Inbound and outbound messages are already persisted transactionally in messages.
  saveHistory:()=>{},
  phoneNumberId:WA_PHONE_ID
 });
 let outboxResult={claimed:0,results:[]};
 if(WA_TOKEN&&WA_PHONE_ID&&WA_API_VERSION){
  outboxResult=await dispatchNotificationOutbox({
   pool,accessToken:WA_TOKEN,phoneNumberId:WA_PHONE_ID,apiVersion:WA_API_VERSION,
   fetchImpl:deps.fetchImpl||fetch
  });
 }
 const deliveryStatusesReconciled=await reconcileWhatsAppDeliveryStatuses(pool,100);
 return {webhooks:processResult,outbox:outboxResult,deliveryStatusesReconciled};
}
function constantTimeTokenMatch(expected,provided) {
 if(typeof expected!=="string"||!expected||typeof provided!=="string")return false;
 try{return crypto.timingSafeEqual(Buffer.from(expected),Buffer.from(provided))}catch{return false}
}
async function handlePhaseBRequest(req,res,deps={}) {
 if(!setPhaseBCors(req,res,deps.allowedOrigins||ALLOWED_ORIGINS))return;
 const url=new URL(req.url,"http://localhost");
 if(url.pathname==="/api/auth/whatsapp/challenge"&&req.method==="POST"){
  if(!rateLimit("phase-b-auth:"+getClientKey(req)))return send(res,429,{error:"Demasiadas solicitudes de verificación"});
  try{
   const body=await readJsonRequest(req,4000);
   if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).some(k=>!["phone","consent"].includes(k))||body.consent!==true)
    return send(res,400,{error:"Se requiere teléfono y consentimiento explícito para enviar el código por WhatsApp"});
   const challenge=await createWebAuthChallenge(getPhaseBPool(deps),{phone:body.phone,phoneNumberId:WA_PHONE_ID});
   queueMicrotask(()=>runPhaseBWorker(deps).catch(error=>console.error("OTP outbox worker:",error.message)));
   return send(res,202,{challengeId:challenge.challengeId,delivery:"queued",expiresInSeconds:600});
  }catch(error){return send(res,error.statusCode||400,{error:error.statusCode?error.message:"No se pudo iniciar la verificación"})}
 }
 if(url.pathname==="/api/auth/whatsapp/verify"&&req.method==="POST"){
  try{
   const body=await readJsonRequest(req,4000);
   if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).some(k=>!["challengeId","phone","code"].includes(k)))
    return send(res,400,{error:"Solicitud de verificación no válida"});
   const verified=await verifyWebAuthChallenge(getPhaseBPool(deps),body);
   if(!verified)return send(res,401,{error:"Código incorrecto, caducado o agotado"});
   const secure=process.env.NODE_ENV==="test"?"":"; Secure";
   res.setHeader("Set-Cookie","almendras_session="+verified.token+"; HttpOnly; SameSite=None"+secure+"; Path=/; Max-Age=43200");
   return send(res,200,{ok:true,expiresInSeconds:43200});
  }catch(error){return send(res,error.statusCode||400,{error:error.statusCode?error.message:"No se pudo verificar la sesión"})}
 }
 if(url.pathname==="/api/auth/session"&&req.method==="GET"){
  try{
   const context=await resolveRequestIdentity(req,deps);
   return context?send(res,200,{authenticated:true}):send(res,401,{authenticated:false});
  }catch{return send(res,503,{error:"No se pudo validar la sesión"})}
 }
 if(url.pathname==="/api/orders"&&req.method==="GET"){
  try{
   const context=await resolveRequestIdentity(req,deps);
   if(!context)return send(res,401,{error:"Sesión verificada requerida"});
   const limit=Number(url.searchParams.get("limit")||20),offset=Number(url.searchParams.get("offset")||0);
   const orders=await listCustomerOrders({pool:getPhaseBPool(deps),context,pagination:{limit,offset}});
   return send(res,200,{orders});
  }catch(error){return send(res,error.statusCode||400,{error:error.message||"No se pudieron consultar los pedidos"})}
 }
 if(url.pathname==="/api/orders"&&req.method==="POST"){
  try{
   const context=await resolveRequestIdentity(req,deps);
   if(!context)return send(res,401,{error:"Sesión verificada requerida"});
   const body=await readJsonRequest(req,20000);
   const result=await createCustomerOrder({pool:getPhaseBPool(deps),input:body,context,requestKey:req.headers["idempotency-key"],phoneNumberId:WA_PHONE_ID});
   return send(res,result.replayed?200:201,{orderId:result.orderId,requestKey:result.requestKey,replayed:result.replayed,status:"pending_confirmation"});
  }catch(error){return send(res,error.statusCode||400,{error:error.message||"No se pudo registrar la solicitud de pedido",code:error.code})}
 }
 const orderPrefix="/api/orders/";
 if(url.pathname.startsWith(orderPrefix)&&req.method==="GET"){
  try{
   const context=await resolveRequestIdentity(req,deps);
   if(!context)return send(res,401,{error:"Sesión verificada requerida"});
   const orderId=url.pathname.slice(orderPrefix.length);
   if(!/^[0-9a-f-]{36}$/i.test(orderId))return send(res,400,{error:"Identificador de pedido no válido"});
   const order=await getCustomerOrder({pool:getPhaseBPool(deps),orderId,context});
   if(!order)return send(res,404,{error:"Pedido no encontrado"});
   return send(res,200,{order});
  }catch(error){return send(res,error.statusCode||400,{error:error.message||"No se pudo consultar el pedido"})}
 }
 if(url.pathname==="/internal/workers/phase-b"&&req.method==="POST"){
  const auth=String(req.headers.authorization||"");
  const provided=auth.startsWith("Bearer ")?auth.slice(7):"";
  if(!constantTimeTokenMatch(process.env.PHASE_B_WORKER_TOKEN,provided))return send(res,401,{error:"No autorizado"});
  try{return send(res,200,await runPhaseBWorker(deps))}
  catch(error){console.error("Fase B worker:",error.message);return send(res,503,{error:"Worker no disponible"})}
 }
 return send(res,404,{error:"Not found"});
}

function verifyWhatsAppSignature(raw,signature){
 if(!WA_APP_SECRET||!signature?.startsWith("sha256="))return false;
 const expected="sha256="+crypto.createHmac("sha256",WA_APP_SECRET).update(raw).digest("hex");
 try{return crypto.timingSafeEqual(Buffer.from(expected),Buffer.from(signature))}catch{return false}
}
async function sendWhatsApp(to,text){
 if(!WA_TOKEN||!WA_PHONE_ID||!WA_API_VERSION)throw new Error("WhatsApp no configurado");
 const url="https://graph.facebook.com/"+WA_API_VERSION+"/"+WA_PHONE_ID+"/messages";
 if(!/^\d{8,15}$/.test(String(to)))throw new Error("Número de WhatsApp de destino inválido");
 const response=await fetch(url,{method:"POST",signal:AbortSignal.timeout(15000),headers:{"Authorization":"Bearer "+WA_TOKEN,"Content-Type":"application/json"},body:JSON.stringify({messaging_product:"whatsapp",recipient_type:"individual",to,type:"text",text:{preview_url:false,body:text.slice(0,4096)}})});
 const data=await response.json();
 if(!response.ok)throw new Error(data.error?.message||"WhatsApp API error");
 return data;
}
async function processWhatsApp(payload){
 for(const entry of payload.entry||[])for(const change of entry.changes||[])for(const msg of change.value?.messages||[]){
  if(!msg.id||processedWebhookIds.has(msg.id))continue;
  processedWebhookIds.add(msg.id);if(processedWebhookIds.size>MAX_WEBHOOK_IDS)processedWebhookIds.delete(processedWebhookIds.values().next().value);
  if(msg.type!=="text"||!msg.from||!/^\d{8,15}$/.test(String(msg.from))||!msg.text?.body)continue;
  const from=String(msg.from),message=String(msg.text.body).trim().slice(0,2000),key="wa:"+from;if(!message)continue;
  const history=sessions.get(key)||[];
  try{
   const answer=await aiReply(history,message,"whatsapp");
   saveSession(key,[...history,{role:"user",content:message},{role:"assistant",content:answer}].slice(-MAX_HISTORY));
   await sendWhatsApp(from,answer);
  }catch(error){
   console.error("WhatsApp reply error:",error.message);
   try{await sendWhatsApp(from,"Ahora mismo no puedo consultar el asistente. Puedes ver el catálogo en https://jmlopez0211-web.github.io/almendras-de-malaga/ o escribirnos de nuevo más tarde.");}
   catch(deliveryError){processedWebhookIds.delete(msg.id);throw deliveryError}
  }
 }
}

async function checkDatabaseReadiness(poolFactory, expectedDatabase, kind) {
 const pool=poolFactory();
 const client=await pool.connect();
 try {
  const result=await client.query("SELECT current_database() AS database_name, current_setting('server_version_num')::int AS server_version_num");
  const database=result.rows[0].database_name;
  if(expectedDatabase&&database!==expectedDatabase)throw new Error("database_mismatch");
  const details={ok:true,postgresMajor:Math.floor(Number(result.rows[0].server_version_num)/10000)};
  if(expectedDatabase){
   const schema=await client.query(
    "SELECT to_regclass('public.orders') IS NOT NULL AS orders_table,"+
    "to_regclass('public.notification_outbox') IS NOT NULL AS outbox_table"
   );
   if(!schema.rows[0].orders_table||!schema.rows[0].outbox_table)throw new Error("staging_schema_not_ready");
   if(kind==="catalog"&&resolveCatalogSource()==="postgres"){
    const snapshot=await client.query("SELECT count(*)::int AS product_count FROM public.assistant_catalog_snapshot");
    if(snapshot.rows[0].product_count!==151)throw new Error("staging_catalog_not_ready");
    details.catalogProducts=snapshot.rows[0].product_count;
   }
  }
  return details;
 } finally { client.release(); }
}
async function handleReadiness(res,deps={}) {
 const expected=APP_ENV==="staging"?"almendras_test":null;
 const catalogFactory=deps.poolFactory||getPool;
 const orderFactory=deps.orderPoolFactory||deps.poolFactory||getOrderPool;
 const [catalog,orders]=await Promise.allSettled([
  checkDatabaseReadiness(catalogFactory,expected,"catalog"),
  checkDatabaseReadiness(orderFactory,expected,"orders")
 ]);
 const checks={
  api:true,
  catalogDatabase:catalog.status==="fulfilled"?catalog.value.ok:false,
  ordersDatabase:orders.status==="fulfilled"?orders.value.ok:false
 };
 const ok=checks.catalogDatabase&&checks.ordersDatabase;
 return send(res,ok?200:503,{
  ok,
  environment:APP_ENV,
  checks,
  databases: {
   catalog:catalog.status==="fulfilled"?{postgresMajor:catalog.value.postgresMajor,catalogProducts:catalog.value.catalogProducts??null}:null,
   orders:orders.status==="fulfilled"?{postgresMajor:orders.value.postgresMajor,orderSchemaReady:true}:null
  }
 });
}

async function handleRequest(req,res,deps={}){
 const url=new URL(req.url,"http://localhost");
 if(req.method==="GET"&&url.pathname==="/health")return send(res,200,{ok:true,service:"almendras-assistant",environment:APP_ENV,aiConfigured:Boolean(OPENAI_API_KEY),whatsappConfigured:Boolean(WA_TOKEN&&WA_PHONE_ID&&WA_VERIFY&&WA_APP_SECRET&&WA_API_VERSION)});
 if(req.method==="GET"&&url.pathname==="/health/ready"){try{return await handleReadiness(res,deps)}catch{return send(res,503,{ok:false,environment:APP_ENV,checks:{api:true,catalogDatabase:false,ordersDatabase:false}})}}
 if(url.pathname==="/api/chat"&&(req.method==="POST"||req.method==="OPTIONS"))return handleChat(req,res,deps);
  if(url.pathname.startsWith("/api/auth/")||url.pathname.startsWith("/api/orders")||url.pathname==="/internal/workers/phase-b")
   return handlePhaseBRequest(req,res,deps);
 if(url.pathname==="/webhook/whatsapp"&&req.method==="GET"){
  const mode=url.searchParams.get("hub.mode"),token=url.searchParams.get("hub.verify_token"),challenge=url.searchParams.get("hub.challenge");
  if(mode==="subscribe"&&WA_VERIFY&&token===WA_VERIFY)return send(res,200,challenge||"");
  return send(res,403,"Forbidden");
 }
 if(url.pathname==="/webhook/whatsapp"&&req.method==="POST"){
  try{
   const raw=await readBody(req,1024*1024);
   if(!verifyWhatsAppSignature(raw,req.headers["x-hub-signature-256"]))return send(res,401,{error:"Firma inválida"});
   const payload=parseJson(raw);
   if(!payload||typeof payload!=="object"||!Array.isArray(payload.entry))return send(res,400,{error:"Webhook inválido"});
   const persistWebhook=deps.persistWhatsAppWebhook || persistWhatsAppWebhook;
   const webhookPool=getPhaseBPool(deps);
   const persisted=await persistWebhook(webhookPool,payload);
   const persistStatuses=deps.persistWhatsAppStatuses||persistWhatsAppStatuses;
   const statuses=await persistStatuses(webhookPool,payload);
   // Preserve the minimal acknowledgement for empty envelopes and legacy counters when events were persisted.
   const acknowledgement={received:true};
   if(persisted.length){
    acknowledgement.persisted=persisted.filter(item=>item.inserted).length;
    acknowledgement.duplicates=persisted.filter(item=>!item.inserted).length;
   }
   if(statuses.length){
    acknowledgement.statusesPersisted=statuses.filter(item=>item.inserted).length;
    acknowledgement.statusesDuplicates=statuses.filter(item=>!item.inserted).length;
    acknowledgement.statusesMatched=statuses.filter(item=>item.matched).length;
   }
   send(res,200,acknowledgement);
   // The database event is committed before HTTP 200; post-ack work is retriable.
   const worker=deps.phaseBWorker || runPhaseBWorker;
   queueMicrotask(()=>worker(deps).catch(error=>console.error("WhatsApp durable worker:",error.message)));
   return;
  }catch(e){console.error("WhatsApp webhook persistence:",e.message);return send(res,e.statusCode||503,{error:e.statusCode?"Webhook inválido":"No se pudo persistir el webhook"})}
 }

 return send(res,404,{error:"Not found"});
}
export function createServer(deps={}){
 return http.createServer((req,res)=>{
 handleRequest(req,res,deps).catch(error=>{
  console.error("Request error:",error.message);
  if(!res.headersSent)send(res,error.statusCode||500,{error:error.statusCode===413?"Solicitud demasiado grande":"Error interno del servidor"});
  else if(!res.writableEnded)res.end();
 });
});
}

const isMainModule=process.argv[1]&&path.resolve(process.argv[1])===path.resolve(new URL(import.meta.url).pathname);
if(isMainModule){
 const server=createServer();
 server.requestTimeout=15000;
 server.headersTimeout=10000;
 server.keepAliveTimeout=5000;
 server.maxRequestsPerSocket=100;
 server.listen(PORT,"0.0.0.0",()=>console.log("Almendras Assistant listening on "+PORT));
}
