\set ON_ERROR_STOP on
\echo '=== AUDITORÍA DE SOLO LECTURA DEL MODELO DE PEDIDOS ==='
SELECT current_database() AS database_name,
       current_user AS audit_user,
       current_setting('server_version') AS postgres_version;

DO $audit$
DECLARE
  v_table TEXT;
  v_role TEXT;
  v_privilege TEXT;
  v_tables TEXT[] := ARRAY[
    'customers','conversations','orders','order_items',
    'order_status_history','order_payment_history','order_admin_corrections'
  ];
  v_roles TEXT[] := ARRAY['almendras_app_test','almendras_app_ro'];
BEGIN
  IF current_database() <> 'almendras_test' THEN
    RAISE EXCEPTION 'Auditoría cancelada: base no autorizada (%)', current_database();
  END IF;

  FOREACH v_table IN ARRAY ARRAY['customers','conversations','orders','order_items']
  LOOP
    IF to_regclass(format('public.%I', v_table)) IS NULL THEN
      RAISE EXCEPTION 'Falta la tabla requerida public.%', v_table;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='correct_order_status'
      AND pg_get_function_identity_arguments(p.oid)='p_order_id uuid, p_new_status text, p_actor_id text, p_reason text'
  ) THEN
    RAISE EXCEPTION 'No existe la función public.correct_order_status esperada';
  END IF;

  FOREACH v_role IN ARRAY v_roles
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=v_role) THEN
      FOREACH v_table IN ARRAY v_tables
      LOOP
        FOREACH v_privilege IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']
        LOOP
          IF has_table_privilege(v_role, format('public.%I', v_table), v_privilege) THEN
            RAISE EXCEPTION 'Permiso no previsto: rol % tiene % sobre public.%', v_role, v_privilege, v_table;
          END IF;
        END LOOP;
      END LOOP;

      IF has_function_privilege(v_role,
        'public.correct_order_status(uuid,text,text,text)', 'EXECUTE') THEN
        RAISE EXCEPTION 'El rol % no debe ejecutar correct_order_status', v_role;
      END IF;

      IF EXISTS (
        SELECT 1 FROM pg_auth_members m
        JOIN pg_roles r ON r.oid=m.member
        WHERE r.rolname=v_role
      ) THEN
        RAISE EXCEPTION 'El rol % hereda permisos de otros roles', v_role;
      END IF;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
    WHERE n.nspname='public' AND c.relname = ANY(v_tables)
      AND a.grantee=0
  ) THEN
    RAISE EXCEPTION 'PUBLIC tiene privilegios explícitos sobre una tabla sensible de pedidos';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
    WHERE n.nspname='public' AND p.proname='correct_order_status'
      AND a.grantee=0 AND a.privilege_type='EXECUTE'
  ) THEN
    RAISE EXCEPTION 'PUBLIC conserva EXECUTE sobre correct_order_status';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='correct_order_status'
      AND p.prosecdef
      AND COALESCE(p.proconfig, ARRAY[]::text[]) @> ARRAY['search_path=pg_catalog, public']
  ) THEN
    RAISE EXCEPTION 'correct_order_status debe ser SECURITY DEFINER con search_path fijo';
  END IF;
END
$audit$;

\echo '--- Columnas y tipos ---'
SELECT table_name, ordinal_position, column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema='public'
  AND table_name IN ('customers','conversations','orders','order_items')
ORDER BY table_name, ordinal_position;

\echo '--- Restricciones e integridad referencial ---'
SELECT c.conrelid::regclass AS table_name,
       c.conname AS constraint_name,
       CASE c.contype
         WHEN 'p' THEN 'PRIMARY KEY'
         WHEN 'u' THEN 'UNIQUE'
         WHEN 'f' THEN 'FOREIGN KEY'
         WHEN 'c' THEN 'CHECK'
         WHEN 'x' THEN 'EXCLUDE'
         ELSE c.contype::text
       END AS constraint_type,
       pg_get_constraintdef(c.oid, true) AS definition,
       CASE WHEN c.contype='f' THEN
         CASE c.confdeltype WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT'
           WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL'
           WHEN 'd' THEN 'SET DEFAULT' END
       END AS on_delete
FROM pg_constraint c
WHERE c.conrelid IN (
  'public.customers'::regclass,'public.conversations'::regclass,
  'public.orders'::regclass,'public.order_items'::regclass
)
ORDER BY c.conrelid::regclass::text, c.contype, c.conname;

\echo '--- Índices relevantes ---'
SELECT tablename, indexname, indexdef
FROM pg_indexes
WHERE schemaname='public'
  AND tablename IN ('customers','conversations','orders','order_items')
ORDER BY tablename, indexname;

\echo '--- Triggers de pedidos y líneas ---'
SELECT c.relname AS table_name, t.tgname AS trigger_name,
       t.tgenabled AS enabled,
       t.tgdeferrable AS deferrable,
       t.tginitdeferred AS initially_deferred,
       pg_get_triggerdef(t.oid, true) AS definition
FROM pg_trigger t
JOIN pg_class c ON c.oid=t.tgrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND NOT t.tgisinternal
  AND c.relname IN ('customers','conversations','orders','order_items')
ORDER BY c.relname,t.tgname;

\echo '--- Funciones relevantes y contexto de seguridad ---'
SELECT p.proname AS function_name,
       pg_get_function_identity_arguments(p.oid) AS arguments,
       p.prosecdef AS security_definer,
       p.proconfig AS function_settings,
       pg_get_userbyid(p.proowner) AS owner,
       EXISTS (
         SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f',p.proowner))) a
         WHERE a.grantee=0 AND a.privilege_type='EXECUTE'
       ) AS public_execute
FROM pg_proc p
JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='public'
  AND p.proname IN (
    'validate_initial_order_state','validate_and_log_order_status',
    'log_order_initial_status','validate_and_log_order_payment_status',
    'assert_order_subtotal_matches_items','lock_order_item_parent_orders',
    'set_updated_at','correct_order_status'
  )
ORDER BY p.proname;

\echo '--- Privilegios efectivos de los roles de aplicación existentes ---'
SELECT r.rolname AS role_name, t.table_name,
       has_table_privilege(r.rolname, format('public.%I',t.table_name), 'SELECT') AS can_select,
       has_table_privilege(r.rolname, format('public.%I',t.table_name), 'INSERT') AS can_insert,
       has_table_privilege(r.rolname, format('public.%I',t.table_name), 'UPDATE') AS can_update,
       has_table_privilege(r.rolname, format('public.%I',t.table_name), 'DELETE') AS can_delete,
       has_table_privilege(r.rolname, format('public.%I',t.table_name), 'TRUNCATE') AS can_truncate
FROM pg_roles r
CROSS JOIN (VALUES
 ('customers'),('conversations'),('orders'),('order_items'),
 ('order_status_history'),('order_payment_history'),('order_admin_corrections')
) AS t(table_name)
WHERE r.rolname IN ('almendras_app_test','almendras_app_ro')
ORDER BY r.rolname,t.table_name;

\echo '--- Diagnóstico de rol escritor ---'
SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='almendras_app_orders')
  AS dedicated_order_writer_role_exists;

SELECT 'PASS: estructura, permisos efectivos, PUBLIC y seguridad de correct_order_status verificados en PostgreSQL efímero' AS audit_result;
