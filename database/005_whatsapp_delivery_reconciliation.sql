-- Fase C: recepción idempotente y conciliación de estados de entrega de WhatsApp Cloud API.
-- Aditiva: no modifica ni sustituye las migraciones 001–004.
BEGIN;

DO $safety$
BEGIN
  IF current_database() <> 'almendras_test' THEN
    RAISE EXCEPTION 'Migración 005 bloqueada: solo se permite en almendras_test (base actual: %)', current_database();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='almendras_order_executor')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='almendras_order_writer') THEN
    RAISE EXCEPTION 'Migración 005 requiere los roles creados por la migración 003';
  END IF;
END
$safety$;

CREATE TABLE IF NOT EXISTS public.whatsapp_delivery_status_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL DEFAULT 'whatsapp_cloud' CHECK (provider='whatsapp_cloud'),
  provider_account_id TEXT NOT NULL,
  provider_message_id TEXT NOT NULL,
  recipient_e164 TEXT NOT NULL CHECK (recipient_e164 ~ '^[1-9][0-9]{7,14}$'),
  status TEXT NOT NULL CHECK (status IN ('sent','delivered','read','failed')),
  event_timestamp TIMESTAMPTZ NOT NULL,
  payload_sha256 CHAR(64) NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload)='object'),
  matched_message_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_whatsapp_delivery_status_event UNIQUE(provider,provider_account_id,payload_sha256)
);
CREATE INDEX IF NOT EXISTS ix_whatsapp_delivery_status_unmatched
  ON public.whatsapp_delivery_status_events(provider_account_id,provider_message_id,event_timestamp)
  WHERE matched_message_id IS NULL;
CREATE INDEX IF NOT EXISTS ix_whatsapp_delivery_status_message
  ON public.whatsapp_delivery_status_events(matched_message_id,event_timestamp DESC)
  WHERE matched_message_id IS NOT NULL;

GRANT SELECT,INSERT,UPDATE ON public.whatsapp_delivery_status_events TO almendras_order_executor;

CREATE OR REPLACE FUNCTION public.reconcile_whatsapp_delivery_statuses(p_limit INTEGER DEFAULT 100)
RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE
  v_event RECORD;
  v_count INTEGER := 0;
  v_error_code TEXT;
  v_error_detail TEXT;
