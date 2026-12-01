import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import pg from "pg";
import {
  createOrder,
  findOrderById,
  findOrderByRequestKey,
  listOrdersForCustomer
} from "../db/orderRepository.js";

const { Pool } = pg;
const adminUrl = process.env.DATABASE_URL;
const writerUrl = process.env.ORDER_WRITER_DATABASE_URL;
const adminPool = adminUrl ? new Pool({ connectionString: adminUrl, max: 4 }) : null;
const writerPool = writerUrl ? new Pool({ connectionString: writerUrl, max: 6 }) : null;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let weightProduct;

function newPhone() {
  return "+34" + randomInt(100000000, 999999999);
}

function inputFor(requestKey, overrides = {}) {
  const customer = overrides.customer ?? {
    phoneE164: newPhone(),
    displayName: "Cliente de prueba " + randomUUID().slice(0, 8),
    email: null
  };
  const order = {
    currency: "EUR",
    shippingQuoteStatus: "not_applicable",
    shippingAmount: "0.00",
    ...overrides.order
  };
  const defaultItem = {
    productId: weightProduct.product_id,
    quantity: 1,
    weightGramsPerUnit: 175,
    unitLabelSnapshot: "g"
  };
  return {
    requestKey,
    customer,
    order,
    items: overrides.items ?? [defaultItem]
  };
}

async function withWriter(callback) {
  const client = await writerPool.connect();
  try {
    return await callback(client);
  } finally {
    client.release();
  }
}

async function countsForRequest(requestKey) {
  const result = await adminPool.query(
    "SELECT " +
    "(SELECT count(*)::int FROM public.orders WHERE request_key=$1) AS orders, " +
    "(SELECT count(*)::int FROM public.order_items i JOIN public.orders o ON o.id=i.order_id WHERE o.request_key=$1) AS items, " +
    "(SELECT count(*)::int FROM public.order_status_history h JOIN public.orders o ON o.id=h.order_id WHERE o.request_key=$1) AS status_history, " +
    "(SELECT count(*)::int FROM public.order_payment_history h JOIN public.orders o ON o.id=h.order_id WHERE o.request_key=$1) AS payment_history",
    [requestKey]
  );
  return result.rows[0];
}

before(async () => {
  assert.ok(adminPool, "DATABASE_URL es obligatoria para las pruebas de pedidos");
  assert.ok(writerPool, "ORDER_WRITER_DATABASE_URL es obligatoria para las pruebas de pedidos");
  const database = await adminPool.query("SELECT current_database() AS name");
  assert.equal(database.rows[0].name, "almendras_test", "Las pruebas solo pueden ejecutarse en almendras_test");
  const product = await adminPool.query(
    "SELECT p.product_id, p.name, p.price_per_kg::text AS price_per_kg, p.currency " +
    "FROM public.products p JOIN public.product_revisions r " +
    "ON r.product_id=p.product_id AND r.catalog_version_id=p.catalog_version_id " +
    "WHERE p.active AND p.default_sale_mode='weight' AND p.price_per_kg IS NOT NULL " +
    "ORDER BY p.product_id LIMIT 1"
  );
  assert.equal(product.rowCount, 1, "El catálogo importado debe contener al menos un producto activo a peso");
  weightProduct = product.rows[0];
  const writer = await writerPool.query("SELECT current_database() AS db, current_user AS role");
  assert.equal(writer.rows[0].db, "almendras_test");
  assert.equal(writer.rows[0].role, "almendras_order_writer");
});

after(async () => {
  await Promise.all([adminPool?.end(), writerPool?.end()]);
});

