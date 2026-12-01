import { createHash } from "node:crypto";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const E164_RE = /^\+[1-9][0-9]{7,14}$/;
const MONEY_RE = /^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,2})?$/;
const SHIPPING_STATES = new Set(["not_applicable", "provisional", "confirmed", "quote_required"]);

function assertClient(client) {
  if (!client || typeof client.query !== "function") {
    throw new TypeError("Se requiere un cliente PostgreSQL con query()");
  }
}

function optionalText(value, field, maxLength = 500) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new TypeError(field + " debe ser texto");
  const normalized = value.trim();
  if (!normalized) return null;
  if (normalized.length > maxLength) throw new RangeError(field + " supera " + maxLength + " caracteres");
  return normalized;
}

function normalizeMoney(value, field, nullable = false) {
  if (value === undefined || value === null || value === "") {
    if (nullable) return null;
    throw new TypeError(field + " es obligatorio");
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError(field + " debe expresarse como cadena decimal o entero seguro");
    value = String(value);
  }
  if (typeof value !== "string" || !MONEY_RE.test(value.trim())) {
    throw new TypeError(field + " debe ser un importe decimal no negativo con hasta dos decimales");
  }
  const parts = value.trim().split(".");
  return parts[0] + "." + (parts[1] ?? "").padEnd(2, "0");
}

function canonicalize(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError("El payload solo admite números enteros seguros; los importes deben ser cadenas decimales");
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError("El payload contiene un valor no serializable");
  }
  return Object.fromEntries(Object.keys(value).sort().map((key) => {
    if (value[key] === undefined) throw new TypeError("El campo " + key + " no puede ser undefined");
    return [key, canonicalize(value[key])];
  }));
}

function normalizeOrderInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("input debe ser un objeto");
  const requestKey = optionalText(input.requestKey, "requestKey", 200);
  if (!requestKey) throw new TypeError("requestKey es obligatorio");

  const customerInput = input.customer;
  if (!customerInput || typeof customerInput !== "object" || Array.isArray(customerInput)) {
    throw new TypeError("customer es obligatorio");
  }
  const customerId = optionalText(customerInput.customerId, "customer.customerId", 36);
  if (customerId && !UUID_RE.test(customerId)) throw new TypeError("customer.customerId no es un UUID válido");
  const phoneRaw = optionalText(customerInput.phoneE164, "customer.phoneE164", 32);
  const phoneE164 = phoneRaw ? phoneRaw.replace(/[\s()-]/g, "") : null;
  if (phoneE164 && !E164_RE.test(phoneE164)) throw new TypeError("customer.phoneE164 debe tener formato E.164");
  const email = optionalText(customerInput.email, "customer.email", 254);
  const displayName = optionalText(customerInput.displayName, "customer.displayName", 160);

  const orderInput = input.order ?? {};
  if (!orderInput || typeof orderInput !== "object" || Array.isArray(orderInput)) {
    throw new TypeError("order debe ser un objeto");
  }
  const currency = (optionalText(orderInput.currency, "order.currency", 3) ?? "EUR").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new TypeError("order.currency debe ser un código de tres letras");
  const shippingQuoteStatus = optionalText(orderInput.shippingQuoteStatus, "order.shippingQuoteStatus", 32) ?? "not_applicable";
  if (!SHIPPING_STATES.has(shippingQuoteStatus)) throw new TypeError("order.shippingQuoteStatus no es válido");
  const shippingAmount = shippingQuoteStatus === "not_applicable"
    && (orderInput.shippingAmount === undefined || orderInput.shippingAmount === null || orderInput.shippingAmount === "")
    ? "0.00"
    : normalizeMoney(orderInput.shippingAmount, "order.shippingAmount", shippingQuoteStatus === "quote_required");
  if (shippingQuoteStatus === "quote_required" && shippingAmount !== null) {
    throw new TypeError("order.shippingAmount debe ser NULL cuando requiere cotización");
  }
  const conversationId = optionalText(orderInput.conversationId, "order.conversationId", 36);
  const originatingMessageId = optionalText(orderInput.originatingMessageId, "order.originatingMessageId", 36);
  if (conversationId && !UUID_RE.test(conversationId)) throw new TypeError("order.conversationId no es un UUID válido");
  if (originatingMessageId && !UUID_RE.test(originatingMessageId)) throw new TypeError("order.originatingMessageId no es un UUID válido");
  const customerNote = optionalText(orderInput.customerNote, "order.customerNote", 2000);

  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 100) {
    throw new TypeError("items debe contener entre 1 y 100 líneas");
  }
  const items = input.items.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new TypeError("items[" + index + "] debe ser un objeto");
    }
    const productId = optionalText(item.productId, "items[" + index + "].productId", 160);
    if (!productId) throw new TypeError("items[" + index + "].productId es obligatorio");
    if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0 || item.quantity > 2147483647) {
      throw new TypeError("items[" + index + "].quantity debe ser un entero positivo de PostgreSQL");
    }
    const productVariantId = optionalText(item.productVariantId, "items[" + index + "].productVariantId", 36);
    if (productVariantId && !UUID_RE.test(productVariantId)) {
      throw new TypeError("items[" + index + "].productVariantId no es un UUID válido");
    }
    const weightGramsPerUnit = item.weightGramsPerUnit ?? null;
    if (weightGramsPerUnit !== null
        && (!Number.isSafeInteger(weightGramsPerUnit) || weightGramsPerUnit <= 0 || weightGramsPerUnit > 2147483647)) {
      throw new TypeError("items[" + index + "].weightGramsPerUnit debe ser un entero positivo de PostgreSQL o NULL");
    }
    const unitLabelSnapshot = optionalText(item.unitLabelSnapshot, "items[" + index + "].unitLabelSnapshot", 80);
    return { productId, productVariantId, quantity: item.quantity, weightGramsPerUnit, unitLabelSnapshot };
  });

  if (!customerId && !phoneE164 && !displayName && !email) {
    throw new TypeError("Se necesita un cliente existente o algún dato identificativo del cliente");
  }

  const payload = canonicalize({
    schemaVersion: 1,
    customer: { customerId, phoneE164, displayName, email: email?.toLowerCase() ?? null },
    order: { currency, shippingQuoteStatus, shippingAmount, conversationId, originatingMessageId, customerNote },
    items
  });
  return {
    requestKey,
    payload,
    customer: {
      id: payload.customer.customerId,
      phone_e164: payload.customer.phoneE164,
      display_name: payload.customer.displayName,
      email: payload.customer.email
    },
    order: {
      currency: payload.order.currency,
      shipping_quote_status: payload.order.shippingQuoteStatus,
      shipping_amount: payload.order.shippingAmount,
      conversation_id: payload.order.conversationId,
      originating_message_id: payload.order.originatingMessageId,
      customer_note: payload.order.customerNote
    },
    items: payload.items.map((item) => ({
      product_id: item.productId,
      product_variant_id: item.productVariantId,
      quantity: item.quantity,
      weight_grams_per_unit: item.weightGramsPerUnit,
      unit_label_snapshot: item.unitLabelSnapshot
    }))
  };
}

