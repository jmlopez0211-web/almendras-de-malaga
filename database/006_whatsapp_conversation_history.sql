-- Fase C: lectura acotada del historial de WhatsApp desde mensajes durables.
-- La función solo devuelve mensajes de la conversación y cliente verificados.
BEGIN;

CREATE OR REPLACE FUNCTION public.get_whatsapp_conversation_history(
  p_conversation_id UUID,
  p_customer_id UUID,
  p_exclude_message_id UUID DEFAULT NULL,
  p_limit INTEGER DEFAULT 12
)
RETURNS TABLE (role TEXT, content TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF p_conversation_id IS NULL OR p_customer_id IS NULL
     OR p_limit IS NULL OR p_limit < 1 OR p_limit > 50 THEN
    RAISE EXCEPTION 'Parámetros de historial de WhatsApp no válidos';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.conversations c
    WHERE c.id = p_conversation_id
      AND c.customer_id = p_customer_id
      AND c.channel = 'whatsapp'
  ) THEN
    RAISE EXCEPTION 'La conversación no pertenece al cliente autorizado'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT CASE recent.direction WHEN 'inbound' THEN 'user' ELSE 'assistant' END,
         recent.body
  FROM (
    SELECT m.direction, m.body, m.created_at, m.id
    FROM public.messages m
    WHERE m.conversation_id = p_conversation_id
      AND m.message_type = 'text'
      AND m.body IS NOT NULL
      AND m.id IS DISTINCT FROM p_exclude_message_id
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT p_limit
  ) AS recent
  ORDER BY recent.created_at ASC, recent.id ASC;
END
$function$;

GRANT CREATE ON SCHEMA public TO almendras_order_executor;
ALTER FUNCTION public.get_whatsapp_conversation_history(UUID, UUID, UUID, INTEGER)
  OWNER TO almendras_order_executor;
REVOKE ALL ON FUNCTION public.get_whatsapp_conversation_history(UUID, UUID, UUID, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_whatsapp_conversation_history(UUID, UUID, UUID, INTEGER)
  TO almendras_order_writer;
REVOKE CREATE ON SCHEMA public FROM almendras_order_executor;

INSERT INTO public.schema_migrations(version, description)
VALUES ('006_whatsapp_conversation_history', 'Lectura acotada y autorizada del historial durable de WhatsApp')
ON CONFLICT (version) DO NOTHING;

COMMIT;
