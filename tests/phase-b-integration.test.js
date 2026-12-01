import test from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import pg from "pg";
import {
  createWebAuthChallenge,
  resolveWebSession,
  verifyWebAuthChallenge
} from "../services/customerIdentityService.js";
import { createCustomerOrder, getCustomerOrder, listCustomerOrders } from "../services/orderService.js";
import { dispatchNotificationOutbox } from "../services/outboxService.js";
import { persistWhatsAppWebhook } from "../services/whatsappWebhookService.js";
import { processWhatsAppQueue } from "../services/whatsappQueueProcessor.js";

const { Pool } = pg;
const enabled = Boolean(process.env.DATABASE_URL && process.env.ORDER_WRITER_DATABASE_URL);

function testPhone() {
  return "+346" + String(randomInt(10000000, 100000000));
}
async function createVerifiedIdentity(pool, phone) {
  const challenge = await createWebAuthChallenge(pool, {
    phone,
    phoneNumberId: "123456789012345",
    codeGenerator: () => "123456"
  });
  const verified = await verifyWebAuthChallenge(pool, {
    challengeId: challenge.challengeId,
    phone,
    code: "123456"
  });
  assert.ok(verified);
  const context = await resolveWebSession(pool, verified.token);
  assert.ok(context);
  assert.equal(context.customerId, verified.customerId);
  assert.equal(context.verified, true);
  return context;
}

