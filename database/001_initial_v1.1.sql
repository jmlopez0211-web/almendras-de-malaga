-- Almendras de Málaga — Entrega 1.1: esquema PostgreSQL revisado
-- Propuesta para revisión. NO ejecutar en producción. Requiere pruebas en PostgreSQL real.
-- PostgreSQL 13+ (gen_random_uuid() integrado).

BEGIN;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version       TEXT PRIMARY KEY,
  description   TEXT NOT NULL,
  applied_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Versiones importadas del catálogo maestro (data/catalog.js).
CREATE TABLE IF NOT EXISTS catalog_versions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_path       TEXT NOT NULL DEFAULT 'data/catalog.js',
  source_ref        TEXT,
  source_sha256     CHAR(64) NOT NULL UNIQUE CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  product_count     INTEGER NOT NULL CHECK (product_count >= 0),
  imported_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  notes             TEXT
);

CREATE TABLE IF NOT EXISTS customers (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164        TEXT,
  display_name      TEXT,
  email             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT customers_phone_e164_format
    CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{7,14}$')
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_phone_e164
  ON customers (phone_e164) WHERE phone_e164 IS NOT NULL;

CREATE TABLE IF NOT EXISTS conversations (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id                UUID REFERENCES customers(id) ON DELETE SET NULL,
  channel                    TEXT NOT NULL CHECK (channel IN ('whatsapp', 'web')),
  provider                   TEXT NOT NULL,
  provider_account_id        TEXT NOT NULL,
  external_conversation_id   TEXT,
  status                     TEXT NOT NULL DEFAULT 'open'
                             CHECK (status IN ('open', 'closed', 'handoff')),
  assigned_to                TEXT,
  last_message_at            TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_conversations_external
  ON conversations (channel, provider_account_id, external_conversation_id)
  WHERE external_conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_conversations_customer_last_message
  ON conversations (customer_id, last_message_at DESC);

-- Catálogo sincronizado; data/catalog.js sigue siendo la fuente maestra en esta fase.
CREATE TABLE IF NOT EXISTS products (
  product_id            TEXT PRIMARY KEY,
  catalog_version_id    UUID NOT NULL REFERENCES catalog_versions(id),
  name                  TEXT NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  tag                   TEXT,
  category              TEXT NOT NULL,
  default_sale_mode     TEXT NOT NULL DEFAULT 'weight'
                        CHECK (default_sale_mode IN ('weight', 'unit', 'fixed_pack')),
  price_per_kg          NUMERIC(12,2),
  currency              CHAR(3) NOT NULL DEFAULT 'EUR',
  image                 TEXT,
  image_verified        BOOLEAN NOT NULL DEFAULT FALSE,
  image_credit          TEXT,
  image_source          TEXT,
  image_license         TEXT,
  active                BOOLEAN NOT NULL DEFAULT TRUE,
  source_updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  imported_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT products_sale_price_mode CHECK (
    (default_sale_mode = 'weight' AND price_per_kg IS NOT NULL AND price_per_kg >= 0)
    OR
    (default_sale_mode IN ('unit', 'fixed_pack') AND price_per_kg IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS ix_products_category_active
  ON products (category, active);
CREATE INDEX IF NOT EXISTS ix_products_catalog_version
  ON products (catalog_version_id);

-- Snapshot íntegro por producto y versión para poder reconstruir el catálogo histórico.
CREATE TABLE IF NOT EXISTS product_revisions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id          TEXT NOT NULL,
  catalog_version_id  UUID NOT NULL REFERENCES catalog_versions(id) ON DELETE RESTRICT,
  source_snapshot     JSONB NOT NULL,
  name_snapshot       TEXT NOT NULL,
  category_snapshot   TEXT NOT NULL,
  price_per_kg_snapshot NUMERIC(12,2),
  active_snapshot     BOOLEAN NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_product_revision_version UNIQUE (product_id, catalog_version_id)
);
CREATE INDEX IF NOT EXISTS ix_product_revisions_product_created
  ON product_revisions (product_id, created_at DESC);

-- Variantes con precio propio: unidades y envases de peso fijo.
-- Para venta a peso variable no se crea variante; se usa products.price_per_kg.
CREATE TABLE IF NOT EXISTS product_variants (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id          TEXT NOT NULL REFERENCES products(product_id) ON DELETE RESTRICT,
  variant_code        TEXT NOT NULL,
  sku                 TEXT,
  label               TEXT NOT NULL,
  sale_mode           TEXT NOT NULL CHECK (sale_mode IN ('unit', 'fixed_pack')),
  weight_grams        INTEGER,
  unit_label          TEXT NOT NULL,
  price               NUMERIC(12,2) NOT NULL CHECK (price >= 0),
  currency            CHAR(3) NOT NULL DEFAULT 'EUR',
  active              BOOLEAN NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT product_variant_measure CHECK (
    (sale_mode = 'unit' AND weight_grams IS NULL)
    OR
    (sale_mode = 'fixed_pack' AND weight_grams IS NOT NULL AND weight_grams > 0)
  ),
  CONSTRAINT uq_product_variant_code UNIQUE (product_id, variant_code)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_variant_sku
  ON product_variants (sku) WHERE sku IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_product_variants_product_active
  ON product_variants (product_id, active);

CREATE TABLE IF NOT EXISTS messages (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id      UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  provider             TEXT NOT NULL,
  provider_account_id  TEXT NOT NULL,
  provider_message_id  TEXT,
  idempotency_key      TEXT,
  direction            TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  message_type         TEXT NOT NULL DEFAULT 'text'
                       CHECK (message_type IN ('text', 'image', 'video', 'audio', 'document',
                                               'sticker', 'location', 'contacts', 'interactive', 'unknown')),
  body                 TEXT,
  media_id             TEXT,
  media_mime_type      TEXT,
  media_sha256         TEXT,
  media_filename       TEXT,
  media_caption        TEXT,
  metadata             JSONB NOT NULL DEFAULT '{}'::jsonb,
  delivery_status      TEXT NOT NULL DEFAULT 'received'
                       CHECK (delivery_status IN ('received', 'queued', 'sending', 'sent',
                                                   'delivered', 'read', 'failed', 'unsupported',
                                                   'reconciliation_required')),
  send_attempts        INTEGER NOT NULL DEFAULT 0 CHECK (send_attempts >= 0),
  send_available_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  send_locked_by       TEXT,
  send_locked_until    TIMESTAMPTZ,
  error_code           TEXT,
  error_detail         TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at              TIMESTAMPTZ,
  delivered_at         TIMESTAMPTZ,
  read_at              TIMESTAMPTZ,
  CONSTRAINT messages_inbound_has_provider_id
    CHECK (direction <> 'inbound' OR provider <> 'whatsapp_cloud' OR provider_message_id IS NOT NULL),
  CONSTRAINT messages_direction_delivery_state CHECK (
    (direction = 'inbound' AND delivery_status IN ('received', 'unsupported'))
    OR
    (direction = 'outbound' AND delivery_status IN ('queued', 'sending', 'sent', 'delivered',
                                                     'read', 'failed', 'reconciliation_required'))
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_provider_id
  ON messages (provider, provider_account_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_idempotency
  ON messages (provider, provider_account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_messages_conversation_created
  ON messages (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_messages_outbox_ready
  ON messages (send_available_at, created_at)
  WHERE direction = 'outbound' AND delivery_status = 'queued';
CREATE INDEX IF NOT EXISTS ix_messages_outbox_expired_lock
  ON messages (send_locked_until)
  WHERE direction = 'outbound' AND delivery_status = 'sending';

-- Bandeja de entrada durable y cola de trabajo PostgreSQL en una sola tabla.
-- Una fila representa un evento lógico normalizado (p. ej. un mensaje o un estado).
CREATE TABLE IF NOT EXISTS webhook_events (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider             TEXT NOT NULL,
  provider_account_id  TEXT NOT NULL,
  provider_event_id    TEXT,
  dedupe_key            TEXT NOT NULL,
  event_type            TEXT NOT NULL,
  payload_hash          CHAR(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  payload               JSONB NOT NULL,
  status                TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'processing', 'processed', 'retry', 'dead')),
  attempts              INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts          INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts > 0),
  available_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by             TEXT,
  locked_until          TIMESTAMPTZ,
  received_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at          TIMESTAMPTZ,
  last_error            TEXT,
  CONSTRAINT uq_webhook_dedupe UNIQUE (provider, provider_account_id, dedupe_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_webhook_provider_event_id
  ON webhook_events (provider, provider_account_id, provider_event_id)
  WHERE provider_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_webhook_queue_ready
  ON webhook_events (available_at, received_at)
  WHERE status IN ('pending', 'retry');
CREATE INDEX IF NOT EXISTS ix_webhook_queue_expired_lock
  ON webhook_events (locked_until)
  WHERE status = 'processing';

CREATE TABLE IF NOT EXISTS orders (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_number             TEXT UNIQUE,
  request_key              TEXT NOT NULL UNIQUE,
  customer_id              UUID NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  conversation_id          UUID REFERENCES conversations(id) ON DELETE SET NULL,
  originating_message_id   UUID REFERENCES messages(id) ON DELETE SET NULL,
  status                   TEXT NOT NULL DEFAULT 'draft'
                           CHECK (status IN ('draft', 'pending_confirmation', 'confirmed',
                                             'processing', 'ready', 'dispatched', 'delivered',
                                             'completed', 'cancelled', 'rejected')),
  payment_status           TEXT NOT NULL DEFAULT 'unpaid'
                           CHECK (payment_status IN ('unpaid', 'pending', 'paid', 'failed',
                                                     'refunded', 'partially_refunded')),
  currency                 CHAR(3) NOT NULL DEFAULT 'EUR',
  pricing_status           TEXT NOT NULL DEFAULT 'estimated'
                           CHECK (pricing_status IN ('estimated', 'confirmed', 'quote_required')),
  subtotal                 NUMERIC(12,2) CHECK (subtotal IS NULL OR subtotal >= 0),
  shipping_amount          NUMERIC(12,2) CHECK (shipping_amount IS NULL OR shipping_amount >= 0),
  total                    NUMERIC(12,2) CHECK (total IS NULL OR total >= 0),
  shipping_quote_status    TEXT NOT NULL DEFAULT 'provisional'
                           CHECK (shipping_quote_status IN ('not_applicable', 'provisional', 'confirmed', 'quote_required')),
  customer_note            TEXT,
  internal_note            TEXT,
  confirmed_at             TIMESTAMPTZ,
  paid_at                  TIMESTAMPTZ,
  cancelled_at             TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT orders_total_matches CHECK (
    (pricing_status = 'quote_required'
      AND subtotal IS NULL AND total IS NULL
      AND (
        (shipping_quote_status = 'quote_required' AND shipping_amount IS NULL)
        OR
        (shipping_quote_status IN ('not_applicable', 'provisional', 'confirmed')
          AND shipping_amount IS NOT NULL)
      ))
    OR
    (pricing_status = 'estimated'
      AND subtotal IS NOT NULL
      AND (
        (shipping_quote_status = 'quote_required'
          AND shipping_amount IS NULL AND total IS NULL)
        OR
        (shipping_quote_status IN ('not_applicable', 'provisional', 'confirmed')
          AND shipping_amount IS NOT NULL
          AND total = subtotal + shipping_amount)
      ))
    OR
    (pricing_status = 'confirmed'
      AND subtotal IS NOT NULL
      AND shipping_quote_status IN ('not_applicable', 'confirmed')
      AND shipping_amount IS NOT NULL
      AND total = subtotal + shipping_amount)
  )
);
CREATE INDEX IF NOT EXISTS ix_orders_customer_created
  ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_orders_status_created
  ON orders (status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_orders_conversation
  ON orders (conversation_id);

CREATE TABLE IF NOT EXISTS order_items (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id                 UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id               TEXT REFERENCES products(product_id) ON DELETE SET NULL,
  product_variant_id       UUID REFERENCES product_variants(id) ON DELETE SET NULL,
  product_key_snapshot     TEXT NOT NULL,
  product_name_snapshot    TEXT NOT NULL,
  variant_label_snapshot   TEXT,
  sale_mode_snapshot       TEXT NOT NULL CHECK (sale_mode_snapshot IN ('weight', 'unit', 'fixed_pack')),
  quantity                 INTEGER NOT NULL CHECK (quantity > 0),
  unit_label_snapshot      TEXT NOT NULL,
  weight_grams_per_unit    INTEGER,
  price_per_kg_snapshot    NUMERIC(12,2),
  pricing_status           TEXT NOT NULL DEFAULT 'estimated'
                           CHECK (pricing_status IN ('estimated', 'confirmed', 'quote_required')),
  unit_price_snapshot      NUMERIC(12,2) CHECK (unit_price_snapshot IS NULL OR unit_price_snapshot >= 0),
  line_total               NUMERIC(12,2) CHECK (line_total IS NULL OR line_total >= 0),
  currency                 CHAR(3) NOT NULL DEFAULT 'EUR',
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT order_item_measure_snapshot CHECK (
    (sale_mode_snapshot = 'weight'
      AND weight_grams_per_unit IS NOT NULL AND weight_grams_per_unit > 0
      AND (
        (pricing_status = 'quote_required' AND price_per_kg_snapshot IS NULL)
        OR
        (pricing_status IN ('estimated', 'confirmed')
          AND price_per_kg_snapshot IS NOT NULL AND price_per_kg_snapshot >= 0)
      ))
    OR
    (sale_mode_snapshot = 'fixed_pack'
      AND weight_grams_per_unit IS NOT NULL AND weight_grams_per_unit > 0
      AND price_per_kg_snapshot IS NULL)
    OR
    (sale_mode_snapshot = 'unit'
      AND weight_grams_per_unit IS NULL AND price_per_kg_snapshot IS NULL)
  ),
  CONSTRAINT order_item_line_total_matches CHECK (
    (pricing_status = 'quote_required' AND unit_price_snapshot IS NULL AND line_total IS NULL)
    OR (pricing_status IN ('estimated', 'confirmed') AND unit_price_snapshot IS NOT NULL
        AND line_total = round(unit_price_snapshot * quantity, 2))
  )
);
CREATE INDEX IF NOT EXISTS ix_order_items_order
  ON order_items (order_id);
CREATE INDEX IF NOT EXISTS ix_order_items_product
  ON order_items (product_id);

-- Bloquea el/los pedidos padre antes de cambiar líneas. En movimientos
-- bloquea ambos UUID en orden estable para reducir interbloqueos.
CREATE OR REPLACE FUNCTION lock_order_item_parent_orders()
RETURNS TRIGGER LANGUAGE plpgsql AS $lock$
DECLARE
  v_order_ids UUID[];
  v_order_id UUID;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_order_ids := ARRAY[NEW.order_id];
  ELSIF TG_OP = 'DELETE' THEN
    v_order_ids := ARRAY[OLD.order_id];
  ELSIF TG_OP = 'UPDATE' THEN
    v_order_ids := ARRAY[OLD.order_id, NEW.order_id];
  ELSE
    RAISE EXCEPTION 'Operación no soportada en order_items: %', TG_OP;
  END IF;

  FOR v_order_id IN
    SELECT DISTINCT x FROM unnest(v_order_ids) AS u(x)
    WHERE x IS NOT NULL ORDER BY x
  LOOP
    PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;
  END LOOP;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$lock$;

DROP TRIGGER IF EXISTS trg_order_items_lock_parent ON order_items;
CREATE TRIGGER trg_order_items_lock_parent
BEFORE INSERT OR UPDATE OR DELETE ON order_items
FOR EACH ROW EXECUTE FUNCTION lock_order_item_parent_orders();


-- Auditoría de correcciones excepcionales. DML directo revocado a PUBLIC;
-- la aplicación solo debe recibir EXECUTE sobre correct_order_status tras autenticar al administrador.
CREATE TABLE IF NOT EXISTS order_admin_corrections (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  from_status     TEXT NOT NULL,
  to_status       TEXT NOT NULL,
  actor_id        TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
  reason          TEXT NOT NULL CHECK (length(trim(reason)) >= 10),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at      TIMESTAMPTZ,
  CONSTRAINT uq_admin_correction_order_transition UNIQUE (id, order_id, from_status, to_status)
);
REVOKE ALL ON order_admin_corrections FROM PUBLIC;

CREATE TABLE IF NOT EXISTS order_status_history (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  from_status     TEXT,
  to_status       TEXT NOT NULL,
  actor_type      TEXT NOT NULL CHECK (actor_type IN ('customer', 'assistant', 'staff', 'system')),
  actor_id        TEXT,
  reason          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT order_history_to_status CHECK (to_status IN (
    'draft', 'pending_confirmation', 'confirmed', 'processing', 'ready',
    'dispatched', 'delivered', 'completed', 'cancelled', 'rejected'
  )),
  CONSTRAINT order_history_from_status CHECK (from_status IS NULL OR from_status IN (
    'draft', 'pending_confirmation', 'confirmed', 'processing', 'ready',
    'dispatched', 'delivered', 'completed', 'cancelled', 'rejected'
  ))
);
CREATE INDEX IF NOT EXISTS ix_order_status_history_order_created
  ON order_status_history (order_id, created_at DESC);


CREATE TABLE IF NOT EXISTS order_payment_history (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  from_status     TEXT,
  to_status       TEXT NOT NULL,
  actor_type      TEXT NOT NULL CHECK (actor_type IN ('customer', 'assistant', 'staff', 'system')),
  actor_id        TEXT,
  reason          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payment_history_to_status CHECK (to_status IN (
    'unpaid', 'pending', 'paid', 'failed', 'refunded', 'partially_refunded'
  )),
  CONSTRAINT payment_history_from_status CHECK (from_status IS NULL OR from_status IN (
    'unpaid', 'pending', 'paid', 'failed', 'refunded', 'partially_refunded'
  ))
);
CREATE INDEX IF NOT EXISTS ix_order_payment_history_order_created
  ON order_payment_history (order_id, created_at DESC);

-- Limita solo la inserción inicial; los estados posteriores se gobiernan por transiciones.
CREATE OR REPLACE FUNCTION validate_initial_order_state()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status NOT IN ('draft', 'pending_confirmation') THEN
    RAISE EXCEPTION 'Un pedido debe crearse en draft o pending_confirmation';
  END IF;
  IF NEW.payment_status NOT IN ('unpaid', 'pending') THEN
    RAISE EXCEPTION 'Un pedido debe iniciar con pago unpaid o pending';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_orders_validate_initial_state ON orders;
CREATE TRIGGER trg_orders_validate_initial_state
BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION validate_initial_order_state();

-- Valida transiciones y registra automáticamente cada cambio de estado.
CREATE OR REPLACE FUNCTION validate_and_log_order_status()
RETURNS TRIGGER AS $$
DECLARE
  allowed_transition BOOLEAN := FALSE;
  v_actor_type TEXT;
  v_actor_id TEXT;
  v_reason TEXT;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  allowed_transition :=
    (OLD.status = 'draft' AND NEW.status IN ('pending_confirmation', 'cancelled')) OR
    (OLD.status = 'pending_confirmation' AND NEW.status IN ('confirmed', 'rejected', 'cancelled')) OR
    (OLD.status = 'confirmed' AND NEW.status IN ('processing', 'cancelled')) OR
    (OLD.status = 'processing' AND NEW.status IN ('ready', 'cancelled')) OR
    (OLD.status = 'ready' AND NEW.status IN ('dispatched', 'completed', 'cancelled')) OR
    (OLD.status = 'dispatched' AND NEW.status IN ('delivered', 'completed')) OR
    (OLD.status = 'delivered' AND NEW.status = 'completed');

  IF NOT allowed_transition THEN
    -- Solo la función SECURITY DEFINER puede dejar esta marca de auditoría previa.
    IF NOT EXISTS (
      SELECT 1 FROM order_admin_corrections c
      WHERE c.order_id = OLD.id AND c.from_status = OLD.status
        AND c.to_status = NEW.status AND c.applied_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Transición de pedido no permitida: % -> %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  v_actor_type := COALESCE(NULLIF(current_setting('app.actor_type', TRUE), ''), 'system');
  v_actor_id := NULLIF(current_setting('app.actor_id', TRUE), '');
  v_reason := NULLIF(current_setting('app.reason', TRUE), '');
  IF NOT allowed_transition THEN
    SELECT c.actor_id, c.reason INTO v_actor_id, v_reason
    FROM order_admin_corrections c
    WHERE c.order_id = OLD.id AND c.from_status = OLD.status
      AND c.to_status = NEW.status AND c.applied_at IS NULL
    ORDER BY c.created_at DESC LIMIT 1;
    v_actor_type := 'staff';
  END IF;

  IF v_actor_type NOT IN ('customer', 'assistant', 'staff', 'system') THEN
    RAISE EXCEPTION 'app.actor_type no válido: %', v_actor_type;
  END IF;

  INSERT INTO order_status_history (
    order_id, from_status, to_status, actor_type, actor_id, reason
  ) VALUES (
    NEW.id, OLD.status, NEW.status, v_actor_type, v_actor_id, v_reason
  );
  IF NOT allowed_transition THEN
    UPDATE order_admin_corrections SET applied_at = now()
    WHERE order_id = OLD.id AND from_status = OLD.status AND to_status = NEW.status
      AND applied_at IS NULL;
  END IF;
  NEW.updated_at := now();
  IF NEW.status = 'confirmed' AND NEW.confirmed_at IS NULL THEN
    NEW.confirmed_at := now();
  ELSIF NEW.status = 'cancelled' AND NEW.cancelled_at IS NULL THEN
    NEW.cancelled_at := now();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION log_order_initial_status()
RETURNS TRIGGER AS $$
DECLARE
  v_actor_type TEXT;
  v_actor_id TEXT;
  v_reason TEXT;
BEGIN
  v_actor_type := COALESCE(NULLIF(current_setting('app.actor_type', TRUE), ''), 'system');
  v_actor_id := NULLIF(current_setting('app.actor_id', TRUE), '');
  v_reason := NULLIF(current_setting('app.reason', TRUE), '');
  INSERT INTO order_status_history (
    order_id, from_status, to_status, actor_type, actor_id, reason
  ) VALUES (
    NEW.id, NULL, NEW.status, v_actor_type, v_actor_id, COALESCE(v_reason, 'Creación del pedido')
  );
  INSERT INTO order_payment_history (
    order_id, from_status, to_status, actor_type, actor_id, reason
  ) VALUES (
    NEW.id, NULL, NEW.payment_status, v_actor_type, v_actor_id, 'Estado de pago inicial'
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_orders_validate_and_log_status ON orders;
CREATE TRIGGER trg_orders_validate_and_log_status
BEFORE UPDATE OF status ON orders
FOR EACH ROW EXECUTE FUNCTION validate_and_log_order_status();

-- SECURITY DEFINER: el backend debe autenticar al administrador antes de invocarla.
-- El rol de aplicación no recibe INSERT/UPDATE sobre la tabla de auditoría.
CREATE OR REPLACE FUNCTION correct_order_status(
  p_order_id UUID, p_new_status TEXT, p_actor_id TEXT, p_reason TEXT
) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE v_old_status TEXT;
BEGIN
  IF p_actor_id IS NULL OR length(trim(p_actor_id)) = 0
     OR p_reason IS NULL OR length(trim(p_reason)) < 10 THEN
    RAISE EXCEPTION 'Responsable y motivo (mínimo 10 caracteres) obligatorios';
  END IF;
  SELECT status INTO v_old_status FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pedido no encontrado'; END IF;
  IF p_new_status NOT IN ('draft','pending_confirmation','confirmed','processing','ready',
                          'dispatched','delivered','completed','cancelled','rejected') THEN
    RAISE EXCEPTION 'Estado de destino no válido';
  END IF;
  IF p_new_status = v_old_status THEN RAISE EXCEPTION 'El estado nuevo coincide con el actual'; END IF;
  INSERT INTO public.order_admin_corrections(order_id,from_status,to_status,actor_id,reason)
  VALUES (p_order_id,v_old_status,p_new_status,p_actor_id,trim(p_reason));
  UPDATE public.orders SET status = p_new_status WHERE id = p_order_id;
END;
$$;
REVOKE ALL ON FUNCTION correct_order_status(UUID,TEXT,TEXT,TEXT) FROM PUBLIC;
-- Tras crear el rol real de backend, conceder EXECUTE explícitamente:
-- GRANT EXECUTE ON FUNCTION correct_order_status(UUID,TEXT,TEXT,TEXT) TO almendras_app;

CREATE OR REPLACE FUNCTION validate_and_log_order_payment_status()
RETURNS TRIGGER AS $$
DECLARE
  allowed_transition BOOLEAN := FALSE;
  v_actor_type TEXT;
  v_actor_id TEXT;
  v_reason TEXT;
BEGIN
  IF NEW.payment_status IS NOT DISTINCT FROM OLD.payment_status THEN
    RETURN NEW;
  END IF;

  allowed_transition :=
    (OLD.payment_status = 'unpaid' AND NEW.payment_status IN ('pending', 'paid', 'failed')) OR
    (OLD.payment_status = 'pending' AND NEW.payment_status IN ('unpaid', 'paid', 'failed')) OR
    (OLD.payment_status = 'failed' AND NEW.payment_status IN ('pending', 'paid')) OR
    (OLD.payment_status = 'paid' AND NEW.payment_status IN ('partially_refunded', 'refunded')) OR
    (OLD.payment_status = 'partially_refunded' AND NEW.payment_status = 'refunded');

  IF NOT allowed_transition THEN
    RAISE EXCEPTION 'Transición de pago no permitida: % -> %', OLD.payment_status, NEW.payment_status
      USING ERRCODE = 'check_violation';
  END IF;

  v_actor_type := COALESCE(NULLIF(current_setting('app.actor_type', TRUE), ''), 'system');
  v_actor_id := NULLIF(current_setting('app.actor_id', TRUE), '');
  v_reason := NULLIF(current_setting('app.reason', TRUE), '');
  IF v_actor_type NOT IN ('customer', 'assistant', 'staff', 'system') THEN
    RAISE EXCEPTION 'app.actor_type no válido: %', v_actor_type;
  END IF;

  INSERT INTO order_payment_history (
    order_id, from_status, to_status, actor_type, actor_id, reason
  ) VALUES (
    NEW.id, OLD.payment_status, NEW.payment_status, v_actor_type, v_actor_id, v_reason
  );
  IF NEW.payment_status = 'paid' AND NEW.paid_at IS NULL THEN
    NEW.paid_at := now();
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_orders_validate_and_log_payment_status ON orders;
CREATE TRIGGER trg_orders_validate_and_log_payment_status
BEFORE UPDATE OF payment_status ON orders
FOR EACH ROW EXECUTE FUNCTION validate_and_log_order_payment_status();

DROP TRIGGER IF EXISTS trg_orders_log_initial_status ON orders;
CREATE TRIGGER trg_orders_log_initial_status
AFTER INSERT ON orders
FOR EACH ROW EXECUTE FUNCTION log_order_initial_status();


-- Comprobación diferida: valida el total de líneas al COMMIT, no entre inserciones.
CREATE OR REPLACE FUNCTION assert_order_subtotal_matches_items()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_order_ids UUID[];
  v_order_id UUID;
  v_pricing_status TEXT;
  v_subtotal NUMERIC(12,2);
  v_items_total NUMERIC(12,2);
  v_quote_lines BIGINT;
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    IF TG_OP = 'DELETE' THEN
      v_order_ids := ARRAY[OLD.id];
    ELSE
      v_order_ids := ARRAY[NEW.id];
    END IF;
  ELSIF TG_TABLE_NAME = 'order_items' THEN
    IF TG_OP = 'INSERT' THEN
      v_order_ids := ARRAY[NEW.order_id];
    ELSIF TG_OP = 'DELETE' THEN
      v_order_ids := ARRAY[OLD.order_id];
    ELSIF TG_OP = 'UPDATE' THEN
      v_order_ids := ARRAY[OLD.order_id, NEW.order_id];
    ELSE
      RAISE EXCEPTION 'Operación no soportada en order_items: %', TG_OP;
    END IF;
  ELSE
    RAISE EXCEPTION 'Tabla no soportada en validación de subtotal: %', TG_TABLE_NAME;
  END IF;

  FOR v_order_id IN
    SELECT DISTINCT x FROM unnest(v_order_ids) AS u(x)
    WHERE x IS NOT NULL ORDER BY x
  LOOP
    PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;
    IF NOT FOUND THEN CONTINUE; END IF;

    SELECT pricing_status, subtotal INTO v_pricing_status, v_subtotal
    FROM public.orders WHERE id = v_order_id;

    SELECT COUNT(*) INTO v_quote_lines FROM public.order_items
    WHERE order_id = v_order_id AND pricing_status = 'quote_required';
    IF v_quote_lines > 0 AND v_pricing_status <> 'quote_required' THEN
      RAISE EXCEPTION 'El pedido % contiene líneas quote_required y debe marcarse igual', v_order_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_pricing_status = 'quote_required' THEN CONTINUE; END IF;

    SELECT COALESCE(SUM(line_total),0)::NUMERIC(12,2) INTO v_items_total
    FROM public.order_items WHERE order_id = v_order_id;
    IF v_subtotal IS DISTINCT FROM v_items_total THEN
      RAISE EXCEPTION 'Subtotal del pedido % (%) no coincide con suma de líneas (%)',
        v_order_id, v_subtotal, v_items_total USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_orders_subtotal_deferred ON orders;
CREATE CONSTRAINT TRIGGER trg_orders_subtotal_deferred
AFTER INSERT OR UPDATE ON orders
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION assert_order_subtotal_matches_items();
DROP TRIGGER IF EXISTS trg_order_items_subtotal_deferred ON order_items;
CREATE CONSTRAINT TRIGGER trg_order_items_subtotal_deferred
AFTER INSERT OR UPDATE OR DELETE ON order_items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION assert_order_subtotal_matches_items();

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_customers_updated_at ON customers;
CREATE TRIGGER trg_customers_updated_at BEFORE UPDATE ON customers
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS trg_conversations_updated_at ON conversations;
CREATE TRIGGER trg_conversations_updated_at BEFORE UPDATE ON conversations
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS trg_product_variants_updated_at ON product_variants;
CREATE TRIGGER trg_product_variants_updated_at BEFORE UPDATE ON product_variants
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS trg_orders_updated_at ON orders;
CREATE TRIGGER trg_orders_updated_at BEFORE UPDATE ON orders
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO schema_migrations (version, description)
VALUES ('001_initial_v1.1', 'Esquema revisado: auditoría administrativa, revisiones de catálogo, presupuestos y validaciones diferidas')
ON CONFLICT (version) DO NOTHING;

-- Nota operativa: el webhook debe verificar X-Hub-Signature-256 sobre el cuerpo RAW,
-- persistir/deduplicar eventos en webhook_events y confirmar COMMIT antes de HTTP 200.
-- Este DDL no implementa ni sustituye esa lógica de server.js.
COMMIT;
