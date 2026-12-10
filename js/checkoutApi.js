const CHECKOUT_KEY = "almendras.checkout.pending.v1";

function normalizePhone(value) {
  const phone = String(value || "").trim().replace(/[\s()-]/g, "");
  if (!/^\+[1-9][0-9]{7,14}$/.test(phone)) throw new TypeError("Introduce un teléfono válido con prefijo internacional, por ejemplo +34");
  return phone;
}

function safeBase(value) {
  const url = new URL(String(value || ""));
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new TypeError("La URL de la API no es válida");
  }
  return url.origin.replace(/\/$/, "");
}

function requestKey() {
  if (globalThis.crypto?.randomUUID) return "web:" + globalThis.crypto.randomUUID();
  return "web:" + Date.now().toString(36) + ":" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function normalizeOrderPayload(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("El pedido debe ser un objeto");
  if (Object.keys(input).some(key => !["items","customerNote"].includes(key))) throw new TypeError("El pedido contiene campos no admitidos");
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 50) throw new TypeError("El pedido debe contener entre 1 y 50 líneas");
  const items = input.items.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new TypeError("Línea de pedido no válida");
    if (Object.keys(item).some(key => !["productId","productVariantId","quantity","weightGramsPerUnit"].includes(key))) {
      throw new TypeError("La línea " + index + " contiene campos no admitidos");
    }
    if (typeof item.productId !== "string" || !item.productId.trim() || item.productId.length > 160) throw new TypeError("Referencia de producto no válida");
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100) throw new TypeError("Cantidad no válida");
    const line = { productId: item.productId.trim(), quantity: item.quantity };
    if (item.productVariantId !== undefined && item.productVariantId !== null && item.productVariantId !== "") {
      if (typeof item.productVariantId !== "string" || item.productVariantId.length > 36) throw new TypeError("Variante no válida");
      line.productVariantId = item.productVariantId;
    }
    if (item.weightGramsPerUnit !== undefined && item.weightGramsPerUnit !== null) {
      if (!Number.isSafeInteger(item.weightGramsPerUnit) || item.weightGramsPerUnit < 1 || item.weightGramsPerUnit > 500000) {
        throw new TypeError("Peso por unidad no válido");
      }
      line.weightGramsPerUnit = item.weightGramsPerUnit;
    }
    if (!line.productVariantId && !Number.isSafeInteger(line.weightGramsPerUnit)) {
      throw new TypeError("Cada línea debe indicar peso o una variante real");
    }
    return line;
  });
  const note = input.customerNote == null ? "" : String(input.customerNote);
  if (note.length > 2000) throw new TypeError("Las observaciones superan el límite permitido");
  return { items, customerNote: note.trim() || null };
}

export function createCheckoutApi({
  apiBase,
  fetchImpl = globalThis.fetch,
  storage = globalThis.localStorage
} = {}) {
  const base = safeBase(apiBase);
  if (typeof fetchImpl !== "function") throw new TypeError("fetch no está disponible");

  async function send(path, { method = "GET", body, headers = {} } = {}) {
    const response = await fetchImpl(base + path, {
      method,
      credentials: "include",
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(data?.error || "No se pudo completar la operación");
      error.status = response.status;
      error.code = data?.code;
      throw error;
    }
    return data;
  }

  function getPendingKey(payload) {
    const fingerprint = canonical(payload);
    try {
      const saved = JSON.parse(storage?.getItem(CHECKOUT_KEY) || "null");
      if (saved?.fingerprint === fingerprint && typeof saved.key === "string") return saved.key;
    } catch {}
    const key = requestKey();
    try { storage?.setItem(CHECKOUT_KEY, JSON.stringify({ key, fingerprint, createdAt: Date.now() })); } catch {}
    return key;
  }

  function clearPendingKey() {
    try { storage?.removeItem(CHECKOUT_KEY); } catch {}
  }

  return Object.freeze({
    async challenge(phone, { consent } = {}) {
      if (consent !== true) throw new TypeError("Se requiere consentimiento explícito para solicitar el código");
      return send("/api/auth/whatsapp/challenge", {
        method: "POST",
        body: { phone: normalizePhone(phone), consent: true }
      });
    },
    async verify({ challengeId, phone, code }) {
      if (typeof challengeId !== "string" || !/^[0-9a-f-]{36}$/i.test(challengeId)) throw new TypeError("Código de verificación no válido");
      if (typeof code !== "string" || !/^\d{6}$/.test(code)) throw new TypeError("El código debe contener seis cifras");
      return send("/api/auth/whatsapp/verify", {
        method: "POST",
        body: { challengeId, phone: normalizePhone(phone), code }
      });
    },
    async session() {
      try { return await send("/api/auth/session"); }
      catch (error) {
        if (error.status === 401) return { authenticated: false };
        throw error;
      }
    },
    async listOrders({ limit = 20, offset = 0 } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("limit debe estar entre 1 y 100");
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000) throw new RangeError("offset debe estar entre 0 y 10000");
      const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
      const result = await send("/api/orders?" + query.toString());
      if (!Array.isArray(result?.orders)) throw new Error("La API no devolvió una lista válida de pedidos");
      return result.orders;
    },
    async getOrder(orderId) {
      if (typeof orderId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
        throw new TypeError("Identificador de pedido no válido");
      }
      const result = await send("/api/orders/" + encodeURIComponent(orderId));
      if (!result?.order || result.order.id !== orderId) throw new Error("La API no devolvió el pedido solicitado");
      return result.order;
    },
    async createOrder(input) {
      const payload = normalizeOrderPayload(input);
      const key = getPendingKey(payload);
      const result = await send("/api/orders", {
        method: "POST",
        body: payload,
        headers: { "Idempotency-Key": key }
      });
      if (typeof result?.orderId !== "string" || result.status !== "pending_confirmation") {
        throw new Error("La API no devolvió una confirmación válida del pedido");
      }
      clearPendingKey();
      return { ...result, idempotencyKey: key };
    }
  });
}

if (typeof window !== "undefined") {
  const apiUrl = window.ALMENDRAS_ASSISTANT_API || "";
  if (apiUrl) {
    window.almendrasCheckoutApi = createCheckoutApi({ apiBase: apiUrl });
    window.dispatchEvent(new Event("almendras:checkout-api-ready"));
  }
}
