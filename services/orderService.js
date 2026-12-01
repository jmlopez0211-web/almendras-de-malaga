import { randomUUID } from "node:crypto";
import {
  createOrder,
  findOrderById,
  listOrdersForCustomer
} from "../db/orderRepository.js";
import { normalizeE164 } from "./customerIdentityService.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireVerifiedContext(context) {
  if (!context || context.verified !== true || !UUID_RE.test(String(context.customerId || ""))) {
    const error = new Error("Se requiere identidad de cliente verificada por el servidor");
    error.statusCode = 401;
    throw error;
  }
  return {
    customerId: context.customerId,
    phoneE164: normalizeE164(context.phoneE164),
    channel: context.channel
  };
}

function normalizeItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    throw new TypeError("items debe contener entre 1 y 50 líneas");
  }
  return items.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new TypeError("items[" + index + "] debe ser un objeto");
    }
    const allowed = ["productId", "productVariantId", "quantity", "weightGramsPerUnit", "unitLabelSnapshot"];
    if (Object.keys(item).some((key) => !allowed.includes(key))) {
      throw new TypeError("La línea " + index + " contiene campos no admitidos");
    }
    if (typeof item.productId !== "string" || !item.productId.trim() || item.productId.length > 160) {
      throw new TypeError("productId inválido en la línea " + index);
    }
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100) {
      throw new TypeError("quantity inválida en la línea " + index);
    }
    const grams = item.weightGramsPerUnit ?? null;
    if (grams !== null && (!Number.isSafeInteger(grams) || grams < 1 || grams > 500000)) {
      throw new TypeError("weightGramsPerUnit inválido en la línea " + index);
    }
    return {
      productId: item.productId.trim(),
      productVariantId: item.productVariantId ?? null,
      quantity: item.quantity,
      weightGramsPerUnit: grams,
      unitLabelSnapshot: item.unitLabelSnapshot ?? (grams === null ? "ud" : "g")
    };
  });
}

function requireRequestKey(value) {
  if (typeof value !== "string" || value.trim().length < 8 || value.trim().length > 200) {
    throw new TypeError("Se requiere una cabecera Idempotency-Key de 8 a 200 caracteres");
  }
  return value.trim();
}

export async function createCustomerOrder({
  pool,
  input,
  context,
  requestKey,
  phoneNumberId,
  originatingMessageId = null,
  conversationId = null
}) {
  const identity = requireVerifiedContext(context);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("El pedido debe ser un objeto");
  if (Object.hasOwn(input, "customerId") || Object.hasOwn(input, "customer") ||
      Object.hasOwn(input, "requestPayloadSha256") || Object.hasOwn(input, "payloadSha256")) {
    throw new TypeError("La identidad y la huella no se aceptan desde el cliente");
  }
  const allowed = ["items", "customerNote"];
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new TypeError("El pedido contiene campos no admitidos");
  }
  const normalizedRequestKey = requireRequestKey(requestKey);
  const items = normalizeItems(input.items);
  if (typeof phoneNumberId !== "string" || !/^\d{5,30}$/.test(phoneNumberId)) {
    throw new Error("WhatsApp Cloud API no está configurado para la notificación de pedidos");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let resolvedConversationId = conversationId;
    if (!resolvedConversationId) {
      const result = await client.query(
        "SELECT public.ensure_whatsapp_conversation($1::uuid,$2,$3) AS conversation_id",
        [identity.customerId, identity.phoneE164, phoneNumberId]
      );
      resolvedConversationId = result.rows[0].conversation_id;
    }

    const orderInput = {
      requestKey: normalizedRequestKey,
      customer: { customerId: identity.customerId },
      order: {
        currency: "EUR",
        shippingQuoteStatus: "quote_required",
        shippingAmount: null,
        customerNote: typeof input.customerNote === "string" ? input.customerNote.trim().slice(0, 2000) : null,
        conversationId: resolvedConversationId,
        originatingMessageId
      },
      items
    };

    // createOrder owns the transaction boundary. Use a dedicated client
    // connection and release it after its internal COMMIT/ROLLBACK.
    await client.query("ROLLBACK");
    const result = await createOrder(client, orderInput, {
      afterCreate: async (created, { client: transactionClient }) => {
        const body = "Hemos recibido tu solicitud de pedido " + created.orderId +
          ". Está pendiente de revisión y confirmación por el comercio. Este mensaje no confirma una compra ni reserva existencias.";
        await transactionClient.query(
          "SELECT public.enqueue_order_notification($1::uuid,$2::uuid,$3,$4,$5)",
          [created.orderId, resolvedConversationId, phoneNumberId, identity.phoneE164.replace(/^\+/, ""), body]
        );
      }
    });
    return result;
  } finally {
    client.release();
  }
}

export async function getCustomerOrder({ pool, orderId, context }) {
  const identity = requireVerifiedContext(context);
  const client = await pool.connect();
  try {
    return await findOrderById(client, orderId, { customerId: identity.customerId });
  } finally {
    client.release();
  }
}

export async function listCustomerOrders({ pool, context, pagination = {} }) {
  const identity = requireVerifiedContext(context);
  const client = await pool.connect();
  try {
    // Official four-argument signature: client, customerId, pagination, accessContext.
    return await listOrdersForCustomer(
      client,
      identity.customerId,
      pagination,
      { customerId: identity.customerId }
    );
  } finally {
    client.release();
  }
}

export function createInternalRequestKey(prefix = "web") {
  return prefix + ":" + randomUUID();
}
