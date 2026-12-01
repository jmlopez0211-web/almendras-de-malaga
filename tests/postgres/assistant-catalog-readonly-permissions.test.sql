-- Ejecutar como administrador solo en la base efímera almendras_test.
\set ON_ERROR_STOP on
DO $$
DECLARE v_role_oid OID; v_relation RECORD; v_privilege TEXT;
BEGIN
  IF current_database() <> 'almendras_test' THEN RAISE EXCEPTION 'Base no autorizada: %', current_database(); END IF;
  SELECT oid INTO v_role_oid FROM pg_roles WHERE rolname='almendras_app_ro';
  IF v_role_oid IS NULL THEN RAISE EXCEPTION 'No existe el rol almendras_app_ro'; END IF;
  IF NOT has_table_privilege('almendras_app_ro','public.assistant_catalog_snapshot','SELECT') THEN
    RAISE EXCEPTION 'El rol debe tener SELECT sobre assistant_catalog_snapshot';
  END IF;
  FOREACH v_privilege IN ARRAY ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege('almendras_app_ro','public.assistant_catalog_snapshot',v_privilege) THEN
      RAISE EXCEPTION 'Permiso no permitido sobre assistant_catalog_snapshot: %',v_privilege;
    END IF;
  END LOOP;
  FOR v_relation IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f') AND c.relname<>'assistant_catalog_snapshot'
  LOOP
    FOREACH v_privilege IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
      IF has_table_privilege('almendras_app_ro',format('public.%I',v_relation.relname),v_privilege) THEN
        RAISE EXCEPTION 'Permiso no permitido sobre public.%: %',v_relation.relname,v_privilege;
      END IF;
    END LOOP;
  END LOOP;
  IF (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls FROM pg_roles WHERE oid=v_role_oid) THEN
    RAISE EXCEPTION 'El rol contiene privilegios elevados';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member=v_role_oid) THEN
    RAISE EXCEPTION 'El rol no debe pertenecer a otros roles';
  END IF;
  IF has_schema_privilege('almendras_app_ro','public','CREATE') THEN RAISE EXCEPTION 'El rol no debe crear objetos en public'; END IF;
END $$;
SELECT 'PASS: almendras_app_ro solo puede leer la vista del snapshot; tablas base y escrituras denegadas' AS permission_result;
