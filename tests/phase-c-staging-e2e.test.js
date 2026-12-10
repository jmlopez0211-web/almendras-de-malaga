import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import pg from "pg";
import { persistWhatsAppStatuses, loadWhatsAppConversationHistory } from "../services/whatsappWebhookService.js";

const { Pool } = pg;
const databaseEnabled = Boolean(process.env.DATABASE_URL && process.env.ORDER_WRITER_DATABASE_URL);

test("E2E PostgreSQL: statuses Meta deduplicados, correlacionados y monotónicos", { skip: !databaseEnabled }, async () => {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const writer = new Pool({ connectionString: process.env.ORDER_WRITER_DATABASE_URL, max: 2 });
  const phone = "+346" + String(randomInt(10000000,100000000));
  const recipient = phone.replace(/^\+/,"");
  const phoneNumberId = "123456789012345";
  const providerMessageId = "wamid.phase-c." + randomUUID();
  const idempotencyKey = "phase-c-status:" + randomUUID();
  const dedupeKey = "phase-c-status-event:" + randomUUID();
  const payloadHash = createHash("sha256").update(dedupeKey).digest("hex");
  let customerId, conversationId, webhookEventId, messageId, outboxId;

  try {
    const database = await admin.query("SELECT current_database() AS name");
    assert.equal(database.rows[0].name,"almendras_test");

    const customer = await admin.query(
      "INSERT INTO public.customers(phone_e164) VALUES($1) RETURNING id",[phone]
    );
    customerId = customer.rows[0].id;

    const conversation = await admin.query(
      "INSERT INTO public.conversations(customer_id,channel,provider,provider_account_id,external_conversation_id) " +
      "VALUES($1,'whatsapp','whatsapp_cloud',$2,$3) RETURNING id",
      [customerId,phoneNumberId,recipient]
    );
    conversationId = conversation.rows[0].id;

    const webhook = await admin.query(
      "INSERT INTO public.webhook_events(provider,provider_account_id,dedupe_key,event_type,payload_hash,payload) " +
      "VALUES('whatsapp_cloud',$1,$2,'phase_c_status_test',$3,'{}'::jsonb) RETURNING id",
      [phoneNumberId,dedupeKey,payloadHash]
    );
    webhookEventId = webhook.rows[0].id;

    const message = await admin.query(
      "INSERT INTO public.messages(conversation_id,provider,provider_account_id,provider_message_id,idempotency_key," +
      "direction,message_type,body,metadata,delivery_status) " +
      "VALUES($1,'whatsapp_cloud',$2,$3,$4,'outbound','text','Prueba Fase C','{}'::jsonb,'reconciliation_required') RETURNING id",
      [conversationId,phoneNumberId,providerMessageId,idempotencyKey]
    );
    messageId = message.rows[0].id;

    const outbox = await admin.query(
      "INSERT INTO public.notification_outbox(aggregate_type,aggregate_id,webhook_event_id,message_id,recipient_e164,idempotency_key,payload,status) " +
      "VALUES('whatsapp_reply',$1,$1,$2,$3,$4,'{}'::jsonb,'reconciliation_required') RETURNING id",
      [webhookEventId,messageId,recipient,"phase-c-outbox:"+randomUUID()]
    );
    outboxId = outbox.rows[0].id;

    const timestamp = Math.floor(Date.now()/1000);
    const makePayload = (status,at) => ({
      entry:[{changes:[{value:{
        metadata:{phone_number_id:phoneNumberId},
        statuses:[{id:providerMessageId,recipient_id:recipient,status,timestamp:String(at)}]
      }}]}]
    });

    const delivered = await persistWhatsAppStatuses(writer,makePayload("delivered",timestamp));
    assert.equal(delivered.length,1);
    assert.equal(delivered[0].inserted,true);
    assert.equal(delivered[0].matched,true);

    const rowAfterDelivered = await admin.query(
      "SELECT m.delivery_status,o.status,o.provider_message_id " +
      "FROM public.messages m JOIN public.notification_outbox o ON o.message_id=m.id WHERE m.id=$1",
      [messageId]
    );
    assert.equal(rowAfterDelivered.rows[0].delivery_status,"delivered");
    assert.equal(rowAfterDelivered.rows[0].status,"sent");
    assert.equal(rowAfterDelivered.rows[0].provider_message_id,providerMessageId);

    const duplicate = await persistWhatsAppStatuses(writer,makePayload("delivered",timestamp));
    assert.equal(duplicate[0].inserted,false);
    const eventCount = await admin.query(
      "SELECT count(*)::int AS total FROM public.whatsapp_delivery_status_events WHERE provider_message_id=$1",
      [providerMessageId]
    );
    assert.equal(eventCount.rows[0].total,1);

    const olderSent = await persistWhatsAppStatuses(writer,makePayload("sent",timestamp-10));
    assert.equal(olderSent[0].inserted,true);
    const afterOlder = await admin.query(
      "SELECT delivery_status FROM public.messages WHERE id=$1",[messageId]
    );
    assert.equal(afterOlder.rows[0].delivery_status,"delivered","Un status antiguo no debe degradar delivered");

    const read = await persistWhatsAppStatuses(writer,makePayload("read",timestamp+10));
    assert.equal(read[0].matched,true);
    const afterRead = await admin.query(
      "SELECT delivery_status,read_at FROM public.messages WHERE id=$1",[messageId]
    );
    assert.equal(afterRead.rows[0].delivery_status,"read");
    assert.ok(afterRead.rows[0].read_at);
  } finally {
    if (providerMessageId) {
      await admin.query(
        "DELETE FROM public.whatsapp_delivery_status_events WHERE provider_account_id=$1 AND provider_message_id=$2",
        [phoneNumberId,providerMessageId]
      ).catch(()=>{});
    }
    if (outboxId) await admin.query("DELETE FROM public.notification_outbox WHERE id=$1",[outboxId]).catch(()=>{});
    if (messageId) await admin.query("DELETE FROM public.messages WHERE id=$1",[messageId]).catch(()=>{});
    if (webhookEventId) await admin.query("DELETE FROM public.webhook_events WHERE id=$1",[webhookEventId]).catch(()=>{});
    if (conversationId) await admin.query("DELETE FROM public.conversations WHERE id=$1",[conversationId]).catch(()=>{});
    if (customerId) await admin.query("DELETE FROM public.customers WHERE id=$1",[customerId]).catch(()=>{});
    await Promise.all([writer.end(),admin.end()]);
  }
});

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


