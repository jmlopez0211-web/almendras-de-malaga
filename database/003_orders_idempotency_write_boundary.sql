-- Entrega 1.2d: idempotencia de pedidos y frontera privilegiada de escritura.
-- Ejecutar solo después de 001_initial_v1.1.sql y 002_catalog_source_order.sql.
-- No habilita rutas HTTP ni acceso a producción.
BEGIN;

DO $safety$
BEGIN
  IF current_database() <> 'almendras_test' THEN
    RAISE EXCEPTION 'Migración 003 bloqueada: solo se permite en almendras_test (base actual: %)', current_database();
  END IF;
END
$safety$;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS request_payload_sha256 CHAR(64);

DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.orders'::regclass
      AND conname = 'orders_request_payload_sha256_format'
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_request_payload_sha256_format
      CHECK (request_payload_sha256 IS NULL OR request_payload_sha256 ~ '^[0-9a-f]{64}$');
  END IF;
END
$constraints$;

-- El propietario de las funciones no puede iniciar sesión. El escritor tampoco
-- recibe membresía del propietario: solo obtiene EXECUTE sobre las funciones.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'almendras_order_executor') THEN
    EXECUTE 'CREATE ROLE almendras_order_executor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'almendras_order_writer') THEN
    EXECUTE 'CREATE ROLE almendras_order_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS';
  END IF;
  EXECUTE 'ALTER ROLE almendras_order_executor NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS';
  EXECUTE 'ALTER ROLE almendras_order_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS';
END
$roles$;

REVOKE ALL ON TABLE
  public.customers, public.conversations, public.orders, public.order_items,
  public.order_status_history, public.order_payment_history, public.order_admin_corrections
FROM PUBLIC;
REVOKE ALL ON TABLE
  public.customers, public.conversations, public.orders, public.order_items,
  public.order_status_history, public.order_payment_history, public.order_admin_corrections
FROM almendras_order_writer;
REVOKE ALL ON TABLE
  public.customers, public.conversations, public.orders, public.order_items,
  public.order_status_history, public.order_payment_history, public.order_admin_corrections
FROM almendras_order_executor;

GRANT USAGE ON SCHEMA public TO almendras_order_executor, almendras_order_writer;
DO $connect$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO almendras_order_writer', current_database());
END
$connect$;

-- Privilegios internos imprescindibles para ejecutar los triggers existentes.
-- UPDATE en orders se necesita para SELECT ... FOR UPDATE en los triggers
-- lock_order_item_parent_orders y assert_order_subtotal_matches_items.
GRANT SELECT, INSERT ON public.customers TO almendras_order_executor;
GRANT SELECT ON public.conversations, public.messages TO almendras_order_executor;
GRANT SELECT ON public.products, public.product_revisions, public.product_variants TO almendras_order_executor;
GRANT SELECT, INSERT, UPDATE ON public.orders TO almendras_order_executor;
GRANT SELECT, INSERT ON public.order_items TO almendras_order_executor;
GRANT INSERT ON public.order_status_history, public.order_payment_history TO almendras_order_executor;