test("01 — creación normal: cabecera, líneas y dos historiales iniciales se confirman", async () => {
  const input = inputFor("orders-test:create:" + randomUUID(), {
    items: [
      { productId: weightProduct.product_id, quantity: 2, weightGramsPerUnit: 175, unitLabelSnapshot: "g" },
      { productId: weightProduct.product_id, quantity: 1, weightGramsPerUnit: 250, unitLabelSnapshot: "g" }
    ]
  });
  const created = await withWriter((client) => createOrder(client, input));
  assert.match(created.orderId, UUID_PATTERN);
  assert.match(created.requestPayloadSha256, /^[0-9a-f]{64}$/);
  assert.equal(created.replayed, false);
  const order = await withWriter((client) => findOrderById(client, created.orderId, { customerId: created.customerId }));
  assert.ok(order);
  assert.equal(order.status, "pending_confirmation");
  assert.equal(order.payment_status, "unpaid");
  assert.equal(order.items.length, 2);
  assert.deepEqual(await countsForRequest(input.requestKey), {
    orders: 1, items: 2, status_history: 1, payment_history: 1
  });
});

test("02 — importe decimal: PostgreSQL redondea precio/kg × gramos a NUMERIC(12,2)", async () => {
  const input = inputFor("orders-test:decimal:" + randomUUID());
  const created = await withWriter((client) => createOrder(client, input));
  const order = await withWriter((client) => findOrderById(client, created.orderId, { customerId: created.customerId }));
  const expected = await adminPool.query(
    "SELECT round($1::numeric * 175 / 1000, 2)::text AS unit_price, " +
    "round(round($1::numeric * 175 / 1000, 2), 2)::text AS line_total",
    [weightProduct.price_per_kg]
  );
  assert.equal(Number(order.items[0].unit_price_snapshot).toFixed(2), Number(expected.rows[0].unit_price).toFixed(2));
  assert.equal(Number(order.items[0].line_total).toFixed(2), Number(expected.rows[0].line_total).toFixed(2));
  const persisted = await adminPool.query(
    "SELECT subtotal::text, total::text, currency FROM public.orders WHERE id=$1::uuid",
    [created.orderId]
  );
  assert.equal(persisted.rows[0].subtotal, expected.rows[0].line_total);
  assert.equal(persisted.rows[0].total, expected.rows[0].line_total);
  assert.equal(persisted.rows[0].currency.trim(), "EUR");
});

test("03 — envío pendiente de cotización: importes desconocidos permanecen NULL", async () => {
  const input = inputFor("orders-test:shipping-quote:" + randomUUID(), {
    order: { shippingQuoteStatus: "quote_required", shippingAmount: null }
  });
  const created = await withWriter((client) => createOrder(client, input));
  const persisted = await adminPool.query(
    "SELECT pricing_status, shipping_quote_status, subtotal, shipping_amount, total " +
    "FROM public.orders WHERE id=$1::uuid",
    [created.orderId]
  );
  assert.equal(persisted.rowCount, 1);
  assert.equal(persisted.rows[0].pricing_status, "estimated");
  assert.equal(persisted.rows[0].shipping_quote_status, "quote_required");
  assert.notEqual(persisted.rows[0].subtotal, null);
  assert.equal(persisted.rows[0].shipping_amount, null);
  assert.equal(persisted.rows[0].total, null);
});

test("04 — reintento idéntico concurrente: dos conexiones obtienen el mismo UUID", async () => {
  const input = inputFor("orders-test:concurrent-idempotency:" + randomUUID());
  const [first, second] = await Promise.all([
    withWriter((client) => createOrder(client, input)),
    withWriter((client) => createOrder(client, input))
  ]);
  assert.equal(first.orderId, second.orderId);
  assert.deepEqual([first.replayed, second.replayed].sort(), [false, true]);
  const counts = await countsForRequest(input.requestKey);
  assert.equal(counts.orders, 1);
  assert.equal(counts.status_history, 1);
  assert.equal(counts.payment_history, 1);
  const customers = await adminPool.query(
    "SELECT count(*)::int AS n FROM public.customers WHERE phone_e164=$1",
    [input.customer.phoneE164]
  );
  assert.equal(customers.rows[0].n, 1);
});

