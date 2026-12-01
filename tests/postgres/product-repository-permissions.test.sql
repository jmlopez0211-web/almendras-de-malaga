-- Ejecutar como administrador únicamente en la base efímera almendras_test.
\set ON_ERROR_STOP on

DO $$
DECLARE
  v_role_oid OID;
  v_table RECORD;
  v_privilege TEXT;
BEGIN
  IF current_database() <> 'almendras_test' THEN
    RAISE EXCEPTION 'Base no autorizada: %', current_database();
  END IF;

  SELECT oid INTO v_role_oid FROM pg_roles WHERE rolname = 'almendras_app_test';
  IF v_role_oid IS NULL THEN
    RAISE EXCEPTION 'No existe el rol almendras_app_test';
  END IF;

  IF NOT has_table_privilege('almendras_app_test', 'public.products', 'SELECT') THEN
    RAISE EXCEPTION 'El rol debe tener SELECT sobre products';
  END IF;

  FOREACH v_privilege IN ARRAY ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']
  LOOP
    IF has_table_privilege('almendras_app_test', 'public.products', v_privilege) THEN
      RAISE EXCEPTION 'Permiso no permitido sobre products: %', v_privilege;
    END IF;
  END LOOP;

  FOR v_table IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'products'
  LOOP
    FOREACH v_privilege IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']
    LOOP
      IF has_table_privilege('almendras_app_test', format('public.%I', v_table.tablename), v_privilege) THEN
        RAISE EXCEPTION 'Permiso no permitido sobre %.%: %',
          'public', v_table.tablename, v_privilege;
      END IF;
    END LOOP;
  END LOOP;

  IF (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
      FROM pg_roles WHERE oid = v_role_oid) THEN
    RAISE EXCEPTION 'El rol contiene privilegios elevados';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = v_role_oid) THEN
    RAISE EXCEPTION 'El rol no debe pertenecer a otros roles';
  END IF;

  IF has_schema_privilege('almendras_app_test', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'El rol no debe crear objetos en public';
  END IF;

  IF has_function_privilege(
    'almendras_app_test',
    'public.correct_order_status(uuid,text,text,text)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'El rol no debe ejecutar correct_order_status';
  END IF;
END
$$;

SELECT 'PASS: SELECT products permitido; escrituras, acceso a otras tablas y privilegios elevados denegados' AS permission_result;