CREATE OR REPLACE FUNCTION public.create_order_atomic(
  p_request_key TEXT,
  p_payload_sha256 TEXT,
  p_customer JSONB,
  p_order JSONB,
  p_items JSONB
)
RETURNS TABLE (
  order_id UUID,
  customer_id UUID,
  request_key TEXT,
  request_payload_sha256 CHAR(64),
  replayed BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_existing_id UUID;
  v_existing_customer_id UUID;
  v_existing_hash CHAR(64);
  v_customer_id UUID;
  v_customer_phone TEXT;
  v_customer_name TEXT;
  v_customer_email TEXT;
  v_conversation_id UUID;
  v_message_id UUID;
  v_currency CHAR(3);
  v_shipping_status TEXT;
  v_shipping_amount NUMERIC(12,2);
  v_subtotal NUMERIC(12,2) := 0;
  v_total NUMERIC(12,2);
  v_item JSONB;
  v_product_id TEXT;
  v_variant_id UUID;
  v_quantity INTEGER;
  v_weight_grams INTEGER;
  v_unit_label TEXT;
  v_product_name TEXT;
  v_product_currency CHAR(3);
  v_default_sale_mode TEXT;
  v_product_price_per_kg NUMERIC(12,2);
  v_product_active BOOLEAN;
  v_revision_name TEXT;
  v_revision_price_per_kg NUMERIC(12,2);
  v_sale_mode TEXT;
  v_variant_label TEXT;
  v_variant_unit_label TEXT;
  v_variant_weight INTEGER;
  v_variant_price NUMERIC(12,2);
  v_variant_currency CHAR(3);
  v_variant_active BOOLEAN;
  v_price_per_kg NUMERIC(12,2);
  v_unit_price NUMERIC(12,2);
  v_line_total NUMERIC(12,2);
  v_item_count INTEGER := 0;
BEGIN
  IF p_request_key IS NULL OR length(btrim(p_request_key)) = 0 OR length(p_request_key) > 200 THEN
    RAISE EXCEPTION 'request_key debe contener entre 1 y 200 caracteres';
  END IF;
  IF p_payload_sha256 IS NULL OR p_payload_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'La huella SHA-256 debe contener 64 caracteres hexadecimales minúsculos';
  END IF;
  IF jsonb_typeof(p_customer) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_order) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Cliente, pedido y líneas deben tener una estructura válida';
  END IF;
  IF jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'El pedido debe contener al menos una línea';
  END IF;

  -- Serializa reintentos concurrentes de la misma clave sin bloquear otras claves.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_request_key, 0));

  SELECT o.id, o.customer_id, o.request_payload_sha256
    INTO v_existing_id, v_existing_customer_id, v_existing_hash
  FROM public.orders AS o
  WHERE o.request_key = p_request_key;

  IF FOUND THEN
    IF v_existing_hash IS NOT NULL AND v_existing_hash = p_payload_sha256 THEN
      -- La huella no sustituye la comprobación de ámbito: el mismo payload
      -- debe corresponder al mismo cliente antes de devolver su UUID.
      IF NULLIF(p_customer->>'id', '') IS NOT NULL THEN
        IF (p_customer->>'id')::UUID IS DISTINCT FROM v_existing_customer_id THEN
          RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='IDEMPOTENCY_CONFLICT',
            DETAIL='La request_key no pertenece al cliente indicado.';
        END IF;
      ELSIF NULLIF(btrim(p_customer->>'phone_e164'), '') IS NOT NULL THEN
        IF NOT EXISTS (
          SELECT 1 FROM public.customers c
          WHERE c.id=v_existing_customer_id AND c.phone_e164=NULLIF(btrim(p_customer->>'phone_e164'), '')
        ) THEN
          RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='IDEMPOTENCY_CONFLICT',
            DETAIL='La request_key no pertenece al cliente indicado.';
        END IF;
      ELSIF NULLIF(btrim(p_customer->>'email'), '') IS NOT NULL THEN
        IF NOT EXISTS (
          SELECT 1 FROM public.customers c
          WHERE c.id=v_existing_customer_id AND lower(c.email)=lower(btrim(p_customer->>'email'))
        ) THEN
          RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='IDEMPOTENCY_CONFLICT',
            DETAIL='La request_key no pertenece al cliente indicado.';
        END IF;
      ELSIF NULLIF(btrim(p_customer->>'display_name'), '') IS NOT NULL THEN
        IF NOT EXISTS (
          SELECT 1 FROM public.customers c
          WHERE c.id=v_existing_customer_id AND c.display_name=btrim(p_customer->>'display_name')
        ) THEN
          RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='IDEMPOTENCY_CONFLICT',
            DETAIL='La request_key no pertenece al cliente indicado.';
        END IF;
      ELSE
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='IDEMPOTENCY_CONFLICT',
          DETAIL='No se puede verificar el cliente para repetir la solicitud.';
      END IF;
      RETURN QUERY SELECT v_existing_id, v_existing_customer_id, p_request_key, v_existing_hash, TRUE;
      RETURN;
    END IF;
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'IDEMPOTENCY_CONFLICT',
      DETAIL = 'La request_key ya existe con una huella diferente o pertenece a un pedido histórico sin huella.';
  END IF;

  v_customer_phone := NULLIF(btrim(p_customer->>'phone_e164'), '');
  v_customer_name := NULLIF(btrim(p_customer->>'display_name'), '');
  v_customer_email := NULLIF(lower(btrim(p_customer->>'email')), '');

  IF NULLIF(p_customer->>'id', '') IS NOT NULL THEN
    v_customer_id := (p_customer->>'id')::UUID;
    SELECT c.phone_e164 INTO v_customer_phone
    FROM public.customers AS c WHERE c.id = v_customer_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'El cliente indicado no existe';
    END IF;
    IF NULLIF(btrim(p_customer->>'phone_e164'), '') IS NOT NULL
       AND v_customer_phone IS DISTINCT FROM NULLIF(btrim(p_customer->>'phone_e164'), '') THEN
      RAISE EXCEPTION 'El teléfono no coincide con el cliente indicado';
    END IF;
  ELSIF v_customer_phone IS NOT NULL THEN
    INSERT INTO public.customers (phone_e164, display_name, email)
    VALUES (v_customer_phone, v_customer_name, v_customer_email)
    ON CONFLICT (phone_e164) WHERE phone_e164 IS NOT NULL DO NOTHING
    RETURNING id INTO v_customer_id;

    IF v_customer_id IS NULL THEN
      SELECT c.id INTO v_customer_id
      FROM public.customers AS c
      WHERE c.phone_e164 = v_customer_phone;
    END IF;
  ELSE
    INSERT INTO public.customers (display_name, email)
    VALUES (v_customer_name, v_customer_email)
    RETURNING id INTO v_customer_id;
  END IF;

  -- Se valida después de resolver/crear el cliente para que cualquier error
  -- posterior demuestre que el rollback elimina también ese alta.
  v_conversation_id := NULLIF(p_order->>'conversation_id', '')::UUID;
  v_message_id := NULLIF(p_order->>'originating_message_id', '')::UUID;
  IF v_conversation_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.conversations AS c
    WHERE c.id = v_conversation_id AND c.customer_id = v_customer_id
  ) THEN
    RAISE EXCEPTION 'La conversación no pertenece al cliente indicado';
  END IF;
  IF v_message_id IS NOT NULL AND (
    v_conversation_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.messages AS m
      WHERE m.id = v_message_id AND m.conversation_id = v_conversation_id
    )
  ) THEN
    RAISE EXCEPTION 'El mensaje no pertenece a la conversación indicada';
  END IF;

  IF upper(COALESCE(NULLIF(p_order->>'currency', ''), 'EUR')) !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'Moneda no válida';
  END IF;
  v_currency := upper(COALESCE(NULLIF(p_order->>'currency', ''), 'EUR'))::CHAR(3);
  v_shipping_status := COALESCE(NULLIF(p_order->>'shipping_quote_status', ''), 'not_applicable');
  IF v_shipping_status NOT IN ('not_applicable', 'provisional', 'confirmed', 'quote_required') THEN
    RAISE EXCEPTION 'shipping_quote_status no válido';
  END IF;
  IF v_shipping_status = 'quote_required' THEN
    IF NULLIF(p_order->>'shipping_amount', '') IS NOT NULL THEN
      RAISE EXCEPTION 'shipping_amount debe ser NULL cuando el envío requiere cotización';
    END IF;
    v_shipping_amount := NULL;
  ELSE
    v_shipping_amount := COALESCE(NULLIF(p_order->>'shipping_amount', '')::NUMERIC(12,2),
                                  CASE WHEN v_shipping_status = 'not_applicable' THEN 0::NUMERIC(12,2) ELSE NULL END);
    IF v_shipping_amount IS NULL OR v_shipping_amount < 0 THEN
      RAISE EXCEPTION 'El importe de envío debe ser conocido y no negativo';
    END IF;
  END IF;

  -- Cabecera primero; cualquier error posterior revierte cabecera, auditoría,
  -- líneas y alta de cliente dentro de la misma transacción.
  INSERT INTO public.orders (
    request_key, request_payload_sha256, customer_id,
    conversation_id, originating_message_id,
    status, payment_status, currency, pricing_status,
    subtotal, shipping_amount, total, shipping_quote_status,
    customer_note, internal_note
  ) VALUES (
    p_request_key, p_payload_sha256, v_customer_id,
    v_conversation_id, v_message_id,
    'pending_confirmation', 'unpaid', v_currency, 'estimated',
    0, v_shipping_amount, CASE WHEN v_shipping_status = 'quote_required' THEN NULL ELSE v_shipping_amount END,
    v_shipping_status,
    NULLIF(btrim(p_order->>'customer_note'), ''), NULL
  ) RETURNING id INTO v_existing_id;

  FOR v_item IN
    SELECT entry.value
    FROM jsonb_array_elements(p_items) WITH ORDINALITY AS entry(value, position)
    ORDER BY entry.position
  LOOP
    v_product_id := NULLIF(btrim(v_item->>'product_id'), '');
    IF v_product_id IS NULL THEN
      RAISE EXCEPTION 'Cada línea debe identificar un producto del catálogo';
    END IF;
    v_variant_id := NULLIF(v_item->>'product_variant_id', '')::UUID;
    v_quantity := (v_item->>'quantity')::INTEGER;
    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'La cantidad de cada línea debe ser un entero positivo';
    END IF;
    v_unit_label := NULLIF(btrim(v_item->>'unit_label_snapshot'), '');

    SELECT p.name, p.currency, p.default_sale_mode, p.price_per_kg,
           p.active, r.name_snapshot, r.price_per_kg_snapshot
      INTO v_product_name, v_product_currency, v_default_sale_mode, v_product_price_per_kg,
           v_product_active, v_revision_name, v_revision_price_per_kg
    FROM public.products AS p
    JOIN public.product_revisions AS r
      ON r.product_id = p.product_id AND r.catalog_version_id = p.catalog_version_id
    WHERE p.product_id = v_product_id;

    IF NOT FOUND OR NOT v_product_active THEN
      RAISE EXCEPTION 'Producto inexistente, sin revisión o inactivo: %', v_product_id;
    END IF;
    IF v_revision_name IS DISTINCT FROM v_product_name
       OR v_revision_price_per_kg IS DISTINCT FROM v_product_price_per_kg THEN
      RAISE EXCEPTION 'El producto % no coincide con su revisión de catálogo vigente', v_product_id;
    END IF;

    IF v_variant_id IS NULL THEN
      IF v_default_sale_mode <> 'weight' THEN
        RAISE EXCEPTION 'El producto % requiere una variante de catálogo', v_product_id;
      END IF;
      v_weight_grams := (v_item->>'weight_grams_per_unit')::INTEGER;
      IF v_weight_grams IS NULL OR v_weight_grams <= 0 THEN
        RAISE EXCEPTION 'El peso por unidad debe ser un entero positivo';
      END IF;
      v_sale_mode := 'weight';
      v_variant_label := NULL;
      v_price_per_kg := v_product_price_per_kg;
      v_unit_price := round(v_price_per_kg * v_weight_grams::NUMERIC / 1000, 2);
      v_currency := upper(v_product_currency)::CHAR(3);
      IF v_unit_label IS NULL THEN v_unit_label := 'g'; END IF;
    ELSE
      SELECT pv.sale_mode, pv.label, pv.unit_label, pv.weight_grams,
             pv.price, pv.currency, pv.active
        INTO v_sale_mode, v_variant_label, v_variant_unit_label, v_variant_weight,
             v_variant_price, v_variant_currency, v_variant_active
      FROM public.product_variants AS pv
      WHERE pv.id = v_variant_id AND pv.product_id = v_product_id;
      IF NOT FOUND OR NOT v_variant_active THEN
        RAISE EXCEPTION 'Variante inexistente o inactiva para producto %', v_product_id;
      END IF;
      v_weight_grams := v_variant_weight;
      IF v_sale_mode = 'unit' AND v_weight_grams IS NOT NULL THEN
        RAISE EXCEPTION 'Una variante unit debe tener peso NULL';
      ELSIF v_sale_mode = 'fixed_pack' AND (v_weight_grams IS NULL OR v_weight_grams <= 0) THEN
        RAISE EXCEPTION 'Una variante fixed_pack debe tener peso positivo';
      END IF;
      v_price_per_kg := NULL;
      v_unit_price := v_variant_price;
      v_currency := upper(v_variant_currency)::CHAR(3);
      IF v_unit_label IS NULL THEN v_unit_label := v_variant_unit_label; END IF;
    END IF;

    IF v_currency IS DISTINCT FROM upper(COALESCE(NULLIF(p_order->>'currency', ''), 'EUR'))::CHAR(3) THEN
      RAISE EXCEPTION 'La moneda del producto/variante no coincide con la cabecera';
    END IF;
    IF v_unit_label IS NULL THEN
      RAISE EXCEPTION 'unit_label_snapshot es obligatorio';
    END IF;

    v_line_total := round(v_unit_price * v_quantity, 2);
    INSERT INTO public.order_items (
      order_id, product_id, product_variant_id,
      product_key_snapshot, product_name_snapshot, variant_label_snapshot,
      sale_mode_snapshot, quantity, unit_label_snapshot,
      weight_grams_per_unit, price_per_kg_snapshot,
      pricing_status, unit_price_snapshot, line_total, currency
    ) VALUES (
      v_existing_id, v_product_id, v_variant_id,
      v_product_id, v_product_name, v_variant_label,
      v_sale_mode, v_quantity, v_unit_label,
      v_weight_grams, v_price_per_kg,
      'estimated', v_unit_price, v_line_total, v_currency
    );
    v_subtotal := v_subtotal + v_line_total;
    v_item_count := v_item_count + 1;
  END LOOP;

  IF v_item_count = 0 THEN
    RAISE EXCEPTION 'Un pedido debe contener al menos una línea';
  END IF;
  IF v_subtotal > 9999999999.99 THEN
    RAISE EXCEPTION 'El subtotal excede NUMERIC(12,2)';
  END IF;
  v_total := CASE WHEN v_shipping_status = 'quote_required' THEN NULL
                  ELSE v_subtotal + v_shipping_amount END;

  UPDATE public.orders
  SET subtotal = v_subtotal, total = v_total
  WHERE id = v_existing_id;

  RETURN QUERY
  SELECT v_existing_id, v_customer_id, p_request_key, p_payload_sha256::CHAR(64), FALSE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.find_order_by_id(
  p_order_id UUID,
  p_customer_id UUID
)
RETURNS TABLE (order_data JSONB, items_data JSONB)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT to_jsonb(o),
         COALESCE((
           SELECT jsonb_agg(to_jsonb(i) ORDER BY i.created_at, i.id)
           FROM public.order_items AS i WHERE i.order_id = o.id
         ), '[]'::JSONB)
  FROM public.orders AS o
  WHERE o.id = p_order_id AND o.customer_id = p_customer_id
