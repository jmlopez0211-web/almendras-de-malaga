-- Rol efímero para pruebas de lectura. La contraseña llega por variable psql
-- desde el workflow y nunca se guarda en el repositorio.
\getenv app_password APP_ROLE_PASSWORD
\if :{?app_password}
\else
  \echo 'ERROR: APP_ROLE_PASSWORD no está definida'
  \quit 2
\endif

DO $$
BEGIN
  IF current_database() <> 'almendras_test' THEN
    RAISE EXCEPTION 'Base no autorizada: %', current_database();
  END IF;
END
$$;

DROP ROLE IF EXISTS almendras_app_test;
CREATE ROLE almendras_app_test
  LOGIN PASSWORD :'app_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;

GRANT CONNECT ON DATABASE almendras_test TO almendras_app_test;
GRANT USAGE ON SCHEMA public TO almendras_app_test;
GRANT SELECT ON TABLE public.products TO almendras_app_test;
