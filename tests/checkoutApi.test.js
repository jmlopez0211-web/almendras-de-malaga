import test from "node:test";
import assert from "node:assert/strict";
import { createCheckoutApi } from "../js/checkoutApi.js";

function memoryStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key,value) => values.set(key,String(value)),
    removeItem: key => values.delete(key),
    values
  };
}

test("challenge y verify envían consentimiento, teléfono y credenciales de cookie", async () => {
  const calls = [];
  const api = createCheckoutApi({
    apiBase: "https://almendras-staging-api.onrender.com",
    storage: memoryStorage(),
    fetchImpl: async (url, options) => {
      calls.push({url,options});
      return new Response(JSON.stringify(url.endsWith("/challenge")
        ? { challengeId: "123e4567-e89b-42d3-a456-426614174000", delivery: "queued" }
        : { ok: true }), { status: 200 });
    }
  });
  await api.challenge("+34 600 000 000", { consent: true });
  await api.verify({
    challengeId: "123e4567-e89b-42d3-a456-426614174000",
    phone: "+34600000000",
    code: "123456"
  });
  assert.equal(calls[0].options.credentials, "include");
  assert.deepEqual(JSON.parse(calls[0].options.body), { phone: "+34600000000", consent: true });
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    challengeId: "123e4567-e89b-42d3-a456-426614174000",
    phone: "+34600000000",
    code: "123456"
  });
});

test("challenge rechaza la solicitud si no existe consentimiento explícito", async () => {
  const api = createCheckoutApi({
    apiBase: "https://almendras-staging-api.onrender.com",
    storage: memoryStorage(),
    fetchImpl: async () => { throw new Error("No debe llamar a la API"); }
  });
  await assert.rejects(api.challenge("+34600000000"), /consentimiento explícito/);
});

test("session devuelve estado no autenticado para HTTP 401", async () => {
  const api = createCheckoutApi({
    apiBase: "https://almendras-staging-api.onrender.com",
    storage: memoryStorage(),
    fetchImpl: async () => new Response(JSON.stringify({ authenticated: false }), { status: 401 })
  });
  assert.deepEqual(await api.session(), { authenticated: false });
});

test("el pedido solo transmite referencias, formato y observaciones; persiste la clave hasta éxito", async () => {
  const storage = memoryStorage();
  const calls = [];
  let failOnce = true;
  const api = createCheckoutApi({
    apiBase: "https://almendras-staging-api.onrender.com",
    storage,
    fetchImpl: async (url, options) => {
      calls.push({url,options});
      if (failOnce) {
        failOnce = false;
        throw new TypeError("network disconnected");
      }
      return new Response(JSON.stringify({
        orderId: "123e4567-e89b-42d3-a456-426614174001",
        requestKey: "web:test",
        replayed: true,
        status: "pending_confirmation"
      }), { status: 200 });
    }
  });
  const input = {
    items: [{ productId: "almendraCrudaPiel", quantity: 2, weightGramsPerUnit: 250 }],
    customerNote: "Entregar por la tarde"
  };
  await assert.rejects(api.createOrder(input), /network disconnected/);
  const retry = await api.createOrder(input);
  const sent = JSON.parse(calls[1].options.body);
  assert.deepEqual(sent, input);
  assert.equal("price" in sent.items[0], false);
  assert.equal("subtotal" in sent, false);
  assert.equal("customerId" in sent, false);
  assert.equal(calls[0].options.headers["Idempotency-Key"], calls[1].options.headers["Idempotency-Key"]);
  assert.equal(retry.status, "pending_confirmation");
  assert.equal(storage.getItem("almendras.checkout.pending.v1"), null);
});

test("un carrito diferente obtiene otra clave idempotente", async () => {
  const storage = memoryStorage();
  const keys = [];
  const api = createCheckoutApi({
    apiBase: "https://almendras-staging-api.onrender.com",
    storage,
    fetchImpl: async (_url, options) => {
      keys.push(options.headers["Idempotency-Key"]);
      return new Response(JSON.stringify({
        orderId: "123e4567-e89b-42d3-a456-426614174001",
        status: "pending_confirmation"
      }), { status: 201 });
    }
  });
  await api.createOrder({ items: [{ productId: "a", quantity: 1, weightGramsPerUnit: 100 }] });
  await api.createOrder({ items: [{ productId: "a", quantity: 2, weightGramsPerUnit: 100 }] });
  assert.notEqual(keys[0], keys[1]);
});

test("rechaza datos de identidad, importes y pedidos mal formados antes de llamar a la API", async () => {
  let calls = 0;
  const api = createCheckoutApi({
    apiBase: "https://almendras-staging-api.onrender.com",
    storage: memoryStorage(),
    fetchImpl: async () => { calls++; return new Response("{}", { status: 200 }); }
  });
  await assert.rejects(api.createOrder({
    customerId: "not-allowed",
    items: [{ productId: "a", quantity: 1, weightGramsPerUnit: 100 }]
  }), /campos no admitidos/);
  await assert.rejects(api.createOrder({
    items: [{ productId: "a", quantity: 1, weightGramsPerUnit: 100, price: 0.01 }]
  }), /campos no admitidos/);
  assert.equal(calls, 0);
});


test("listOrders consulta la lista paginada y conserva cookies", async () => {
  let call;
  const api=createCheckoutApi({apiBase:"https://almendras-staging-api.onrender.com",storage:memoryStorage(),fetchImpl:async(url,options)=>{
    call={url,options};
    return new Response(JSON.stringify({orders:[{id:"123e4567-e89b-42d3-a456-426614174001",status:"pending_confirmation",items:[]}]}),{status:200});
  }});
  const orders=await api.listOrders({limit:10,offset:20});
  assert.match(call.url,/\/api\/orders\?limit=10&offset=20$/);
  assert.equal(call.options.credentials,"include");
  assert.equal(orders.length,1);
});

test("getOrder consulta el detalle real y rechaza identificadores inválidos", async () => {
  const id="123e4567-e89b-42d3-a456-426614174001";let requested;
  const api=createCheckoutApi({apiBase:"https://almendras-staging-api.onrender.com",storage:memoryStorage(),fetchImpl:async url=>{
    requested=url;return new Response(JSON.stringify({order:{id,status:"pending_confirmation",items:[]}}),{status:200});
  }});
  const order=await api.getOrder(id);
  assert.equal(order.id,id);
  assert.ok(requested.endsWith("/api/orders/"+id));
  await assert.rejects(api.getOrder("not-a-uuid"),/Identificador de pedido/);
});
