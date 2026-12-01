-- Fase B: identidad web verificada, ingestión durable de WhatsApp y outbox.
-- Aditiva. No altera 001/002 ni elimina la barrera de seguridad de 003.
-- Este primer despliegue de integración queda limitado al entorno efímero almendras_test.
BEGIN;

DO $safety$
BEGIN
  IF current_database() <> 'almendras_test' THEN
    RAISE EXCEPTION 'Migración 004 bloqueada: solo se permite en almendras_test (base actual: %)', current_database();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='almendras_order_executor')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='almendras_order_writer') THEN
    RAISE EXCEPTION 'Migración 004 requiere los roles creados por la migración 003';
  END IF;
END
$safety$;

CREATE TABLE IF NOT EXISTS public.web_auth_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164 TEXT NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  code_sha256 CHAR(64) NOT NULL CHECK (code_sha256 ~ '^[0-9a-f]{64}$'),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CONSTRAINT web_auth_challenge_expiry CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS ix_web_auth_challenges_active
  ON public.web_auth_challenges (phone_e164, expires_at DESC)
  WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS public.web_sessions (
  token_sha256 CHAR(64) PRIMARY KEY CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  phone_e164 TEXT NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT web_session_expiry CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS ix_web_sessions_customer_expiry
  ON public.web_sessions (customer_id, expires_at DESC)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS public.notification_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  aggregate_type TEXT NOT NULL CHECK (aggregate_type IN ('order', 'web_auth_challenge', 'whatsapp_reply')),
  aggregate_id UUID NOT NULL,
  order_id UUID REFERENCES public.orders(id) ON DELETE CASCADE,
  challenge_id UUID REFERENCES public.web_auth_challenges(id) ON DELETE CASCADE,
  webhook_event_id UUID REFERENCES public.webhook_events(id) ON DELETE CASCADE,
  message_id UUID NOT NULL UNIQUE REFERENCES public.messages(id) ON DELETE CASCADE,
  recipient_e164 TEXT NOT NULL CHECK (recipient_e164 ~ '^[1-9][0-9]{7,14}$'),
  idempotency_key TEXT NOT NULL UNIQUE,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'sending', 'retry', 'sent', 'dead', 'reconciliation_required')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 20),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by TEXT,
  locked_until TIMESTAMPTZ,
  provider_message_id TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  CONSTRAINT notification_outbox_aggregate CHECK (
    (aggregate_type='order' AND order_id IS NOT NULL AND challenge_id IS NULL AND aggregate_id=order_id)
    OR
    (aggregate_type='web_auth_challenge' AND challenge_id IS NOT NULL AND order_id IS NULL AND webhook_event_id IS NULL AND aggregate_id=challenge_id)
    OR
    (aggregate_type='whatsapp_reply' AND webhook_event_id IS NOT NULL AND order_id IS NULL AND challenge_id IS NULL AND aggregate_id=webhook_event_id)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_outbox_provider_message
  ON public.notification_outbox(provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_notification_outbox_ready
  ON public.notification_outbox(available_at,created_at)
  WHERE status IN ('queued','retry');
CREATE INDEX IF NOT EXISTS ix_notification_outbox_expired_lock
  ON public.notification_outbox(locked_until)
  WHERE status='sending';

-- El ejecutor SECURITY DEFINER conserva los permisos mínimos y el rol de aplicación
-- solo recibe EXECUTE sobre las funciones explícitas.
GRANT SELECT, INSERT ON public.customers TO almendras_order_executor;
GRANT SELECT, INSERT, UPDATE ON public.conversations TO almendras_order_executor;
GRANT SELECT, INSERT, UPDATE ON public.messages TO almendras_order_executor;
GRANT SELECT, INSERT, UPDATE ON public.webhook_events TO almendras_order_executor;
GRANT SELECT, INSERT, UPDATE ON public.web_auth_challenges TO almendras_order_executor;
GRANT SELECT, INSERT, UPDATE ON public.web_sessions TO almendras_order_executor;
GRANT SELECT, INSERT, UPDATE ON public.notification_outbox TO almendras_order_executor;

CREATE OR REPLACE FUNCTION public.resolve_whatsapp_customer(p_phone_e164 TEXT)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE v_customer_id UUID;
BEGIN
  IF p_phone_e164 IS NULL OR p_phone_e164 !~ '^\+[1-9][0-9]{7,14}$' THEN
    RAISE EXCEPTION 'Teléfono remitente no válido';
  END IF;
  INSERT INTO public.customers(phone_e164)
  VALUES(p_phone_e164)
  ON CONFLICT (phone_e164) WHERE phone_e164 IS NOT NULL DO NOTHING
  RETURNING id INTO v_customer_id;
  IF v_customer_id IS NULL THEN
    SELECT id INTO v_customer_id FROM public.customers WHERE phone_e164=p_phone_e164;
  END IF;
  RETURN v_customer_id;
END
$function$;

CREATE OR REPLACE FUNCTION public.ensure_whatsapp_conversation(
  p_customer_id UUID, p_phone_e164 TEXT, p_phone_number_id TEXT
)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE v_conversation_id UUID; v_existing_customer UUID;
BEGIN
  IF p_customer_id IS NULL OR p_phone_e164 IS NULL OR p_phone_e164 !~ '^\+[1-9][0-9]{7,14}$'
     OR p_phone_number_id IS NULL OR length(p_phone_number_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'Contexto de conversación WhatsApp no válido';
  END IF;
  INSERT INTO public.conversations(customer_id,channel,provider,provider_account_id,external_conversation_id)
  VALUES(p_customer_id,'whatsapp','whatsapp_cloud',p_phone_number_id,substr(p_phone_e164,2))
  ON CONFLICT (channel,provider_account_id,external_conversation_id)
    WHERE external_conversation_id IS NOT NULL
  DO UPDATE SET customer_id=COALESCE(conversations.customer_id,EXCLUDED.customer_id),
                updated_at=now()
  RETURNING id,customer_id INTO v_conversation_id,v_existing_customer;
  IF v_existing_customer IS DISTINCT FROM p_customer_id THEN
    RAISE EXCEPTION 'La conversación WhatsApp ya está vinculada a otro cliente';
  END IF;
  RETURN v_conversation_id;
END
$function$;

CREATE OR REPLACE FUNCTION public.register_whatsapp_inbound(
  p_phone_e164 TEXT,
  p_phone_number_id TEXT,
  p_provider_message_id TEXT,
  p_message_type TEXT,
  p_body TEXT,
  p_payload JSONB,
  p_payload_sha256 TEXT
)
RETURNS TABLE(event_id UUID,message_id UUID,conversation_id UUID,customer_id UUID,inserted BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE
  v_customer_id UUID;
  v_conversation_id UUID;
  v_event_id UUID;
  v_message_id UUID;
  v_inserted BOOLEAN := FALSE;
BEGIN
  IF p_phone_e164 IS NULL OR p_phone_e164 !~ '^\+[1-9][0-9]{7,14}$'
     OR p_phone_number_id IS NULL OR length(p_phone_number_id) NOT BETWEEN 1 AND 128
     OR p_provider_message_id IS NULL OR length(p_provider_message_id) NOT BETWEEN 1 AND 255
     OR p_message_type NOT IN ('text','image','video','audio','document','sticker','location','contacts','interactive','unknown')
     OR p_payload_sha256 IS NULL OR p_payload_sha256 !~ '^[0-9a-f]{64}$'
     OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Mensaje entrante WhatsApp no válido';
  END IF;
  v_customer_id := public.resolve_whatsapp_customer(p_phone_e164);
  v_conversation_id := public.ensure_whatsapp_conversation(v_customer_id,p_phone_e164,p_phone_number_id);

  INSERT INTO public.webhook_events(provider,provider_account_id,provider_event_id,dedupe_key,event_type,payload_hash,payload)
  VALUES('whatsapp_cloud',p_phone_number_id,p_provider_message_id,p_provider_message_id,
         'whatsapp_message',p_payload_sha256,p_payload)
  ON CONFLICT (provider,provider_account_id,dedupe_key) DO NOTHING
  RETURNING id INTO v_event_id;

  IF v_event_id IS NOT NULL THEN
    INSERT INTO public.messages(
      conversation_id,provider,provider_account_id,provider_message_id,direction,
      message_type,body,metadata,delivery_status
    ) VALUES(
      v_conversation_id,'whatsapp_cloud',p_phone_number_id,p_provider_message_id,'inbound',
      p_message_type,LEFT(COALESCE(p_body,''),2000),
      jsonb_build_object('verified_sender',true),CASE WHEN p_message_type='text' THEN 'received' ELSE 'unsupported' END
    ) RETURNING id INTO v_message_id;
    v_inserted := TRUE;
    UPDATE public.webhook_events
    SET payload = p_payload || jsonb_build_object(
      'event_id',v_event_id,'message_id',v_message_id,'conversation_id',v_conversation_id,
      'customer_id',v_customer_id,'phone_e164',p_phone_e164,'phone_number_id',p_phone_number_id
    )
    WHERE id=v_event_id;
  ELSE
    SELECT we.id,m.id INTO v_event_id,v_message_id
    FROM public.webhook_events we
    LEFT JOIN public.messages m
      ON m.provider='whatsapp_cloud' AND m.provider_account_id=p_phone_number_id
     AND m.provider_message_id=p_provider_message_id
    WHERE we.provider='whatsapp_cloud' AND we.provider_account_id=p_phone_number_id
      AND we.dedupe_key=p_provider_message_id;
  END IF;
  RETURN QUERY SELECT v_event_id,v_message_id,v_conversation_id,v_customer_id,v_inserted;
END
$function$;

CREATE OR REPLACE FUNCTION public.claim_whatsapp_events(p_worker TEXT,p_limit INTEGER DEFAULT 20)
RETURNS TABLE(event_id UUID,payload JSONB,attempts INTEGER)
LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
  WITH picked AS (
    SELECT id FROM public.webhook_events
    WHERE provider='whatsapp_cloud'
      AND (status IN ('pending','retry') OR (status='processing' AND locked_until < now()))
      AND available_at <= now() AND attempts < max_attempts
    ORDER BY received_at,id
    FOR UPDATE SKIP LOCKED LIMIT LEAST(GREATEST(p_limit,1),100)
  ),
  claimed AS (
    UPDATE public.webhook_events e
    SET status='processing',attempts=e.attempts+1,locked_by=p_worker,
        locked_until=now()+interval '2 minutes',last_error=NULL
    FROM picked WHERE e.id=picked.id
    RETURNING e.id,e.payload,e.attempts
  )
  SELECT id,payload,attempts FROM claimed
$function$;

CREATE OR REPLACE FUNCTION public.finish_whatsapp_event(
  p_event_id UUID,p_worker TEXT,p_outcome TEXT,p_error TEXT DEFAULT NULL,p_delay_seconds INTEGER DEFAULT 60
)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE v_rows INTEGER;
BEGIN
  IF p_outcome NOT IN ('processed','retry','dead') THEN RAISE EXCEPTION 'Estado de webhook no válido'; END IF;
  UPDATE public.webhook_events
  SET status=p_outcome,processed_at=CASE WHEN p_outcome='processed' THEN now() ELSE NULL END,
      available_at=CASE WHEN p_outcome='retry' THEN now()+make_interval(secs=>LEAST(GREATEST(p_delay_seconds,5),3600)) ELSE available_at END,
      locked_by=NULL,locked_until=NULL,last_error=LEFT(p_error,2000)
  WHERE id=p_event_id AND status='processing' AND locked_by=p_worker;
  GET DIAGNOSTICS v_rows=ROW_COUNT;
  RETURN v_rows=1;
END
$function$;

CREATE OR REPLACE FUNCTION public.create_web_auth_challenge(
  p_phone_e164 TEXT,p_phone_number_id TEXT,p_code_sha256 TEXT,p_message_body TEXT
)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE v_challenge_id UUID; v_conversation_id UUID; v_message_id UUID;
BEGIN
  IF p_phone_e164 IS NULL OR p_phone_e164 !~ '^\+[1-9][0-9]{7,14}$'
     OR p_phone_number_id IS NULL OR length(p_phone_number_id) NOT BETWEEN 1 AND 128
     OR p_code_sha256 IS NULL OR p_code_sha256 !~ '^[0-9a-f]{64}$'
     OR p_message_body IS NULL OR length(p_message_body) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Solicitud de verificación no válida';
  END IF;
  IF (SELECT count(*) FROM public.web_auth_challenges
      WHERE phone_e164=p_phone_e164 AND created_at>now()-interval '1 hour') >= 3 THEN
    RAISE EXCEPTION 'Se ha alcanzado el límite de códigos de verificación para este teléfono';
  END IF;
  UPDATE public.web_auth_challenges SET consumed_at=now()
  WHERE phone_e164=p_phone_e164 AND consumed_at IS NULL;
  INSERT INTO public.web_auth_challenges(phone_e164,code_sha256,expires_at)
  VALUES(p_phone_e164,p_code_sha256,now()+interval '10 minutes')
  RETURNING id INTO v_challenge_id;
  INSERT INTO public.conversations(customer_id,channel,provider,provider_account_id,external_conversation_id)
  VALUES(NULL,'whatsapp','whatsapp_cloud',p_phone_number_id,substr(p_phone_e164,2))
  ON CONFLICT (channel,provider_account_id,external_conversation_id)
    WHERE external_conversation_id IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_conversation_id;
  IF v_conversation_id IS NULL THEN
    SELECT id INTO v_conversation_id FROM public.conversations
    WHERE channel='whatsapp' AND provider_account_id=p_phone_number_id
      AND external_conversation_id=substr(p_phone_e164,2);
  END IF;
  INSERT INTO public.messages(
    conversation_id,provider,provider_account_id,idempotency_key,direction,
    message_type,body,metadata,delivery_status
  ) VALUES(
    v_conversation_id,'whatsapp_cloud',p_phone_number_id,'web-auth:'||v_challenge_id,
    'outbound','text',p_message_body,jsonb_build_object('kind','web_auth_challenge'),'queued'
  ) RETURNING id INTO v_message_id;
  INSERT INTO public.notification_outbox(
    aggregate_type,aggregate_id,challenge_id,message_id,recipient_e164,idempotency_key,payload
  ) VALUES(
    'web_auth_challenge',v_challenge_id,v_challenge_id,v_message_id,substr(p_phone_e164,2),
    'web-auth:'||v_challenge_id,jsonb_build_object('kind','web_auth_challenge')
  );
  RETURN v_challenge_id;
END
$function$;

CREATE OR REPLACE FUNCTION public.verify_web_auth_challenge(
  p_challenge_id UUID,p_phone_e164 TEXT,p_code_sha256 TEXT,p_session_sha256 TEXT
)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE v_phone TEXT; v_customer_id UUID; v_code_sha256 CHAR(64); v_attempts INTEGER; v_max_attempts INTEGER;
BEGIN
  SELECT phone_e164,code_sha256,attempts,max_attempts
  INTO v_phone,v_code_sha256,v_attempts,v_max_attempts
  FROM public.web_auth_challenges
  WHERE id=p_challenge_id AND consumed_at IS NULL AND expires_at>now()
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_phone IS DISTINCT FROM p_phone_e164 OR v_code_sha256 IS DISTINCT FROM p_code_sha256 THEN
    UPDATE public.web_auth_challenges SET attempts=attempts+1,
      consumed_at=CASE WHEN attempts+1>=max_attempts THEN now() ELSE consumed_at END
    WHERE id=p_challenge_id;
    RETURN NULL;
  END IF;
  IF v_attempts>=v_max_attempts OR p_session_sha256 IS NULL OR p_session_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  UPDATE public.web_auth_challenges SET consumed_at=now() WHERE id=p_challenge_id;
  v_customer_id := public.resolve_whatsapp_customer(v_phone);
  IF EXISTS (
    SELECT 1 FROM public.conversations
    WHERE channel='whatsapp' AND external_conversation_id=substr(v_phone,2)
      AND customer_id IS NOT NULL AND customer_id<>v_customer_id
  ) THEN
    RAISE EXCEPTION 'El teléfono ya está vinculado a una identidad de cliente incompatible';
  END IF;
  UPDATE public.conversations SET customer_id=v_customer_id,updated_at=now()
  WHERE channel='whatsapp' AND external_conversation_id=substr(v_phone,2)
    AND customer_id IS NULL;
  INSERT INTO public.web_sessions(token_sha256,customer_id,phone_e164,expires_at)
  VALUES(p_session_sha256,v_customer_id,v_phone,now()+interval '12 hours');
  RETURN v_customer_id;
END
$function$;

CREATE OR REPLACE FUNCTION public.resolve_web_session(p_session_sha256 TEXT)
RETURNS TABLE(customer_id UUID,phone_e164 TEXT)
LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
  SELECT s.customer_id,s.phone_e164 FROM public.web_sessions s
  WHERE s.token_sha256=p_session_sha256 AND s.revoked_at IS NULL AND s.expires_at>now()
$function$;

CREATE OR REPLACE FUNCTION public.enqueue_order_notification(
  p_order_id UUID,p_conversation_id UUID,p_phone_number_id TEXT,p_recipient_e164 TEXT,p_message_body TEXT
)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE v_customer UUID; v_message_id UUID; v_outbox_id UUID; v_key TEXT;
BEGIN
  SELECT customer_id INTO v_customer FROM public.orders WHERE id=p_order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pedido inexistente'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.conversations WHERE id=p_conversation_id AND customer_id=v_customer) THEN
    RAISE EXCEPTION 'La conversación no pertenece al cliente del pedido';
  END IF;
  IF p_recipient_e164 IS NULL OR p_recipient_e164 !~ '^[1-9][0-9]{7,14}$'
     OR p_phone_number_id IS NULL OR length(p_phone_number_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'Destino de notificación no válido';
  END IF;
  v_key := 'order-confirmation:'||p_order_id::TEXT;
  INSERT INTO public.messages(
    conversation_id,provider,provider_account_id,idempotency_key,direction,
    message_type,body,metadata,delivery_status
  ) VALUES(
    p_conversation_id,'whatsapp_cloud',p_phone_number_id,v_key,'outbound','text',
    LEFT(p_message_body,4096),jsonb_build_object('order_id',p_order_id,'kind','order_confirmation'),'queued'
  )
  ON CONFLICT (provider,provider_account_id,idempotency_key) WHERE idempotency_key IS NOT NULL
  DO NOTHING RETURNING id INTO v_message_id;
  IF v_message_id IS NULL THEN
    SELECT id INTO v_message_id FROM public.messages
    WHERE provider='whatsapp_cloud' AND provider_account_id=p_phone_number_id AND idempotency_key=v_key;
  END IF;
  INSERT INTO public.notification_outbox(
    aggregate_type,aggregate_id,order_id,message_id,recipient_e164,idempotency_key,payload
  ) VALUES('order',p_order_id,p_order_id,v_message_id,p_recipient_e164,v_key,
           jsonb_build_object('kind','order_confirmation','order_id',p_order_id))
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_outbox_id;
  IF v_outbox_id IS NULL THEN SELECT id INTO v_outbox_id FROM public.notification_outbox WHERE idempotency_key=v_key; END IF;
  RETURN v_outbox_id;
END
$function$;

CREATE OR REPLACE FUNCTION public.enqueue_whatsapp_reply(
  p_event_id UUID,p_conversation_id UUID,p_phone_number_id TEXT,p_recipient_e164 TEXT,p_message_body TEXT
)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE v_message_id UUID; v_outbox_id UUID; v_key TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.webhook_events WHERE id=p_event_id AND provider='whatsapp_cloud') THEN
    RAISE EXCEPTION 'Evento WhatsApp inexistente';
  END IF;
  IF p_recipient_e164 IS NULL OR p_recipient_e164 !~ '^[1-9][0-9]{7,14}$'
     OR p_phone_number_id IS NULL OR length(p_phone_number_id) NOT BETWEEN 1 AND 128
     OR p_message_body IS NULL OR length(p_message_body)=0 THEN
    RAISE EXCEPTION 'Respuesta WhatsApp no válida';
  END IF;
  v_key := 'wa-reply:'||p_event_id::TEXT;
  INSERT INTO public.messages(
    conversation_id,provider,provider_account_id,idempotency_key,direction,
    message_type,body,metadata,delivery_status
  ) VALUES(
    p_conversation_id,'whatsapp_cloud',p_phone_number_id,v_key,'outbound','text',
    LEFT(p_message_body,4096),jsonb_build_object('webhook_event_id',p_event_id,'kind','assistant_reply'),'queued'
  )
  ON CONFLICT (provider,provider_account_id,idempotency_key) WHERE idempotency_key IS NOT NULL
  DO NOTHING RETURNING id INTO v_message_id;
  IF v_message_id IS NULL THEN
    SELECT id INTO v_message_id FROM public.messages
    WHERE provider='whatsapp_cloud' AND provider_account_id=p_phone_number_id AND idempotency_key=v_key;
  END IF;
  INSERT INTO public.notification_outbox(
    aggregate_type,aggregate_id,webhook_event_id,message_id,recipient_e164,idempotency_key,payload
  ) VALUES('whatsapp_reply',p_event_id,p_event_id,v_message_id,p_recipient_e164,v_key,
           jsonb_build_object('kind','assistant_reply','webhook_event_id',p_event_id))
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_outbox_id;
  IF v_outbox_id IS NULL THEN SELECT id INTO v_outbox_id FROM public.notification_outbox WHERE idempotency_key=v_key; END IF;
  RETURN v_outbox_id;
END
$function$;

CREATE OR REPLACE FUNCTION public.claim_notification_outbox(p_worker TEXT,p_limit INTEGER DEFAULT 20)
RETURNS TABLE(outbox_id UUID,message_id UUID,recipient_e164 TEXT,message_body TEXT,attempts INTEGER,aggregate_type TEXT,aggregate_id UUID)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
BEGIN
  -- A worker crash after Graph accepted the request is ambiguous. Never resend
  -- an expired "sending" lease automatically; leave it for reconciliation.
  WITH expired AS (
    UPDATE public.notification_outbox
    SET status='reconciliation_required',locked_by=NULL,locked_until=NULL,
        last_error=COALESCE(last_error,'El worker perdió el lease durante un envío; conciliación manual requerida')
    WHERE status='sending' AND locked_until<now()
    RETURNING notification_outbox.message_id AS expired_message_id
  )
  UPDATE public.messages m SET delivery_status='reconciliation_required',
    error_detail='El worker perdió el lease durante un envío; conciliación manual requerida'
  FROM expired e WHERE m.id=e.expired_message_id;

  RETURN QUERY
  WITH picked AS (
    SELECT o.id FROM public.notification_outbox o
    WHERE o.status IN ('queued','retry')
      AND o.available_at<=now() AND o.attempts<o.max_attempts
    ORDER BY o.created_at,o.id
    FOR UPDATE OF o SKIP LOCKED LIMIT LEAST(GREATEST(p_limit,1),100)
  ),
  claimed AS (
    UPDATE public.notification_outbox o
    SET status='sending',attempts=o.attempts+1,locked_by=p_worker,
        locked_until=now()+interval '2 minutes',last_error=NULL
    FROM picked WHERE o.id=picked.id
    RETURNING o.id,o.message_id,o.recipient_e164,o.attempts,o.aggregate_type,o.aggregate_id
  ),
  marked AS (
    UPDATE public.messages m SET delivery_status='sending',send_attempts=m.send_attempts+1
    FROM claimed c WHERE m.id=c.message_id
    RETURNING m.id
  )
  SELECT c.id,c.message_id,c.recipient_e164,m.body,c.attempts,c.aggregate_type,c.aggregate_id
  FROM claimed c JOIN public.messages m ON m.id=c.message_id;
END
$function$;

CREATE OR REPLACE FUNCTION public.complete_notification_outbox(
  p_outbox_id UUID,p_worker TEXT,p_provider_message_id TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE v_message UUID; v_rows INTEGER;
BEGIN
  UPDATE public.notification_outbox
  SET status='sent',provider_message_id=p_provider_message_id,sent_at=now(),
      locked_by=NULL,locked_until=NULL,last_error=NULL
  WHERE id=p_outbox_id AND status='sending' AND locked_by=p_worker
  RETURNING message_id INTO v_message;
  IF v_message IS NULL THEN RETURN FALSE; END IF;
  UPDATE public.messages SET delivery_status='sent',provider_message_id=p_provider_message_id,sent_at=now()
  WHERE id=v_message;
  RETURN TRUE;
END
$function$;

CREATE OR REPLACE FUNCTION public.fail_notification_outbox(
  p_outbox_id UUID,p_worker TEXT,p_error TEXT,p_retryable BOOLEAN,p_ambiguous BOOLEAN DEFAULT FALSE
)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE v_message UUID; v_status TEXT; v_rows INTEGER;
BEGIN
  UPDATE public.notification_outbox
  SET status=CASE WHEN p_ambiguous THEN 'reconciliation_required'
                  WHEN p_retryable AND attempts<max_attempts THEN 'retry' ELSE 'dead' END,
      available_at=CASE WHEN p_retryable AND NOT p_ambiguous AND attempts<max_attempts
                        THEN now()+make_interval(secs=>LEAST(3600,15*power(2,LEAST(attempts,8))::INTEGER))
                        ELSE available_at END,
      last_error=LEFT(COALESCE(p_error,'Error desconocido'),2000),
      locked_by=NULL,locked_until=NULL
  WHERE id=p_outbox_id AND status='sending' AND locked_by=p_worker
  RETURNING message_id,status INTO v_message,v_status;
  IF v_message IS NULL THEN RETURN FALSE; END IF;
  UPDATE public.messages SET
    delivery_status=CASE WHEN v_status='retry' THEN 'queued'
                         WHEN v_status='dead' THEN 'failed'
                         ELSE 'reconciliation_required' END,
    error_detail=LEFT(COALESCE(p_error,'Error desconocido'),2000)
  WHERE id=v_message;
  RETURN TRUE;
END
$function$;

-- Propiedad sin LOGIN y permisos de ejecución explícitos para el rol de aplicación.
GRANT CREATE ON SCHEMA public TO almendras_order_executor;
ALTER FUNCTION public.resolve_whatsapp_customer(TEXT) OWNER TO almendras_order_executor;
ALTER FUNCTION public.ensure_whatsapp_conversation(UUID,TEXT,TEXT) OWNER TO almendras_order_executor;
ALTER FUNCTION public.register_whatsapp_inbound(TEXT,TEXT,TEXT,TEXT,TEXT,JSONB,TEXT) OWNER TO almendras_order_executor;
ALTER FUNCTION public.claim_whatsapp_events(TEXT,INTEGER) OWNER TO almendras_order_executor;
ALTER FUNCTION public.finish_whatsapp_event(UUID,TEXT,TEXT,TEXT,INTEGER) OWNER TO almendras_order_executor;
ALTER FUNCTION public.create_web_auth_challenge(TEXT,TEXT,TEXT,TEXT) OWNER TO almendras_order_executor;
ALTER FUNCTION public.verify_web_auth_challenge(UUID,TEXT,TEXT,TEXT) OWNER TO almendras_order_executor;
ALTER FUNCTION public.resolve_web_session(TEXT) OWNER TO almendras_order_executor;
ALTER FUNCTION public.enqueue_order_notification(UUID,UUID,TEXT,TEXT,TEXT) OWNER TO almendras_order_executor;
ALTER FUNCTION public.enqueue_whatsapp_reply(UUID,UUID,TEXT,TEXT,TEXT) OWNER TO almendras_order_executor;
ALTER FUNCTION public.claim_notification_outbox(TEXT,INTEGER) OWNER TO almendras_order_executor;
ALTER FUNCTION public.complete_notification_outbox(UUID,TEXT,TEXT) OWNER TO almendras_order_executor;
ALTER FUNCTION public.fail_notification_outbox(UUID,TEXT,TEXT,BOOLEAN,BOOLEAN) OWNER TO almendras_order_executor;
REVOKE CREATE ON SCHEMA public FROM almendras_order_executor;

REVOKE ALL ON public.web_auth_challenges,public.web_sessions,public.notification_outbox FROM PUBLIC,almendras_order_writer;
REVOKE ALL ON FUNCTION public.resolve_whatsapp_customer(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.ensure_whatsapp_conversation(UUID,TEXT,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.register_whatsapp_inbound(TEXT,TEXT,TEXT,TEXT,TEXT,JSONB,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_whatsapp_events(TEXT,INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finish_whatsapp_event(UUID,TEXT,TEXT,TEXT,INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_web_auth_challenge(TEXT,TEXT,TEXT,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.verify_web_auth_challenge(UUID,TEXT,TEXT,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_web_session(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enqueue_order_notification(UUID,UUID,TEXT,TEXT,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enqueue_whatsapp_reply(UUID,UUID,TEXT,TEXT,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_notification_outbox(TEXT,INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.complete_notification_outbox(UUID,TEXT,TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fail_notification_outbox(UUID,TEXT,TEXT,BOOLEAN,BOOLEAN) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.resolve_whatsapp_customer(TEXT) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.ensure_whatsapp_conversation(UUID,TEXT,TEXT) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.register_whatsapp_inbound(TEXT,TEXT,TEXT,TEXT,TEXT,JSONB,TEXT) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.claim_whatsapp_events(TEXT,INTEGER) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.finish_whatsapp_event(UUID,TEXT,TEXT,TEXT,INTEGER) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.create_web_auth_challenge(TEXT,TEXT,TEXT,TEXT) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.verify_web_auth_challenge(UUID,TEXT,TEXT,TEXT) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.resolve_web_session(TEXT) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.enqueue_order_notification(UUID,UUID,TEXT,TEXT,TEXT) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.enqueue_whatsapp_reply(UUID,UUID,TEXT,TEXT,TEXT) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.claim_notification_outbox(TEXT,INTEGER) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.complete_notification_outbox(UUID,TEXT,TEXT) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.fail_notification_outbox(UUID,TEXT,TEXT,BOOLEAN,BOOLEAN) TO almendras_order_writer;

INSERT INTO public.schema_migrations(version,description)
VALUES('004_phase_b_identity_outbox','Identidad web verificada por OTP, deduplicación durable de WhatsApp y outbox transaccional')
ON CONFLICT(version) DO NOTHING;

COMMIT;
