import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

test("el webhook verifica HMAC, persiste antes de ACK y sigue aislado del proveedor de catálogo web", async () => {
  const env = {
    CATALOG_SOURCE: "postgres",
    WHATSAPP_ACCESS_TOKEN: "test-token",
    WHATSAPP_PHONE_NUMBER_ID: "123456789",
    WHATSAPP_VERIFY_TOKEN: "verify",
    WHATSAPP_APP_SECRET: "secret",
    WHATSAPP_API_VERSION: "v23.0",
    OPENAI_API_KEY: "test-openai-key"
  };
  const previous = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  const { createServer } = await import("../server.js");
  let catalogLoads = 0;
  let persistCalled = false;
  let workerCalled = false;
  const server = createServer({
    allowedOrigins: new Set(["https://jmlopez0211-web.github.io"]),
    poolFactory: () => ({}),
    catalogLoader: async () => {
      catalogLoads++;
      throw new Error("WhatsApp no debe cargar el catálogo web");
    },
    persistWhatsAppWebhook: async (_pool, payload) => {
      persistCalled = true;
      assert.equal(payload.entry[0].changes[0].value.messages[0].id, "wamid-test-1");
      return [{ inserted: true }];
    },
    phaseBWorker: async () => {
      workerCalled = true;
      return { webhooks: { claimed: 0 }, outbox: { claimed: 0 } };
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const payload = JSON.stringify({
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: "123456789" },
            messages: [{ id: "wamid-test-1", from: "34600000000", type: "text", text: { body: "Hola" } }]
          }
        }]
      }]
    });
    const signature = "sha256=" + crypto.createHmac("sha256", "secret").update(payload).digest("hex");
    const base = "http://127.0.0.1:" + server.address().port;
    const rejected = await fetch(base + "/webhook/whatsapp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=invalid" },
      body: payload
    });
    assert.equal(rejected.status, 401);
    assert.equal(persistCalled, false);

    const accepted = await fetch(base + "/webhook/whatsapp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": signature },
      body: payload
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { received: true, persisted: 1, duplicates: 0 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(persistCalled, true);
    assert.equal(workerCalled, true);
    assert.equal(catalogLoads, 0);

    const anonymousList = await fetch(base + "/api/orders");
    assert.equal(anonymousList.status, 401, "Un visitante sin cookie no puede consultar pedidos");

    const anonymousCreate = await fetch(base + "/api/orders", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "origin": "https://jmlopez0211-web.github.io"
      },
      body: JSON.stringify({
        customerId: "00000000-0000-4000-8000-000000000001",
        items: [{ productId: "almendra-cruda-con-piel", quantity: 1, weightGramsPerUnit: 250 }]
      })
    });
    assert.equal(anonymousCreate.status, 401, "El backend debe exigir una sesión autenticada antes de leer el cuerpo del pedido");

    const missingOrigin = await fetch(base + "/api/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: [] })
    });
    assert.equal(missingOrigin.status, 403, "Las escrituras web deben incluir un origen permitido");
  } finally {
    await new Promise(resolve => server.close(resolve));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