$function$;

CREATE OR REPLACE FUNCTION public.find_order_by_request_key(
  p_request_key TEXT,
  p_customer_id UUID
)
RETURNS TABLE (order_data JSONB, items_data JSONB)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT to_jsonb(o),
         COALESCE((
           SELECT jsonb_agg(to_jsonb(i) ORDER BY i.created_at, i.id)
           FROM public.order_items AS i WHERE i.order_id = o.id
         ), '[]'::JSONB)
  FROM public.orders AS o
  WHERE o.request_key = p_request_key AND o.customer_id = p_customer_id
$function$;

CREATE OR REPLACE FUNCTION public.list_orders_for_customer(
  p_customer_id UUID,
  p_limit INTEGER DEFAULT 20,
  p_offset INTEGER DEFAULT 0
)
RETURNS TABLE (order_data JSONB, items_data JSONB)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF p_customer_id IS NULL OR p_limit < 1 OR p_limit > 100 OR p_offset < 0 OR p_offset > 10000 THEN
    RAISE EXCEPTION 'Parámetros de consulta de pedidos no válidos';
  END IF;
  RETURN QUERY
  SELECT to_jsonb(o),
         COALESCE((
           SELECT jsonb_agg(to_jsonb(i) ORDER BY i.created_at, i.id)
           FROM public.order_items AS i WHERE i.order_id = o.id
         ), '[]'::JSONB)
  FROM public.orders AS o
  WHERE o.customer_id = p_customer_id
  ORDER BY o.created_at DESC, o.id DESC
  LIMIT p_limit OFFSET p_offset;
