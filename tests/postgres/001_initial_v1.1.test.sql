\set ON_ERROR_STOP on
\echo 'Almendras de Málaga - PostgreSQL v1.1 integration tests'
CREATE EXTENSION IF NOT EXISTS dblink;
BEGIN;
CREATE TEMP TABLE test_results(test_id text PRIMARY KEY,result text NOT NULL CHECK(result IN ('PASS','FAIL')),detail text NOT NULL);
CREATE FUNCTION pg_temp.record_test(p_id text,p_ok boolean,p_detail text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO test_results VALUES(p_id,CASE WHEN p_ok THEN 'PASS' ELSE 'FAIL' END,p_detail);
END $$;

-- P01: objetos esenciales.
DO $$
DECLARE missing text[];
BEGIN
 SELECT array_agg(x.obj) INTO missing
 FROM (VALUES
 ('table:customers'),('table:orders'),('table:order_items'),('table:order_status_history'),
 ('table:order_payment_history'),('table:order_admin_corrections'),('table:products'),
 ('table:product_variants'),('table:webhook_events'),
 ('function:correct_order_status'),('function:validate_and_log_order_status'),
 ('function:assert_order_subtotal_matches_items'),
 ('trigger:trg_orders_validate_initial_state'),('trigger:trg_orders_validate_and_log_status'),
 ('trigger:trg_orders_subtotal_deferred'),('trigger:trg_order_items_subtotal_deferred')
 ) x(obj)
 WHERE NOT CASE
 WHEN x.obj LIKE 'table:%' THEN to_regclass('public.'||substring(x.obj FROM 7)) IS NOT NULL
 WHEN x.obj LIKE 'function:%' THEN EXISTS(
   SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='public' AND p.proname=substring(x.obj FROM 10))
 WHEN x.obj LIKE 'trigger:%' THEN EXISTS(
   SELECT 1 FROM pg_trigger WHERE tgname=substring(x.obj FROM 9) AND NOT tgisinternal)
 ELSE false END;
 PERFORM pg_temp.record_test('P01',missing IS NULL,
 CASE WHEN missing IS NULL THEN 'Objetos esenciales presentes' ELSE 'Faltan: '||array_to_string(missing,', ') END);
END $$;

-- P02: run.sh ejecuta dos migraciones; comprobar unicidad y triggers diferidos.
DO $$
DECLARE versions integer; deferred integer;
BEGIN
 SELECT count(*) INTO versions FROM schema_migrations WHERE version='001_initial_v1.1';
 SELECT count(*) INTO deferred FROM pg_trigger WHERE NOT tgisinternal
 AND tgname IN ('trg_orders_subtotal_deferred','trg_order_items_subtotal_deferred')
 AND tgdeferrable AND tginitdeferred;
 PERFORM pg_temp.record_test('P02',versions=1 AND deferred=2,
 format('Registros de versión=%s; triggers diferidos=%s',versions,deferred));
END $$;

INSERT INTO customers(phone_e164,display_name) VALUES('+34600000001','Cliente ficticio suite PostgreSQL');

-- P03/P04: estados iniciales válidos.
DO $$
DECLARE c uuid; d uuid; p uuid;
BEGIN
 SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';
 INSERT INTO orders(request_key,customer_id,status,subtotal,shipping_amount,total)
 VALUES('test-p03-draft',c,'draft',0,0,0) RETURNING id INTO d;
 INSERT INTO orders(request_key,customer_id,status,subtotal,shipping_amount,total)
 VALUES('test-p04-pending',c,'pending_confirmation',0,0,0) RETURNING id INTO p;
 PERFORM pg_temp.record_test('P03',d IS NOT NULL,'draft inicial aceptado');
 PERFORM pg_temp.record_test('P04',p IS NOT NULL,'pending_confirmation inicial aceptado');
END $$;

-- P05/P06: estados iniciales inválidos.
DO $$
DECLARE c uuid; rejected boolean;
BEGIN
 SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';
 rejected:=false;
 BEGIN
  INSERT INTO orders(request_key,customer_id,status,subtotal,shipping_amount,total)
  VALUES('test-p05-invalid',c,'confirmed',0,0,0);
 EXCEPTION WHEN raise_exception THEN rejected:=true;
 END;
 PERFORM pg_temp.record_test('P05',rejected,'confirmed inicial rechazado');
 rejected:=false;
 BEGIN
  INSERT INTO orders(request_key,customer_id,status,payment_status,subtotal,shipping_amount,total)
  VALUES('test-p06-invalid-payment',c,'draft','paid',0,0,0);
 EXCEPTION WHEN raise_exception THEN rejected:=true;
 END;
 PERFORM pg_temp.record_test('P06',rejected,'paid como estado de pago inicial rechazado');
END $$;

-- P07/P08: transición normal válida e inválida.
DO $$
DECLARE oid uuid; n integer; rejected boolean:=false;
BEGIN
 SELECT id INTO oid FROM orders WHERE request_key='test-p03-draft';
 PERFORM set_config('app.actor_type','staff',true);
 PERFORM set_config('app.actor_id','staff-test',true);
 PERFORM set_config('app.reason','Transicion ordinaria de prueba',true);
 UPDATE orders SET status='pending_confirmation' WHERE id=oid;
 SELECT count(*) INTO n FROM order_status_history
 WHERE order_id=oid AND from_status='draft' AND to_status='pending_confirmation';
 PERFORM pg_temp.record_test('P07',n=1,'transición válida registrada');
 BEGIN
  UPDATE orders SET status='completed' WHERE id=oid;
 EXCEPTION WHEN check_violation THEN rejected:=true;
 END;
 PERFORM pg_temp.record_test('P08',rejected,'salto pending_confirmation -> completed rechazado');
END $$;

-- P09/P10: corrección administrativa excepcional y validaciones.
DO $$
DECLARE oid uuid; v_actor text; v_reason text; ok boolean:=false; bad boolean:=false;
BEGIN
 SELECT id INTO oid FROM orders WHERE request_key='test-p04-pending';
 PERFORM correct_order_status(oid,'processing','admin-test','Correccion administrativa de prueba');
 ok:=true;
 SELECT actor_id,reason INTO v_actor,v_reason FROM order_status_history
 WHERE order_id=oid AND from_status='pending_confirmation' AND to_status='processing'
 ORDER BY created_at DESC LIMIT 1;
 PERFORM pg_temp.record_test('P09',ok AND v_actor='admin-test'
 AND v_reason='Correccion administrativa de prueba','corrección excepcional con auditoría');
 BEGIN
  PERFORM correct_order_status(oid,'ready','admin-test','corto');
 EXCEPTION WHEN raise_exception THEN bad:=true;
 END;
 PERFORM pg_temp.record_test('P10',bad,'motivo inferior a 10 caracteres rechazado');
END $$;

-- P11: corrección aplicada no queda pendiente.
DO $$
DECLARE oid uuid; pending_count integer;
BEGIN
 SELECT id INTO oid FROM orders WHERE request_key='test-p04-pending';
 SELECT count(*) INTO pending_count FROM order_admin_corrections
 WHERE order_id=oid AND applied_at IS NULL;
 PERFORM pg_temp.record_test('P11',pending_count=0,'corrección aplicada no reutilizable');
END $$;

-- P12: ON DELETE RESTRICT impide borrar pedido con historial.
DO $$
DECLARE oid uuid; rejected boolean:=false;
BEGIN
 SELECT id INTO oid FROM orders WHERE request_key='test-p03-draft';
 BEGIN
  DELETE FROM orders WHERE id=oid;
 EXCEPTION WHEN foreign_key_violation THEN rejected:=true;
 END;
 PERFORM pg_temp.record_test('P12',rejected,'historial impide borrar el pedido');
END $$;

-- P13: dos líneas y subtotal correcto.
DO $$
DECLARE c uuid; oid uuid; ok boolean:=false;
BEGIN
 SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';
 INSERT INTO orders(request_key,customer_id,subtotal,shipping_amount,total)
 VALUES('test-p13-valid',c,13,0,13) RETURNING id INTO oid;
 INSERT INTO order_items(order_id,product_key_snapshot,product_name_snapshot,
 sale_mode_snapshot,quantity,unit_label_snapshot,pricing_status,unit_price_snapshot,line_total)
 VALUES (oid,'test-a','Artículo A','unit',2,'unidad','estimated',2,4),
        (oid,'test-b','Artículo B','unit',3,'unidad','estimated',3,9);
 BEGIN
  SET CONSTRAINTS ALL IMMEDIATE;
  ok:=true;
 EXCEPTION WHEN check_violation THEN ok:=false;
 END;
 SET CONSTRAINTS ALL DEFERRED;
 PERFORM pg_temp.record_test('P13',ok,'subtotal 4 + 9 = 13 aceptado');
END $$;

-- P14: subtotal incorrecto rechazado al validar.
DO $$
DECLARE c uuid; oid uuid; rejected boolean:=false;
BEGIN
 SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';
 BEGIN
  INSERT INTO orders(request_key,customer_id,subtotal,shipping_amount,total)
  VALUES('test-p14-invalid',c,99,0,99) RETURNING id INTO oid;
  INSERT INTO order_items(order_id,product_key_snapshot,product_name_snapshot,
  sale_mode_snapshot,quantity,unit_label_snapshot,pricing_status,unit_price_snapshot,line_total)
  VALUES(oid,'test-c','Artículo C','unit',1,'unidad','estimated',10,10);
  SET CONSTRAINTS ALL IMMEDIATE;
 EXCEPTION WHEN check_violation THEN rejected:=true;
 END;
 SET CONSTRAINTS ALL DEFERRED;
 PERFORM pg_temp.record_test('P14',rejected,'subtotal discrepante rechazado al validar');
END $$;

-- P15: pedido estimated con línea quote_required debe fallar al validar.
DO $$
DECLARE c uuid; oid uuid; rejected boolean:=false;
BEGIN
 SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';
 BEGIN
  INSERT INTO orders(request_key,customer_id,status,pricing_status,subtotal,shipping_amount,total,shipping_quote_status)
  VALUES('test-p15-mixed-quote',c,'draft','estimated',0,0,0,'provisional')
  RETURNING id INTO oid;
  INSERT INTO order_items(order_id,product_key_snapshot,product_name_snapshot,
  sale_mode_snapshot,quantity,unit_label_snapshot,pricing_status,unit_price_snapshot,line_total)
  VALUES(oid,'test-p15','Artículo cotizable','unit',1,'unidad','quote_required',NULL,NULL);
  SET CONSTRAINTS ALL IMMEDIATE;
 EXCEPTION WHEN check_violation THEN rejected:=true;
 END;
 SET CONSTRAINTS ALL DEFERRED;
 PERFORM pg_temp.record_test('P15',rejected,'pedido normal con línea quote_required rechazado');
END $$;

-- P16: pedido quote_required sin total inventado permitido.
DO $$
DECLARE c uuid; oid uuid; ok boolean:=false;
BEGIN
 SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';
 INSERT INTO orders(request_key,customer_id,pricing_status,subtotal,shipping_amount,total,shipping_quote_status)
 VALUES('test-p16-quote',c,'quote_required',NULL,NULL,NULL,'quote_required') RETURNING id INTO oid;
 ok:=oid IS NOT NULL;
 PERFORM pg_temp.record_test('P16',ok,'pedido quote_required sin total aceptado');
END $$;

-- P17: línea weight quote_required sin precio/kg conocido.
-- Se espera PASS: quote_required permite peso conocido sin precio/kg inventado.
DO $$
DECLARE c uuid; oid uuid; accepted boolean:=false;
BEGIN
 SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';
 INSERT INTO orders(request_key,customer_id,pricing_status,subtotal,shipping_amount,total,shipping_quote_status)
 VALUES('test-p17-weight-quote',c,'quote_required',NULL,NULL,NULL,'quote_required') RETURNING id INTO oid;
 INSERT INTO order_items(order_id,product_key_snapshot,product_name_snapshot,sale_mode_snapshot,
 quantity,unit_label_snapshot,weight_grams_per_unit,price_per_kg_snapshot,
 pricing_status,unit_price_snapshot,line_total)
 VALUES(oid,'test-weight','Peso pendiente de cotización','weight',1,'21 kg',21000,NULL,
 'quote_required',NULL,NULL);
 accepted:=true;
 PERFORM pg_temp.record_test('P17',accepted,
 CASE WHEN accepted THEN 'línea weight quote_required sin precio/kg aceptada'
 ELSE 'La línea de peso pendiente de cotización fue aceptada' END);
END $$;


-- P18: al borrar una línea se valida el pedido padre y el subtotal restante.
DO $suite$
DECLARE c uuid; oid uuid; ok boolean:=false;
BEGIN
 SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';
 INSERT INTO orders(request_key,customer_id,subtotal,shipping_amount,total)
 VALUES('test-p18-delete-line',c,5,0,5) RETURNING id INTO oid;
 INSERT INTO order_items(order_id,product_key_snapshot,product_name_snapshot,
 sale_mode_snapshot,quantity,unit_label_snapshot,pricing_status,unit_price_snapshot,line_total)
 VALUES(oid,'test-p18-a','Línea A','unit',1,'unidad','estimated',2,2),
       (oid,'test-p18-b','Línea B','unit',1,'unidad','estimated',3,3);
 DELETE FROM order_items WHERE order_id=oid AND product_key_snapshot='test-p18-a';
 UPDATE orders SET subtotal=3,total=3 WHERE id=oid;
 SET CONSTRAINTS ALL IMMEDIATE;
 ok:=true;
 SET CONSTRAINTS ALL DEFERRED;
 PERFORM pg_temp.record_test('P18',ok,'borrado de línea valida el subtotal restante');
END $suite$;

-- P19: mover una línea valida tanto el pedido de origen como el de destino.
DO $suite$
DECLARE c uuid; old_oid uuid; new_oid uuid; ok boolean:=false;
BEGIN
 SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';
 INSERT INTO orders(request_key,customer_id,subtotal,shipping_amount,total)
 VALUES('test-p19-source',c,5,0,5) RETURNING id INTO old_oid;
 INSERT INTO orders(request_key,customer_id,subtotal,shipping_amount,total)
 VALUES('test-p19-dest',c,0,0,0) RETURNING id INTO new_oid;
 INSERT INTO order_items(order_id,product_key_snapshot,product_name_snapshot,
 sale_mode_snapshot,quantity,unit_label_snapshot,pricing_status,unit_price_snapshot,line_total)
 VALUES(old_oid,'test-p19-a','Línea trasladable','unit',1,'unidad','estimated',5,5);
 UPDATE order_items SET order_id=new_oid WHERE order_id=old_oid;
 UPDATE orders SET subtotal=0,total=0 WHERE id=old_oid;
 UPDATE orders SET subtotal=5,total=5 WHERE id=new_oid;
 SET CONSTRAINTS ALL IMMEDIATE;
 ok:=true;
 SET CONSTRAINTS ALL DEFERRED;
 PERFORM pg_temp.record_test('P19',ok,'movimiento valida pedido origen y destino');
END $suite$;

-- P20: pricing_status y shipping_quote_status son ejes relacionados pero independientes.
DO $suite$
DECLARE
  c uuid;
  valid_rows integer:=0;
  invalid_rejected boolean:=false;
BEGIN
  SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';

  INSERT INTO orders(request_key,customer_id,pricing_status,subtotal,shipping_amount,total,shipping_quote_status)
  VALUES
    ('test-p20-estimated-not-applicable',c,'estimated',10,0,10,'not_applicable'),
    ('test-p20-estimated-provisional',c,'estimated',10,2,12,'provisional'),
    ('test-p20-estimated-shipping-quote',c,'estimated',10,NULL,NULL,'quote_required'),
    ('test-p20-products-quote-shipping-confirmed',c,'quote_required',NULL,2,NULL,'confirmed'),
    ('test-p20-confirmed-all',c,'confirmed',10,2,12,'confirmed');
  GET DIAGNOSTICS valid_rows = ROW_COUNT;

  BEGIN
    INSERT INTO orders(request_key,customer_id,pricing_status,subtotal,shipping_amount,total,shipping_quote_status)
    VALUES('test-p20-invalid-confirmed-provisional',c,'confirmed',10,2,12,'provisional');
  EXCEPTION WHEN check_violation THEN
    invalid_rejected:=true;
  END;

  PERFORM pg_temp.record_test('P20',
    valid_rows=5 AND invalid_rejected,
    format('combinaciones válidas=%s/5; confirmed+provisional rechazado=%s',
      valid_rows,invalid_rejected));
END $suite$;

-- P21: rol de aplicación con EXECUTE permitido y DML directo sobre auditoría denegado.
DO $suite$
DECLARE c uuid; oid uuid; can_exec boolean; direct_write_denied boolean:=false;
BEGIN
 SELECT id INTO c FROM customers WHERE phone_e164='+34600000001';
 INSERT INTO orders(request_key,customer_id,status,subtotal,shipping_amount,total)
 VALUES('test-p21-role',c,'pending_confirmation',0,0,0) RETURNING id INTO oid;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='almendras_test_app') THEN
   CREATE ROLE almendras_test_app NOLOGIN;
 END IF;
 REVOKE ALL ON public.order_admin_corrections FROM almendras_test_app;
 GRANT EXECUTE ON FUNCTION public.correct_order_status(UUID,TEXT,TEXT,TEXT) TO almendras_test_app;
 SET LOCAL ROLE almendras_test_app;
 SELECT has_function_privilege(current_user,
   'public.correct_order_status(uuid,text,text,text)','EXECUTE') INTO can_exec;
 PERFORM public.correct_order_status(oid,'processing','app-test','Cambio desde rol aplicación');
 BEGIN
   INSERT INTO public.order_admin_corrections(order_id,from_status,to_status,actor_id,reason)
   VALUES(oid,'pending_confirmation','processing','app-test','Intento directo no autorizado');
 EXCEPTION WHEN insufficient_privilege THEN direct_write_denied:=true;
 END;
 RESET ROLE;
 PERFORM pg_temp.record_test('P21',can_exec AND direct_write_denied
   AND EXISTS(SELECT 1 FROM public.order_status_history
     WHERE order_id=oid AND from_status='pending_confirmation' AND to_status='processing'
       AND actor_id='app-test'),
   'Función SECURITY DEFINER ejecutable; DML directo de auditoría denegado');