test("05 — request_key reutilizada con otra huella: conflicto sin modificar el pedido original", async () => {
  const key = "orders-test:payload-conflict:" + randomUUID();
  const firstInput = inputFor(key);
  const first = await withWriter((client) => createOrder(client, firstInput));
  const changedInput = inputFor(key, {
    customer: firstInput.customer,
    items: [{ productId: weightProduct.product_id, quantity: 2, weightGramsPerUnit: 175, unitLabelSnapshot: "g" }]
  });
  await assert.rejects(
    withWriter((client) => createOrder(client, changedInput)),
    (error) => error.code === "IDEMPOTENCY_CONFLICT"
  );
  assert.deepEqual(await countsForRequest(key), {
    orders: 1, items: 1, status_history: 1, payment_history: 1
  });
  const stored = await withWriter((client) => findOrderByRequestKey(
    client, key, { customerId: first.customerId }
  ));
  assert.equal(stored.id, first.orderId);
  assert.equal(stored.items.length, 1);

  // Incluso con una huella coincidente, la función no debe revelar el UUID
  // a un cliente distinto que invoque directamente la frontera SQL.
  await assert.rejects(
    withWriter((client) => client.query(
      "SELECT * FROM public.create_order_atomic($1,$2,$3::jsonb,$4::jsonb,$5::jsonb)",
      [key, first.requestPayloadSha256, JSON.stringify({ id: randomUUID() }), "{}", "[{}]"]
    )),
    (error) => error.message === "IDEMPOTENCY_CONFLICT"
  );
});

test("06 — fallo después de crear/resolver cliente: rollback elimina el alta del cliente", async () => {
  const phone = newPhone();
  const key = "orders-test:rollback-after-customer:" + randomUUID();
  const input = inputFor(key, {
    customer: { phoneE164: phone, displayName: "Rollback cliente", email: null },
    order: { conversationId: randomUUID() }
  });
  await assert.rejects(withWriter((client) => createOrder(client, input)));
  const customer = await adminPool.query(
    "SELECT count(*)::int AS n FROM public.customers WHERE phone_e164=$1", [phone]
  );
  assert.equal(customer.rows[0].n, 0);
  assert.deepEqual(await countsForRequest(key), {
    orders: 0, items: 0, status_history: 0, payment_history: 0
  });
});

test("07 — fallo después de insertar cabecera: rollback elimina pedido e historiales", async () => {
  const phone = newPhone();
  const key = "orders-test:rollback-after-header:" + randomUUID();
  const input = inputFor(key, {
    customer: { phoneE164: phone, displayName: "Rollback cabecera", email: null },
    items: [{
      productId: "__producto_inexistente_para_prueba__",
      quantity: 1, weightGramsPerUnit: 100, unitLabelSnapshot: "g"
    }]
  });
  await assert.rejects(withWriter((client) => createOrder(client, input)));
  const customer = await adminPool.query(
    "SELECT count(*)::int AS n FROM public.customers WHERE phone_e164=$1", [phone]
  );
  assert.equal(customer.rows[0].n, 0);
  assert.deepEqual(await countsForRequest(key), {
    orders: 0, items: 0, status_history: 0, payment_history: 0
  });
});

test("08 — fallo en la segunda línea: rollback elimina cabecera, primera línea e historiales", async () => {
  const phone = newPhone();
  const key = "orders-test:rollback-mid-lines:" + randomUUID();
  const input = inputFor(key, {
    customer: { phoneE164: phone, displayName: "Rollback líneas", email: null },
    items: [
      { productId: weightProduct.product_id, quantity: 1, weightGramsPerUnit: 175, unitLabelSnapshot: "g" },
      { productId: "__segunda_linea_inexistente__", quantity: 1, weightGramsPerUnit: 250, unitLabelSnapshot: "g" }
    ]
  });
  await assert.rejects(withWriter((client) => createOrder(client, input)));
  const customer = await adminPool.query(
    "SELECT count(*)::int AS n FROM public.customers WHERE phone_e164=$1", [phone]
  );
  assert.equal(customer.rows[0].n, 0);
  assert.deepEqual(await countsForRequest(key), {
    orders: 0, items: 0, status_history: 0, payment_history: 0
  });
});