function normalizeAccessContext(accessContext) {
  const customerId = accessContext?.customerId;
  if (typeof customerId !== "string" || !UUID_RE.test(customerId)) {
    throw new TypeError("Se requiere accessContext.customerId validado por el servidor");
  }
  return customerId;
}

function mapOrderRow(row) {
  if (!row) return null;
  return { ...row.order_data, items: row.items_data ?? [] };
}

/**
 * Crea un pedido completo dentro de una única transacción.
 * El cliente PostgreSQL lo adquiere/libera el llamador; esta función gestiona BEGIN/COMMIT/ROLLBACK.
 */
export async function createOrder(client, input, options = {}) {
  assertClient(client);
  const normalized = normalizeOrderInput(input);
  const serializedPayload = JSON.stringify(normalized.payload);
  const payloadSha256 = createHash("sha256").update(serializedPayload, "utf8").digest("hex");
  let transactionOpen = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const result = await client.query(
      "SELECT order_id, customer_id, request_key, request_payload_sha256, replayed " +
      "FROM public.create_order_atomic($1, $2, $3::jsonb, $4::jsonb, $5::jsonb)",
      [normalized.requestKey, payloadSha256, JSON.stringify(normalized.customer),
        JSON.stringify(normalized.order), JSON.stringify(normalized.items)]
    );
    const row = result.rows[0];
    const created = {
      orderId: row.order_id,
      customerId: row.customer_id,
      requestKey: row.request_key,
      requestPayloadSha256: String(row.request_payload_sha256).trim(),
      replayed: row.replayed
    };
    // Only local database work belongs here: the callback runs before COMMIT so
    // order + outbox intent are atomic. Network delivery must happen afterwards.
    if (options.afterCreate !== undefined) {
      if (typeof options.afterCreate !== "function") {
        throw new TypeError("options.afterCreate debe ser una función");
      }
      await options.afterCreate(created, { client, payload: normalized.payload });
    }
    await client.query("COMMIT");
    transactionOpen = false;
    return created;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        error.rollbackError = rollbackError;
      }
    }
    if (error?.message === "IDEMPOTENCY_CONFLICT") {
      const conflict = new Error("La requestKey ya está asociada a un payload diferente", { cause: error });
      conflict.code = "IDEMPOTENCY_CONFLICT";
      throw conflict;
    }
    throw error;
  }
}

export async function findOrderById(client, orderId, accessContext) {
  assertClient(client);
  if (typeof orderId !== "string" || !UUID_RE.test(orderId)) throw new TypeError("orderId debe ser un UUID válido");
  const customerId = normalizeAccessContext(accessContext);
  const result = await client.query(
    "SELECT order_data, items_data FROM public.find_order_by_id($1::uuid, $2::uuid)",
    [orderId, customerId]
  );
  return mapOrderRow(result.rows[0]);
}

export async function findOrderByRequestKey(client, requestKey, accessContext) {
  assertClient(client);
  const normalizedKey = optionalText(requestKey, "requestKey", 200);
  if (!normalizedKey) throw new TypeError("requestKey es obligatorio");
  const customerId = normalizeAccessContext(accessContext);
  const result = await client.query(
    "SELECT order_data, items_data FROM public.find_order_by_request_key($1, $2::uuid)",
    [normalizedKey, customerId]
  );
  return mapOrderRow(result.rows[0]);
}

export async function listOrdersForCustomer(client, customerId, pagination = {}, accessContext) {
  assertClient(client);
  const authorizedCustomerId = normalizeAccessContext(accessContext);
  if (customerId !== authorizedCustomerId) {
    throw new Error("customerId solicitado no coincide con accessContext.customerId autorizado");
  }
  const limit = pagination.limit ?? 20;
  const offset = pagination.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("limit debe estar entre 1 y 100");
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000) throw new RangeError("offset debe estar entre 0 y 10000");
  const result = await client.query(
    "SELECT order_data, items_data FROM public.list_orders_for_customer($1::uuid, $2, $3)",
    [authorizedCustomerId, limit, offset]
  );
  return result.rows.map(mapOrderRow);
}