END $suite$;

-- P22: concurrencia en order_items y correct_order_status con dos conexiones independientes.
DO $suite$
DECLARE
  connstr text;
  oid uuid;
  status_oid uuid;
  q1 text;
  q2 text;
  a_ok boolean;
  b_ok boolean;
  b_busy boolean;
  status_a_ok boolean;
  status_b_ok boolean;
  status_b_busy boolean;
  final_subtotal numeric(12,2);
  final_lines numeric(12,2);
  final_status text;
  correction_count bigint;
  transition_count bigint;
BEGIN
  connstr := 'dbname=' || current_database() || ' user=' || current_user;
  PERFORM dblink_connect('subtotal_a',connstr);
  PERFORM dblink_connect('subtotal_b',connstr);

  PERFORM dblink_exec('subtotal_a',
    'INSERT INTO public.customers(phone_e164,display_name) VALUES(''+34600000022'',''Fixture concurrencia'')');
  PERFORM dblink_exec('subtotal_a',
    'INSERT INTO public.orders(request_key,customer_id,subtotal,shipping_amount,total)
     SELECT ''test-p22-concurrent-items'',id,0,0,0 FROM public.customers
     WHERE phone_e164=''+34600000022''');

  SELECT id INTO oid FROM dblink('subtotal_a',
    'SELECT id FROM public.orders WHERE request_key=''test-p22-concurrent-items''') AS x(id uuid);

  PERFORM dblink_exec('subtotal_a', $cmd$
    CREATE OR REPLACE FUNCTION public.test_concurrent_item_insert(
      p_order_id uuid, p_key text, p_pause double precision
    ) RETURNS boolean LANGUAGE plpgsql AS $body$
    BEGIN
      INSERT INTO public.order_items(order_id,product_key_snapshot,product_name_snapshot,
        sale_mode_snapshot,quantity,unit_label_snapshot,pricing_status,unit_price_snapshot,line_total)
      VALUES(p_order_id,p_key,p_key,'unit',1,'unidad','estimated',1,1);
      IF p_pause > 0 THEN PERFORM pg_sleep(p_pause); END IF;
      UPDATE public.orders SET subtotal=subtotal+1,total=total+1 WHERE id=p_order_id;
      RETURN true;
    END
    $body$;
  $cmd$);

  q1 := format('SELECT public.test_concurrent_item_insert(%L::uuid,%L,1.5)',
    oid,'test-p22-item-a');
  q2 := format('SELECT public.test_concurrent_item_insert(%L::uuid,%L,0)',
    oid,'test-p22-item-b');

  PERFORM dblink_send_query('subtotal_a',q1);
  PERFORM pg_sleep(0.35);
  PERFORM dblink_send_query('subtotal_b',q2);
  PERFORM pg_sleep(0.25);
  b_busy := dblink_is_busy('subtotal_b') = 1;

  SELECT ok INTO a_ok FROM dblink_get_result('subtotal_a') AS x(ok boolean);
  SELECT ok INTO b_ok FROM dblink_get_result('subtotal_b') AS x(ok boolean);
  PERFORM * FROM dblink_get_result('subtotal_a') AS x(ok boolean);
  PERFORM * FROM dblink_get_result('subtotal_b') AS x(ok boolean);

  SELECT subtotal, lines_total INTO final_subtotal, final_lines
  FROM dblink('subtotal_a', format(
    'SELECT o.subtotal, COALESCE(SUM(i.line_total),0)::numeric(12,2)
       FROM public.orders o LEFT JOIN public.order_items i ON i.order_id=o.id
      WHERE o.id=%L::uuid GROUP BY o.subtotal',oid
  )) AS x(subtotal numeric(12,2), lines_total numeric(12,2));

  -- Segunda pareja: ambas transacciones intentan la misma transición excepcional.
  PERFORM dblink_exec('subtotal_a',
    'INSERT INTO public.orders(request_key,customer_id,status,subtotal,shipping_amount,total)
     SELECT ''test-p22-concurrent-status'',id,''pending_confirmation'',0,0,0
       FROM public.customers WHERE phone_e164=''+34600000022''');
  SELECT id INTO status_oid FROM dblink('subtotal_a',
    'SELECT id FROM public.orders WHERE request_key=''test-p22-concurrent-status''') AS x(id uuid);

  PERFORM dblink_exec('subtotal_a', $cmd$
    CREATE OR REPLACE FUNCTION public.test_concurrent_status_correction(
      p_order_id uuid, p_actor text, p_pause double precision
    ) RETURNS boolean LANGUAGE plpgsql AS $body$
    BEGIN
      PERFORM public.correct_order_status(
        p_order_id,'processing',p_actor,'Prueba concurrente de corrección administrativa'
      );
      IF p_pause > 0 THEN PERFORM pg_sleep(p_pause); END IF;
      RETURN true;
    EXCEPTION WHEN raise_exception THEN
      RETURN false;
    END
    $body$;
  $cmd$);

  q1 := format('SELECT public.test_concurrent_status_correction(%L::uuid,%L,1.5)',
    status_oid,'admin-a');
  q2 := format('SELECT public.test_concurrent_status_correction(%L::uuid,%L,0)',
    status_oid,'admin-b');
  PERFORM dblink_send_query('subtotal_a',q1);
  PERFORM pg_sleep(0.35);
  PERFORM dblink_send_query('subtotal_b',q2);
  PERFORM pg_sleep(0.25);
  status_b_busy := dblink_is_busy('subtotal_b') = 1;

  SELECT ok INTO status_a_ok FROM dblink_get_result('subtotal_a') AS x(ok boolean);
  SELECT ok INTO status_b_ok FROM dblink_get_result('subtotal_b') AS x(ok boolean);
  PERFORM * FROM dblink_get_result('subtotal_a') AS x(ok boolean);
  PERFORM * FROM dblink_get_result('subtotal_b') AS x(ok boolean);

  SELECT current_status, corrections, transitions
    INTO final_status, correction_count, transition_count
  FROM dblink('subtotal_a', format(
    'SELECT o.status,
       (SELECT count(*) FROM public.order_admin_corrections c WHERE c.order_id=o.id),
       (SELECT count(*) FROM public.order_status_history h
         WHERE h.order_id=o.id AND h.from_status=''pending_confirmation''
           AND h.to_status=''processing'')
     FROM public.orders o WHERE o.id=%L::uuid',status_oid
  )) AS x(current_status text,corrections bigint,transitions bigint);

  -- Los fixtures remotos y sus historiales se eliminan en una única transacción.
  PERFORM dblink_exec('subtotal_a','BEGIN');
  PERFORM dblink_exec('subtotal_a',format(
    'UPDATE public.orders SET subtotal=0,total=0 WHERE id=%L::uuid',oid));
  PERFORM dblink_exec('subtotal_a',format(
    'DELETE FROM public.order_items WHERE order_id=%L::uuid',oid));
  PERFORM dblink_exec('subtotal_a',format(
    'DELETE FROM public.order_admin_corrections WHERE order_id IN (%L::uuid,%L::uuid)',oid,status_oid));
  PERFORM dblink_exec('subtotal_a',format(
    'DELETE FROM public.order_status_history WHERE order_id IN (%L::uuid,%L::uuid)',oid,status_oid));
  PERFORM dblink_exec('subtotal_a',format(
    'DELETE FROM public.order_payment_history WHERE order_id IN (%L::uuid,%L::uuid)',oid,status_oid));
  PERFORM dblink_exec('subtotal_a',format(
    'DELETE FROM public.orders WHERE id IN (%L::uuid,%L::uuid)',oid,status_oid));
  PERFORM dblink_exec('subtotal_a',
    'DELETE FROM public.customers WHERE phone_e164=''+34600000022''');
  PERFORM dblink_exec('subtotal_a','COMMIT');
  PERFORM dblink_exec('subtotal_a',
    'DROP FUNCTION public.test_concurrent_item_insert(uuid,text,double precision)');
  PERFORM dblink_exec('subtotal_a',
    'DROP FUNCTION public.test_concurrent_status_correction(uuid,text,double precision)');
  PERFORM dblink_disconnect('subtotal_a');
  PERFORM dblink_disconnect('subtotal_b');

  PERFORM pg_temp.record_test('P22',
    COALESCE(a_ok,false) AND COALESCE(b_ok,false) AND b_busy
      AND final_subtotal=2 AND final_lines=2
      AND COALESCE(status_a_ok,false) AND NOT COALESCE(status_b_ok,true)
      AND status_b_busy AND final_status='processing'
      AND correction_count=1 AND transition_count=1,
    format('líneas: A=%s B=%s espera=%s subtotal=%s líneas=%s; corrección: A=%s B=%s espera=%s estado=%s correcciones=%s transiciones=%s',
      a_ok,b_ok,b_busy,final_subtotal,final_lines,status_a_ok,status_b_ok,
      status_b_busy,final_status,correction_count,transition_count));
END $suite$;

\echo '--- RESULTADOS ---'
SELECT test_id,result,detail FROM test_results ORDER BY test_id;
SELECT count(*) FILTER(WHERE result='PASS') AS passed,
       count(*) FILTER(WHERE result='FAIL') AS failed,count(*) AS total
FROM test_results;
DO $$
DECLARE failures integer;
BEGIN
 SELECT count(*) INTO failures FROM test_results WHERE result='FAIL';
 IF failures>0 THEN RAISE EXCEPTION 'Suite fallida: % prueba(s) FAIL',failures; END IF;
END $$;
ROLLBACK;
\echo 'Pruebas finalizadas; datos ficticios revertidos.'