test("09 — constraint trigger diferido falla en COMMIT y el rollback no deja residuos", async () => {
  const client = await adminPool.connect();
  const customerPhone = newPhone();
  const requestKey = "orders-test:deferred-commit:" + randomUUID();
  const orderId = randomUUID();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const customer = await client.query(
      "INSERT INTO public.customers(phone_e164,display_name) VALUES($1,'Prueba trigger diferido') RETURNING id",
      [customerPhone]
    );
    await client.query(
      "INSERT INTO public.orders(" +
      "id,request_key,customer_id,status,payment_status,currency,pricing_status," +
      "subtotal,shipping_amount,total,shipping_quote_status" +
      ") VALUES($1::uuid,$2,$3::uuid,'pending_confirmation','unpaid','EUR','estimated',99.00,0.00,99.00,'not_applicable')",
      [orderId, requestKey, customer.rows[0].id]
    );
    await client.query(
      "INSERT INTO public.order_items(" +
      "order_id,product_key_snapshot,product_name_snapshot,sale_mode_snapshot,quantity," +
      "unit_label_snapshot,weight_grams_per_unit,price_per_kg_snapshot,pricing_status," +
      "unit_price_snapshot,line_total,currency" +
      ") VALUES($1::uuid,'rollback-fixture','Línea de prueba','weight',1,'g',1000,5.00,'estimated',5.00,5.00,'EUR')",
      [orderId]
    );
    await assert.rejects(client.query("COMMIT"), (error) => error.code === "23514");
    await client.query("ROLLBACK");
    transactionOpen = false;
  } finally {
    if (transactionOpen) await client.query("ROLLBACK");
    client.release();
  }
  const residue = await adminPool.query(
    "SELECT " +
    "(SELECT count(*)::int FROM public.customers WHERE phone_e164=$1) AS customers, " +
    "(SELECT count(*)::int FROM public.orders WHERE id=$2::uuid) AS orders, " +
    "(SELECT count(*)::int FROM public.order_items WHERE order_id=$2::uuid) AS items, " +
    "(SELECT count(*)::int FROM public.order_status_history WHERE order_id=$2::uuid) AS status_history, " +
    "(SELECT count(*)::int FROM public.order_payment_history WHERE order_id=$2::uuid) AS payment_history",
    [customerPhone, orderId]
  );
  assert.deepEqual(residue.rows[0], {
    customers: 0, orders: 0, items: 0, status_history: 0, payment_history: 0
  });
});

test("10 — aislamiento por cliente y permisos mínimos del rol escritor", async () => {
  const inputA = inputFor("orders-test:tenant-a:" + randomUUID());
  const inputB = inputFor("orders-test:tenant-b:" + randomUUID());
  const orderA = await withWriter((client) => createOrder(client, inputA));
  const orderB = await withWriter((client) => createOrder(client, inputB));

  await withWriter(async (client) => {
    assert.equal(await findOrderById(client, orderA.orderId, { customerId: orderB.customerId }), null);
    assert.equal(await findOrderByRequestKey(
      client, inputA.requestKey, { customerId: orderB.customerId }
    ), null);
    const customerBOrders = await listOrdersForCustomer(
      client, orderB.customerId, { limit: 20, offset: 0 }, { customerId: orderB.customerId }
    );
    assert.ok(customerBOrders.some((order) => order.id === orderB.orderId));
    assert.ok(!customerBOrders.some((order) => order.id === orderA.orderId));
    await assert.rejects(
      listOrdersForCustomer(client, orderA.customerId, { limit: 20, offset: 0 }, { customerId: orderB.customerId }),
      /no coincide con accessContext/
    );
    const customerAOrder = await findOrderById(
      client, orderA.orderId, { customerId: orderA.customerId }
    );
    assert.equal(customerAOrder.id, orderA.orderId);
  });

  await withWriter(async (client) => {
    await assert.rejects(
      client.query("SELECT id FROM public.orders LIMIT 1"),
      (error) => error.code === "42501"
    );
    await assert.rejects(
      client.query(
        "INSERT INTO public.order_status_history(order_id,to_status,actor_type) VALUES($1::uuid,'draft','system')",
        [orderA.orderId]
      ),
      (error) => error.code === "42501"
    );
    await assert.rejects(
      client.query(
        "SELECT public.correct_order_status($1::uuid,'cancelled','ci','intento no autorizado')",
        [orderA.orderId]
      ),
      (error) => error.code === "42501"
    );
  });
});