END;
$function$;

-- Se concede CREATE solo para reasignar el propietario; se revoca inmediatamente.
GRANT CREATE ON SCHEMA public TO almendras_order_executor;
ALTER FUNCTION public.create_order_atomic(TEXT, TEXT, JSONB, JSONB, JSONB)
  OWNER TO almendras_order_executor;
ALTER FUNCTION public.find_order_by_id(UUID, UUID)
  OWNER TO almendras_order_executor;
ALTER FUNCTION public.find_order_by_request_key(TEXT, UUID)
  OWNER TO almendras_order_executor;
ALTER FUNCTION public.list_orders_for_customer(UUID, INTEGER, INTEGER)
  OWNER TO almendras_order_executor;
GRANT CREATE ON SCHEMA public TO almendras_order_executor;
ALTER FUNCTION public.lock_order_item_parent_orders() SECURITY DEFINER;
ALTER FUNCTION public.lock_order_item_parent_orders() SET search_path = pg_catalog, public;
ALTER FUNCTION public.lock_order_item_parent_orders() OWNER TO almendras_order_executor;
ALTER FUNCTION public.assert_order_subtotal_matches_items() SECURITY DEFINER;
ALTER FUNCTION public.assert_order_subtotal_matches_items() SET search_path = pg_catalog, public;
ALTER FUNCTION public.assert_order_subtotal_matches_items() OWNER TO almendras_order_executor;
ALTER FUNCTION public.log_order_initial_status() SECURITY DEFINER;
ALTER FUNCTION public.log_order_initial_status() SET search_path = pg_catalog, public;
ALTER FUNCTION public.log_order_initial_status() OWNER TO almendras_order_executor;
REVOKE ALL ON FUNCTION public.lock_order_item_parent_orders() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.assert_order_subtotal_matches_items() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.log_order_initial_status() FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM almendras_order_executor;

REVOKE ALL ON FUNCTION public.create_order_atomic(TEXT, TEXT, JSONB, JSONB, JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.find_order_by_id(UUID, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.find_order_by_request_key(TEXT, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.list_orders_for_customer(UUID, INTEGER, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_order_atomic(TEXT, TEXT, JSONB, JSONB, JSONB) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.find_order_by_id(UUID, UUID) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.find_order_by_request_key(TEXT, UUID) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.list_orders_for_customer(UUID, INTEGER, INTEGER) TO almendras_order_writer;

INSERT INTO public.schema_migrations (version, description)
VALUES ('003_orders_idempotency_write_boundary', 'Huella SHA-256 de request_key y frontera SECURITY DEFINER para pedidos con permisos mínimos')
ON CONFLICT (version) DO NOTHING;

COMMIT;
