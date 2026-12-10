\set ON_ERROR_STOP on
\echo '=== PRUEBA DE PERMISOS DEL ESCRITOR DE PEDIDOS ==='

DO $permissions$
DECLARE
  v_table TEXT;
  v_privilege TEXT;
  v_function TEXT;
  v_owner TEXT;
BEGIN
  IF current_database() <> 'almendras_test' THEN
    RAISE EXCEPTION 'Prueba cancelada: base no autorizada (%)', current_database();
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='almendras_order_executor' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls) THEN
    RAISE EXCEPTION 'almendras_order_executor debe ser NOLOGIN y sin privilegios administrativos';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='almendras_order_writer' AND rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls) THEN
    RAISE EXCEPTION 'almendras_order_writer de CI debe ser LOGIN restringido y sin privilegios administrativos';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
    JOIN pg_roles r ON r.oid=m.member
    WHERE r.rolname='almendras_order_writer'
  ) THEN
    RAISE EXCEPTION 'almendras_order_writer no debe heredar membresías de otros roles';
  END IF;

  FOREACH v_table IN ARRAY ARRAY[
    'customers','conversations','orders','order_items',
    'order_status_history','order_payment_history','order_admin_corrections'
  ] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
      IF has_table_privilege('almendras_order_writer', format('public.%I',v_table), v_privilege) THEN
        RAISE EXCEPTION 'El escritor tiene DML/lectura directa no permitida: % sobre public.%', v_privilege, v_table;
      END IF;
    END LOOP;
  END LOOP;

  IF NOT has_schema_privilege('almendras_order_writer','public','USAGE') THEN
    RAISE EXCEPTION 'El escritor necesita USAGE en public';
  END IF;

  FOREACH v_function IN ARRAY ARRAY[
    'public.create_order_atomic(text,text,jsonb,jsonb,jsonb)',
    'public.find_order_by_id(uuid,uuid)',
    'public.find_order_by_request_key(text,uuid)',
    'public.list_orders_for_customer(uuid,integer,integer)',
    'public.get_whatsapp_conversation_history(uuid,uuid,uuid,integer)'
  ] LOOP
    IF NOT has_function_privilege('almendras_order_writer', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'Falta EXECUTE autorizado sobre %', v_function;
    END IF;
    SELECT pg_get_userbyid(p.proowner) INTO v_owner
    FROM pg_proc p WHERE p.oid = v_function::regprocedure;
    IF v_owner <> 'almendras_order_executor' THEN
      RAISE EXCEPTION 'La función % no pertenece a almendras_order_executor', v_function;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = v_function::regprocedure
        AND p.prosecdef
        AND COALESCE(p.proconfig,ARRAY[]::TEXT[]) @> ARRAY['search_path=pg_catalog, public']
    ) THEN
      RAISE EXCEPTION 'La función % debe ser SECURITY DEFINER con search_path fijo', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
      WHERE p.oid = v_function::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'
    ) THEN
      RAISE EXCEPTION 'PUBLIC conserva EXECUTE sobre %', v_function;
    END IF;
  END LOOP;

  -- Los tres triggers que leen/escriben tablas sensibles se ejecutan con
  -- el propietario técnico y search_path fijo; su lógica original se conserva.
  FOREACH v_function IN ARRAY ARRAY[
    'public.lock_order_item_parent_orders()',
    'public.assert_order_subtotal_matches_items()',
    'public.log_order_initial_status()'
  ] LOOP
    SELECT pg_get_userbyid(p.proowner) INTO v_owner
    FROM pg_proc p WHERE p.oid = v_function::regprocedure;
    IF v_owner <> 'almendras_order_executor' THEN
      RAISE EXCEPTION 'El trigger function % debe pertenecer a almendras_order_executor', v_function;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = v_function::regprocedure
        AND p.prosecdef
        AND COALESCE(p.proconfig,ARRAY[]::TEXT[]) @> ARRAY['search_path=pg_catalog, public']
    ) THEN
      RAISE EXCEPTION 'El trigger function % debe ser SECURITY DEFINER con search_path fijo', v_function;
    END IF;
    IF has_function_privilege('almendras_order_writer', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'El escritor no debe ejecutar directamente el trigger function %', v_function;
    END IF;
  END LOOP;

  IF has_function_privilege('almendras_order_writer',
      'public.correct_order_status(uuid,text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'El escritor no puede ejecutar correct_order_status';
  END IF;
  IF has_table_privilege('almendras_order_executor','public.order_admin_corrections','SELECT')
     OR has_table_privilege('almendras_order_executor','public.order_admin_corrections','INSERT')
     OR has_table_privilege('almendras_order_executor','public.order_admin_corrections','UPDATE')
     OR has_table_privilege('almendras_order_executor','public.order_admin_corrections','DELETE') THEN
    RAISE EXCEPTION 'El ejecutor no debe acceder a order_admin_corrections';
  END IF;

  -- UPDATE en orders es interno y mínimo: los triggers existentes usan
  -- SELECT ... FOR UPDATE para serializar el cálculo diferido del subtotal.
  IF NOT has_table_privilege('almendras_order_executor','public.orders','UPDATE')
     OR NOT has_table_privilege('almendras_order_executor','public.orders','INSERT')
     OR NOT has_table_privilege('almendras_order_executor','public.order_items','INSERT')
     OR NOT has_table_privilege('almendras_order_executor','public.order_status_history','INSERT')
     OR NOT has_table_privilege('almendras_order_executor','public.order_payment_history','INSERT') THEN
    RAISE EXCEPTION 'Faltan privilegios internos necesarios para los triggers originales';
  END IF;
  IF has_table_privilege('almendras_order_executor','public.order_admin_corrections','INSERT')
     OR has_table_privilege('almendras_order_executor','public.order_admin_corrections','UPDATE')
     OR has_table_privilege('almendras_order_executor','public.order_admin_corrections','DELETE') THEN
    RAISE EXCEPTION 'El ejecutor no debe modificar correcciones administrativas';
  END IF;
END
$permissions$;

SELECT 'PASS: writer sin DML directo; funciones SECURITY DEFINER con search_path fijo; correct_order_status y order_admin_corrections inaccesibles' AS permissions_result;
