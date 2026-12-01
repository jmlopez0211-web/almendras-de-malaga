-- Rol efímero; contraseña inyectada por GitHub Actions y nunca persistida.
\getenv app_password APP_ROLE_PASSWORD
\if :{?app_password}
\else
  \echo 'ERROR: APP_ROLE_PASSWORD no está definida'
  \quit 2
\endif
DO $$
BEGIN
  IF current_database() <> 'almendras_test' THEN RAISE EXCEPTION 'Base no autorizada: %', current_database(); END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='almendras_app_ro') THEN
    EXECUTE 'DROP OWNED BY almendras_app_ro';
    EXECUTE 'DROP ROLE almendras_app_ro';
  END IF;
END $$;
CREATE ROLE almendras_app_ro LOGIN PASSWORD :'app_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
GRANT CONNECT ON DATABASE almendras_test TO almendras_app_ro;
GRANT USAGE ON SCHEMA public TO almendras_app_ro;
GRANT SELECT ON TABLE public.assistant_catalog_snapshot TO almendras_app_ro;
