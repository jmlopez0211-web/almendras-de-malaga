import { createHash, randomUUID } from "node:crypto";

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
function toE164(value) {
  const digits=String(value||"");
  if(!/^[0-9]{8,15}$/.test(digits))throw new TypeError("El remitente Cloud API no tiene formato telefónico válido");
  return "+"+digits;
}
export async function persistWhatsAppWebhook(pool,payload) {
  if(!pool||typeof pool.connect!=="function")throw new TypeError("Se requiere un pool PostgreSQL");
  if(!payload||!Array.isArray(payload.entry))throw new TypeError("Webhook WhatsApp no válido");
  const persisted=[];
  for(const entry of payload.entry)for(const change of entry.changes||[]){
    const value=change.value||{},phoneNumberId=String(value.metadata?.phone_number_id||"");
    if(!/^[0-9]{5,30}$/.test(phoneNumberId))continue;
    for(const message of value.messages||[]){
      if(!message?.id||!message?.from)continue;
      const phoneE164=toE164(message.from);
      const messageType=["text","image","video","audio","document","sticker","location","contacts","interactive"].includes(message.type)?message.type:"unknown";
      const body=messageType==="text"?String(message.text?.body||"").slice(0,2000):"";
      const envelope={message_id:String(message.id),phone_e164:phoneE164,phone_number_id:phoneNumberId,message_type:messageType,body};
      const client=await pool.connect();
      try{
        const result=await client.query(
          "SELECT * FROM public.register_whatsapp_inbound($1,$2,$3,$4,$5,$6::jsonb,$7)",
          [phoneE164,phoneNumberId,String(message.id),messageType,body,JSON.stringify(envelope),sha256(JSON.stringify(envelope))]
        );
        if(result.rows[0])persisted.push(result.rows[0]);
      }finally{client.release();}
    }
  }
  return persisted;
}
export async function claimWhatsAppEvents(pool,workerId="wa-worker-"+randomUUID(),limit=20) {
  const result=await pool.query("SELECT * FROM public.claim_whatsapp_events($1,$2)",[workerId,limit]);
  return result.rows;
}
export async function finishWhatsAppEvent(pool,{eventId,workerId,outcome,error=null,delaySeconds=60}) {
  const result=await pool.query("SELECT public.finish_whatsapp_event($1::uuid,$2,$3,$4,$5) AS updated",[eventId,workerId,outcome,error,delaySeconds]);
  return Boolean(result.rows[0]?.updated);
}
export async function enqueueWhatsAppReply(pool,{eventId,conversationId,phoneNumberId,recipientE164,body}) {
  const result=await pool.query(
    "SELECT public.enqueue_whatsapp_reply($1::uuid,$2::uuid,$3,$4,$5) AS outbox_id",
    [eventId,conversationId,phoneNumberId,String(recipientE164).replace(/^\+/,""),body]
  );
  return result.rows[0]?.outbox_id;
}


function stableJson(value) {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export async function persistWhatsAppStatuses(pool, payload) {
  if (!pool) throw new TypeError("Se requiere un pool PostgreSQL");
  if (!payload || !Array.isArray(payload.entry)) throw new TypeError("Webhook WhatsApp no válido");
  const persisted = [];
  for (const entry of payload.entry) for (const change of entry.changes || []) {
    const value = change.value || {};
    const phoneNumberId = String(value.metadata?.phone_number_id || "");
    if (!/^[0-9]{5,30}$/.test(phoneNumberId)) continue;
    for (const status of value.statuses || []) {
      if (!status || typeof status !== "object") continue;
      const providerMessageId = String(status.id || "");
      const recipient = String(status.recipient_id || "");
      const state = String(status.status || "");
      const timestampNumber = Number(status.timestamp);
      if (!providerMessageId || !["sent","delivered","read","failed"].includes(state) ||
          !Number.isSafeInteger(timestampNumber) || timestampNumber <= 0) {
        throw new TypeError("Evento status de WhatsApp no válido");
      }
      if (!/^[1-9][0-9]{7,14}$/.test(recipient)) throw new TypeError("El recipient_id de Meta no tiene formato válido");
      const recipientDigits = recipient;
      const eventPayload = {
        id: providerMessageId,
        recipient_id: recipient,
        status: state,
        timestamp: String(status.timestamp),
        ...(Array.isArray(status.errors) ? { errors: status.errors } : {}),
        ...(status.conversation ? { conversation: status.conversation } : {}),
        ...(status.pricing ? { pricing: status.pricing } : {})
      };
      const payloadHash = sha256(phoneNumberId + "|" + stableJson(eventPayload));
      const timestamp = new Date(timestampNumber * 1000).toISOString();
      if (typeof pool.query !== "function") throw new TypeError("El pool PostgreSQL debe admitir query() para persistir statuses");
      const result = await pool.query(
        "SELECT * FROM public.record_whatsapp_delivery_status($1,$2,$3,$4,$5::timestamptz,$6,$7::jsonb)",
        [phoneNumberId, providerMessageId, recipientDigits, state, timestamp, payloadHash, JSON.stringify(eventPayload)]
      );
      if (result.rows[0]) persisted.push(result.rows[0]);
    }
  }
  return persisted;
}

export async function reconcileWhatsAppDeliveryStatuses(pool, limit = 100) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("Se requiere un pool PostgreSQL");
  const safeLimit = Number.isSafeInteger(limit) ? Math.min(500, Math.max(1, limit)) : 100;
  const result = await pool.query("SELECT public.reconcile_whatsapp_delivery_statuses($1)::int AS reconciled", [safeLimit]);
  return Number(result.rows[0]?.reconciled || 0);
}


const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function loadWhatsAppConversationHistory(pool, {
  conversationId, customerId, excludeMessageId = null, limit = 12
} = {}) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("Se requiere un pool PostgreSQL");
  if (!UUID_RE.test(String(conversationId || "")) || !UUID_RE.test(String(customerId || ""))) {
    throw new TypeError("Se requiere una conversación y un cliente válidos");
  }
  if (excludeMessageId !== null && !UUID_RE.test(String(excludeMessageId))) {
    throw new TypeError("El mensaje excluido no tiene un identificador válido");
  }
  const safeLimit = Number.isSafeInteger(limit) ? Math.min(50, Math.max(1, limit)) : 12;
  const result = await pool.query(
    "SELECT role,content FROM public.get_whatsapp_conversation_history($1::uuid,$2::uuid,$3::uuid,$4::int)",
    [conversationId, customerId, excludeMessageId, safeLimit]
  );
  return result.rows.map(row => ({ role: row.role, content: row.content }));
}