test("E2E PostgreSQL: historial WhatsApp durable y aislado por cliente", { skip: !databaseEnabled }, async () => {
  const admin=new Pool({connectionString:process.env.DATABASE_URL,max:2});
  const writer=new Pool({connectionString:process.env.ORDER_WRITER_DATABASE_URL,max:2});
  const phone="+346"+String(randomInt(10000000,100000000));
  const phoneNumberId="123456789012345";
  let customerId,conversationId;
  try{
    const customer=await admin.query("INSERT INTO public.customers(phone_e164) VALUES($1) RETURNING id",[phone]);
    customerId=customer.rows[0].id;
    const conversation=await admin.query(
      "INSERT INTO public.conversations(customer_id,channel,provider,provider_account_id,external_conversation_id) VALUES($1,'whatsapp','whatsapp_cloud',$2,$3) RETURNING id",
      [customerId,phoneNumberId,phone.slice(1)]
    );
    conversationId=conversation.rows[0].id;
    await admin.query("INSERT INTO public.messages(conversation_id,provider,provider_account_id,direction,message_type,body,delivery_status,created_at) VALUES($1,'phase_c_test',$2,'inbound','text','Hola anterior','received',now()-interval '2 seconds'),($1,'phase_c_test',$2,'outbound','text','Respuesta anterior','sent',now()-interval '1 second'),($1,'phase_c_test',$2,'inbound','text','Mensaje actual','received',now())",[conversationId,phoneNumberId]);
    const current=await admin.query("SELECT id FROM public.messages WHERE conversation_id=$1 AND body='Mensaje actual'",[conversationId]);
    const history=await loadWhatsAppConversationHistory(writer,{conversationId,customerId,excludeMessageId:current.rows[0].id,limit:12});
    assert.deepEqual(history,[{role:"user",content:"Hola anterior"},{role:"assistant",content:"Respuesta anterior"}]);
    await assert.rejects(
      loadWhatsAppConversationHistory(writer,{conversationId,customerId:randomUUID(),limit:12}),
      error=>error.code==="42501"
    );
  }finally{
    if(conversationId)await admin.query("DELETE FROM public.conversations WHERE id=$1",[conversationId]).catch(()=>{});
    if(customerId)await admin.query("DELETE FROM public.customers WHERE id=$1",[customerId]).catch(()=>{});
    await Promise.all([writer.end(),admin.end()]);
  }
});
