import { randomUUID } from "node:crypto";
import { claimWhatsAppEvents, enqueueWhatsAppReply, finishWhatsAppEvent } from "./whatsappWebhookService.js";

function parseStructuredOrder(body) {
  const match = /^PEDIDO:\\s*(\\{[\\s\\S]+\\})$/i.exec(String(body || "").trim());
  if (!match) return null;
  let parsed;
  try { parsed = JSON.parse(match[1]); }
  catch { throw new Error('Formato PEDIDO inválido. Envía PEDIDO: {"items":[{"productId":"ID","weightGramsPerUnit":250,"quantity":1}]}'); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      Object.keys(parsed).some((key) => key !== "items" && key !== "customerNote") ||
      !Array.isArray(parsed.items) || parsed.items.length < 1) {
    throw new Error('Formato PEDIDO inválido. Se requiere un objeto con "items".');
  }
  return parsed;
}

export async function processWhatsAppQueue({
  pool,
  workerId = "wa-processor-" + randomUUID(),
  limit = 20,
  aiReply,
  createOrder,
  getHistory = () => [],
  saveHistory = () => {},
  phoneNumberId
}) {
  const events = await claimWhatsAppEvents(pool, workerId, limit);
  const processed = [];
  for (const event of events) {
    const data = event.payload || {};
    try {
      if (data.message_type !== "text" || !data.body) {
        await enqueueWhatsAppReply(pool, {
          eventId: event.event_id,
          conversationId: data.conversation_id,
          phoneNumberId: data.phone_number_id,
          recipientE164: data.phone_e164,
          body: "Por ahora solo puedo atender mensajes de texto. Puedes escribirnos de nuevo con tu consulta."
        });
      } else {
        const orderInput = parseStructuredOrder(data.body);
        if (orderInput) {
          if (typeof createOrder !== "function") throw new Error("El servicio de pedidos no está disponible");
          await createOrder({
            input: orderInput,
            context: {
              customerId: data.customer_id,
              phoneE164: data.phone_e164,
              channel: "whatsapp",
              verified: true,
              verifiedBy: "cloud_api_signed_webhook"
            },
            requestKey: "whatsapp:" + data.message_id,
            originatingMessageId: data.message_id,
            conversationId: data.conversation_id
          });
        } else {
          if (typeof aiReply !== "function") throw new Error("El asistente de WhatsApp no está disponible");
          const key = "wa:" + data.phone_e164.replace(/^\\+/, "");
          const history = getHistory(key);
          const answer = await aiReply(history, String(data.body).trim().slice(0, 2000), "whatsapp");
          saveHistory(key, answer.reply);
          await enqueueWhatsAppReply(pool, {
            eventId: event.event_id,
            conversationId: data.conversation_id,
            phoneNumberId: data.phone_number_id || phoneNumberId,
            recipientE164: data.phone_e164,
            body: answer.reply
          });
        }
      }
      await finishWhatsAppEvent(pool, {
        eventId: event.event_id, workerId, outcome: "processed"
      });
      processed.push({ eventId: event.event_id, status: "processed" });
    } catch (error) {
      const outcome = Number(event.attempts) >= 8 ? "dead" : "retry";
      await finishWhatsAppEvent(pool, {
        eventId: event.event_id,
        workerId,
        outcome,
        error: error.message || "Error procesando mensaje",
        delaySeconds: Math.min(3600, 15 * (2 ** Math.min(Number(event.attempts) || 1, 8)))
      });
      processed.push({ eventId: event.event_id, status: outcome, error: error.message });
    }
  }
  return { claimed: events.length, processed };
}
