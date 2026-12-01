\set ON_ERROR_STOP on
\getenv writer_password ORDER_WRITER_ROLE_PASSWORD
\if :{?writer_password}
\else
  \echo 'ERROR: ORDER_WRITER_ROLE_PASSWORD no está definida'
  \quit 2
\endif

DO $$
BEGIN
  IF current_database() <> 'almendras_test' THEN
    RAISE EXCEPTION 'Creación del login de pruebas cancelada: base no autorizada (%)', current_database();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'almendras_order_writer') THEN
    RAISE EXCEPTION 'La migración 003 no creó almendras_order_writer';
  END IF;
END
$$;

ALTER ROLE almendras_order_writer
  LOGIN PASSWORD :'writer_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
