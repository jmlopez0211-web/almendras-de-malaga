import test from "node:test";
import assert from "node:assert/strict";
import { processWhatsAppQueue } from "../services/whatsappQueueProcessor.js";

test("normaliza el teléfono E.164 para mantener una clave de conversación canónica", async () => {
  const saved = [];
  const event = {
    event_id: "123e4567-e89b-42d3-a456-426614174000",
    attempts: 1,
    payload: {
      message_type: "text",
      body: "Hola",
      phone_e164: "+34600000000",
      phone_number_id: "123456789012345",
      conversation_id: "123e4567-e89b-42d3-a456-426614174001",
      message_id: "wamid.staging.test"
    }
  };
  const pool = {
    async query(sql) {
      if (sql.includes("claim_whatsapp_events")) return { rows: [event] };
      if (sql.includes("enqueue_whatsapp_reply")) return { rows: [{ outbox_id: "outbox-test" }] };
      if (sql.includes("finish_whatsapp_event")) return { rows: [{ updated: true }] };
      throw new Error("Consulta inesperada del worker");
    }
  };
  const result = await processWhatsAppQueue({
    pool,
    aiReply: async () => ({ reply: "Respuesta de prueba" }),
    saveHistory: (key, message, reply) => saved.push({ key, message, reply })
  });
  assert.equal(result.processed[0].status, "processed");
  assert.equal(saved[0].key, "wa:34600000000");
  assert.equal(saved[0].message, "Hola");
});
