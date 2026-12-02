import test from "node:test";
import assert from "node:assert/strict";
import { enqueueWhatsAppReply, persistWhatsAppStatuses, reconcileWhatsAppDeliveryStatuses } from "../services/whatsappWebhookService.js";

function fakePool(rows = [{ event_id: "event-1", inserted: true, matched: false }]) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: rows.length ? [rows.shift()] : [] };
    }
  };
}
const payload = (status = "delivered") => ({
  entry: [{
    changes: [{
      value: {
        metadata: { phone_number_id: "123456789012345" },
        statuses: [{
          id: "wamid.staging.001",
          recipient_id: "34600000000",
          status,
          timestamp: "1796200000"
        }]
      }
    }]
  }]
});

test("persiste un status Meta con clave determinista y parámetros separados", async () => {
  const pool = fakePool();
  const result = await persistWhatsAppStatuses(pool, payload());
  assert.equal(result.length, 1);
  assert.equal(pool.calls.length, 1);
  assert.match(pool.calls[0].sql, /record_whatsapp_delivery_status/);
  assert.equal(pool.calls[0].params[0], "123456789012345");
  assert.equal(pool.calls[0].params[1], "wamid.staging.001");
  assert.equal(pool.calls[0].params[2], "34600000000");
  assert.equal(pool.calls[0].params[3], "delivered");
  assert.match(pool.calls[0].params[5], /^[0-9a-f]{64}$/);
});

test("el estado repetido conserva la deduplicación del proveedor", async () => {
  const firstPool = fakePool();
  await persistWhatsAppStatuses(firstPool, payload("read"));
  const secondPool = fakePool();
  await persistWhatsAppStatuses(secondPool, payload("read"));
  assert.equal(firstPool.calls[0].params[5], secondPool.calls[0].params[5]);
});

test("rechaza estados y timestamps no admitidos", async () => {
  const pool = fakePool();
  await assert.rejects(persistWhatsAppStatuses(pool, payload("queued")), /status/);
  const invalid = payload();
  invalid.entry[0].changes[0].value.statuses[0].timestamp = "not-a-timestamp";
  await assert.rejects(persistWhatsAppStatuses(pool, invalid), /status/);
});

test("ignora changes sin metadata de número de staging", async () => {
  const pool = fakePool();
  const input = payload();
  delete input.entry[0].changes[0].value.metadata;
  assert.deepEqual(await persistWhatsAppStatuses(pool, input), []);
  assert.equal(pool.calls.length, 0);
});

test("concilia estados no asociados a un mensaje todavía", async () => {
  const pool = fakePool([{ reconciled: 2 }]);
  assert.equal(await reconcileWhatsAppDeliveryStatuses(pool, 20), 2);
  assert.match(pool.calls[0].sql, /reconcile_whatsapp_delivery_statuses/);
  assert.deepEqual(pool.calls[0].params, [20]);
});

test("encola respuestas salientes con destinatario en dígitos sin prefijo", async () => {
  const pool = fakePool([{ outbox_id: "outbox-1" }]);
  await enqueueWhatsAppReply(pool, {
    eventId: "123e4567-e89b-42d3-a456-426614174000",
    conversationId: "123e4567-e89b-42d3-a456-426614174001",
    phoneNumberId: "123456789012345",
    recipientE164: "+34600000000",
    body: "Respuesta de prueba"
  });
  assert.equal(pool.calls[0].params[3], "34600000000");
});