BEGIN
  FOR v_event IN
    SELECT e.id,e.provider_account_id,e.provider_message_id,e.status,e.event_timestamp,e.payload,m.id AS message_id
    FROM public.whatsapp_delivery_status_events e
    JOIN public.messages m
      ON m.provider='whatsapp_cloud'
     AND m.provider_account_id=e.provider_account_id
     AND m.provider_message_id=e.provider_message_id
     AND m.direction='outbound'
    WHERE e.matched_message_id IS NULL
    ORDER BY e.event_timestamp,e.id
    FOR UPDATE OF e SKIP LOCKED
    LIMIT LEAST(GREATEST(COALESCE(p_limit,100),1),500)
  LOOP
    v_error_code := NULLIF(v_event.payload #>> '{errors,0,code}','');
    v_error_detail := NULLIF(v_event.payload #>> '{errors,0,message}','');

    UPDATE public.whatsapp_delivery_status_events
      SET matched_message_id=v_event.message_id
      WHERE id=v_event.id AND matched_message_id IS NULL;

    UPDATE public.messages m
    SET delivery_status = CASE
          WHEN m.delivery_status='failed' THEN 'failed'
          WHEN (CASE m.delivery_status WHEN 'read' THEN 3 WHEN 'delivered' THEN 2 WHEN 'sent' THEN 1 ELSE 0 END)
             > (CASE v_event.status WHEN 'read' THEN 3 WHEN 'delivered' THEN 2 WHEN 'sent' THEN 1 ELSE 4 END)
            THEN m.delivery_status
          ELSE v_event.status
        END,
        sent_at = CASE WHEN v_event.status IN ('sent','delivered','read')
                       THEN COALESCE(GREATEST(m.sent_at,v_event.event_timestamp),v_event.event_timestamp) ELSE m.sent_at END,
        delivered_at = CASE WHEN v_event.status IN ('delivered','read')
                            THEN COALESCE(GREATEST(m.delivered_at,v_event.event_timestamp),v_event.event_timestamp) ELSE m.delivered_at END,
        read_at = CASE WHEN v_event.status='read'
                       THEN COALESCE(GREATEST(m.read_at,v_event.event_timestamp),v_event.event_timestamp) ELSE m.read_at END,
        error_code = CASE WHEN v_event.status='failed' THEN COALESCE(v_error_code,m.error_code) ELSE m.error_code END,
        error_detail = CASE WHEN v_event.status='failed' THEN COALESCE(v_error_detail,m.error_detail) ELSE m.error_detail END
    WHERE m.id=v_event.message_id;

    UPDATE public.notification_outbox o
    SET status=CASE WHEN v_event.status='failed' THEN 'dead' ELSE 'sent' END,
        provider_message_id=COALESCE(o.provider_message_id,v_event.provider_message_id),
        sent_at=COALESCE(o.sent_at,v_event.event_timestamp),
        locked_by=NULL,locked_until=NULL,
        last_error=CASE WHEN v_event.status='failed' THEN LEFT(COALESCE(v_error_detail,v_error_code,'Meta informó de un fallo de entrega'),2000) ELSE NULL END
    WHERE o.message_id=v_event.message_id
      AND o.status IN ('sending','reconciliation_required','queued','retry','sent');

    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END
$function$;

CREATE OR REPLACE FUNCTION public.record_whatsapp_delivery_status(
  p_provider_account_id TEXT,
  p_provider_message_id TEXT,
  p_recipient_e164 TEXT,
  p_status TEXT,
  p_event_timestamp TIMESTAMPTZ,
  p_payload_sha256 TEXT,
  p_payload JSONB
)
RETURNS TABLE(event_id UUID,inserted BOOLEAN,matched BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $function$
DECLARE
  v_id UUID;
  v_inserted BOOLEAN := FALSE;
BEGIN
  IF p_provider_account_id IS NULL OR length(p_provider_account_id) NOT BETWEEN 1 AND 128
     OR p_provider_message_id IS NULL OR length(p_provider_message_id) NOT BETWEEN 1 AND 255
     OR p_recipient_e164 IS NULL OR p_recipient_e164 !~ '^[1-9][0-9]{7,14}$'
     OR p_status NOT IN ('sent','delivered','read','failed')
     OR p_event_timestamp IS NULL
     OR p_payload_sha256 IS NULL OR p_payload_sha256 !~ '^[0-9a-f]{64}$'
     OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Estado de entrega WhatsApp no válido';
  END IF;

  INSERT INTO public.whatsapp_delivery_status_events(
    provider_account_id,provider_message_id,recipient_e164,status,event_timestamp,payload_sha256,payload
  ) VALUES(
    p_provider_account_id,p_provider_message_id,p_recipient_e164,p_status,p_event_timestamp,p_payload_sha256,p_payload
  )
  ON CONFLICT(provider,provider_account_id,payload_sha256) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NOT NULL THEN
    v_inserted := TRUE;
  ELSE
    SELECT e.id INTO v_id FROM public.whatsapp_delivery_status_events e
    WHERE e.provider='whatsapp_cloud' AND e.provider_account_id=p_provider_account_id
      AND e.payload_sha256=p_payload_sha256;
  END IF;

  PERFORM public.reconcile_whatsapp_delivery_statuses(100);
  RETURN QUERY
    SELECT v_id,v_inserted,(SELECT e.matched_message_id IS NOT NULL
      FROM public.whatsapp_delivery_status_events e WHERE e.id=v_id);
END
$function$;

ALTER FUNCTION public.reconcile_whatsapp_delivery_statuses(INTEGER) OWNER TO almendras_order_executor;
ALTER FUNCTION public.record_whatsapp_delivery_status(TEXT,TEXT,TEXT,TEXT,TIMESTAMPTZ,TEXT,JSONB) OWNER TO almendras_order_executor;
REVOKE ALL ON FUNCTION public.reconcile_whatsapp_delivery_statuses(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_whatsapp_delivery_status(TEXT,TEXT,TEXT,TEXT,TIMESTAMPTZ,TEXT,JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reconcile_whatsapp_delivery_statuses(INTEGER) TO almendras_order_writer;
GRANT EXECUTE ON FUNCTION public.record_whatsapp_delivery_status(TEXT,TEXT,TEXT,TEXT,TIMESTAMPTZ,TEXT,JSONB) TO almendras_order_writer;

INSERT INTO public.schema_migrations(version,description)
VALUES('005_whatsapp_delivery_reconciliation','Eventos de estado de WhatsApp idempotentes y conciliación de outbox')
ON CONFLICT(version) DO NOTHING;

COMMIT;