test("Fase B: identidad, pedidos multicanal, deduplicación y outbox", { skip: !enabled }, async (t) => {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  const writer = new Pool({ connectionString: process.env.ORDER_WRITER_DATABASE_URL });
  try {
    const database = await admin.query("SELECT current_database() AS name");
    assert.equal(database.rows[0].name, "almendras_test", "La suite solo puede ejecutarse en almendras_test");
    const role = await writer.query("SELECT current_database() AS db,current_user AS role");
    assert.equal(role.rows[0].db, "almendras_test");
    assert.equal(role.rows[0].role, "almendras_order_writer");

    const productResult = await admin.query(
      "SELECT product_id FROM public.products " +
      "WHERE active AND default_sale_mode='weight' AND price_per_kg IS NOT NULL " +
      "ORDER BY product_id LIMIT 1"
    );
    assert.equal(productResult.rowCount, 1, "Se requiere un producto de catálogo importado para probar pedidos");
    const productId = productResult.rows[0].product_id;

    await t.test("web: OTP verificado, sesión server-side, rechazo de customerId cliente e idempotencia", async () => {
      const context = await createVerifiedIdentity(writer, testPhone());
      await assert.rejects(
        createCustomerOrder({
          pool: writer,
          context,
          requestKey: "phase-b:web:reject:" + randomUUID(),
          phoneNumberId: "123456789012345",
          input: { customerId: randomUUID(), items: [{ productId, quantity: 1, weightGramsPerUnit: 250 }] }
        }),
        /identidad y la huella no se aceptan desde el cliente/
      );
      const requestKey = "phase-b:web:" + randomUUID();
      const input = { items: [{ productId, quantity: 2, weightGramsPerUnit: 250 }] };
      const first = await createCustomerOrder({
        pool: writer, input, context, requestKey, phoneNumberId: "123456789012345"
      });
      const replay = await createCustomerOrder({
        pool: writer, input, context, requestKey, phoneNumberId: "123456789012345"
      });
      assert.equal(first.replayed, false);
      assert.equal(replay.replayed, true);
      assert.equal(first.orderId, replay.orderId);
      assert.match(first.requestPayloadSha256, /^[0-9a-f]{64}$/);
      const outbox = await admin.query(
        "SELECT count(*)::int AS n FROM public.notification_outbox WHERE order_id=$1::uuid",
        [first.orderId]
      );
      assert.equal(outbox.rows[0].n, 1, "Pedido y una sola intención outbox deben persistir");
      const listed = await listCustomerOrders({
        pool: writer, context, pagination: { limit: 20, offset: 0 }
      });
      assert.ok(listed.some(order => order.id === first.orderId));
      const other = await createVerifiedIdentity(writer, testPhone());
      assert.equal(await getCustomerOrder({ pool: writer, orderId: first.orderId, context: other }), null);
      const otherOrders = await listCustomerOrders({
        pool: writer, context: other, pagination: { limit: 20, offset: 0 }
      });
      assert.ok(!otherOrders.some(order => order.id === first.orderId));
    });

    await t.test("WhatsApp: msg.from verificado, webhook persistente, replay y creación de pedido", async () => {
      const phone = testPhone();
      const providerMessageId = "wamid-test-" + randomUUID();
      const body = "PEDIDO: " + JSON.stringify({
        items: [{ productId, quantity: 1, weightGramsPerUnit: 175 }]
      });
      const payload = {
        entry: [{
          changes: [{
            value: {
              metadata: { phone_number_id: "123456789012345" },
              messages: [{
                id: providerMessageId,
                from: phone.replace(/^\+/, ""),
                type: "text",
                text: { body }
              }]
            }
          }]
        }]
      };
      const first = await persistWhatsAppWebhook(writer, payload);
      const repeated = await persistWhatsAppWebhook(writer, payload);
      assert.equal(first.length, 1);
      assert.equal(first[0].inserted, true);
      assert.equal(repeated.length, 1);
      assert.equal(repeated[0].inserted, false);
      assert.equal(first[0].event_id, repeated[0].event_id);

      const processed = await processWhatsAppQueue({
        pool: writer,
        workerId: "phase-b-test-" + randomUUID(),
        createOrder: args => createCustomerOrder({
          pool: writer,
          input: args.input,
          context: args.context,
          requestKey: args.requestKey,
          phoneNumberId: "123456789012345",
          originatingMessageId: args.originatingMessageId,
          conversationId: args.conversationId
        }),
        aiReply: async () => { throw new Error("Un pedido estructurado no debe invocar IA"); },
        phoneNumberId: "123456789012345"
      });
      assert.equal(processed.claimed, 1);
      assert.equal(processed.processed[0].status, "processed");
      const event = await admin.query(
        "SELECT status,payload->>'customer_id' AS customer_id FROM public.webhook_events WHERE id=$1::uuid",
        [first[0].event_id]
      );
      assert.equal(event.rows[0].status, "processed");
      assert.ok(event.rows[0].customer_id);
      const order = await admin.query(
        "SELECT id,customer_id FROM public.orders WHERE request_key=$1",
        ["whatsapp:" + first[0].message_id]
      );
      assert.equal(order.rowCount, 1);
      const orderOutbox = await admin.query(
        "SELECT count(*)::int AS n FROM public.notification_outbox WHERE order_id=$1::uuid",
        [order.rows[0].id]
      );
      assert.equal(orderOutbox.rows[0].n, 1);
    });

    await t.test("outbox: fallo simulado Graph API no borra el pedido ni lo duplica", async () => {
      const before = await admin.query("SELECT count(*)::int AS n FROM public.orders");
      let graphCalls = 0;
      const result = await dispatchNotificationOutbox({
        pool: writer,
        accessToken: "mock-token",
        phoneNumberId: "123456789012345",
        apiVersion: "v23.0",
        workerId: "phase-b-outbox-test-" + randomUUID(),
        fetchImpl: async (url, options) => {
          graphCalls++;
          assert.match(String(url), /^https:\/\/graph\.facebook\.com\//);
          assert.equal(options.method, "POST");
          return new Response(JSON.stringify({ error: { message: "Graph mock unavailable" } }), { status: 503 });
        }
      });
      assert.ok(graphCalls > 0);
      assert.equal(result.claimed, graphCalls);
      assert.ok(result.results.every(item => item.status === "reconciliation_required"));
      const after = await admin.query("SELECT count(*)::int AS n FROM public.orders");
      assert.equal(after.rows[0].n, before.rows[0].n, "Un fallo de notificación no debe crear/eliminar pedidos");
      const orderMessages = await admin.query(
        "SELECT count(*)::int AS n FROM public.notification_outbox " +
        "WHERE aggregate_type='order' AND status='reconciliation_required'"
      );
      assert.ok(orderMessages.rows[0].n >= 2, "Las notificaciones de pedido deben quedar registradas para conciliación");
    });
  } finally {
    await Promise.all([writer.end(), admin.end()]);
  }
});
