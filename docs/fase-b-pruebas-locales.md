# Fase B — guía de pruebas locales

## Alcance de esta entrega

La Fase B añade identidad verificada mediante OTP de WhatsApp, endpoints autenticados de pedidos, deduplicación persistente de mensajes y notificaciones mediante outbox. La migración 004 es aditiva y solo admite la base exacta `almendras_test`. No se ha autorizado su ejecución en un entorno integrado.

El pool de lectura existente `DATABASE_URL` sigue reservado al catálogo. Los endpoints y workers de pedidos usan un pool separado configurado mediante `ORDER_DATABASE_URL` (o, en test, `ORDER_WRITER_DATABASE_URL`) y el rol `almendras_order_writer`. No se debe conceder escritura al usuario del catálogo.

Los pedidos toman nombres, variantes, pesos y precios del snapshot PostgreSQL activo validado por la función transaccional existente. El cliente no puede enviar `customerId`, importes, snapshots de precio ni huellas SHA-256. El envío se deja en estado de cotización pendiente cuando corresponde; la API no inventa costes de transporte.

## Preparación PostgreSQL 16

Ejecutar desde la raíz del repositorio en una máquina con Docker, Node.js 22, `psql` y OpenSSL:

```bash
git checkout feature/entrega-1.2-postgresql
git pull
docker run --name almendras-phase-b-pg \
  -e POSTGRES_DB=almendras_test \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres \
  -p 5432:5432 -d postgres:16

export DATABASE_URL='postgresql://postgres:postgres@localhost:5432/almendras_test'
until pg_isready -h localhost -p 5432 -U postgres -d almendras_test; do sleep 1; done

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f database/001_initial_v1.1.sql
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f database/002_catalog_source_order.sql
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f database/003_orders_idempotency_write_boundary.sql
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f database/004_phase_b_identity_outbox.sql

npm install --no-save --no-package-lock --ignore-scripts --no-audit --no-fund
node scripts/import-catalog.js --apply --expect-database almendras_test

export ORDER_WRITER_ROLE_PASSWORD="$(openssl rand -hex 32)"
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/postgres/004_order_writer_role.sql
export ORDER_WRITER_DATABASE_URL="postgresql://almendras_order_writer:$ORDER_WRITER_ROLE_PASSWORD@localhost:5432/almendras_test"
export ORDER_DATABASE_URL="$ORDER_WRITER_DATABASE_URL"
```

La migración 004 aborta deliberadamente si la base activa no se llama exactamente `almendras_test`. No cambiar esa comprobación para hacer pruebas contra otra base.

## Ejecutar las pruebas

```bash
npm run check
npm run test:server-integration
npm run test:phase-b
node --test tests/order-repository.test.js
```

La suite `tests/phase-b-integration.test.js` usa dos conexiones: `DATABASE_URL` para inspección administrativa y `ORDER_WRITER_DATABASE_URL` para ejecutar las funciones con los permisos reales del rol escritor. Usa números españoles aleatorios de prueba, códigos OTP inyectados solo en el test y una implementación simulada de `fetch` para Graph API. No envía mensajes ni llama a Meta.

## Flujo web

1. `POST /api/auth/whatsapp/challenge` con `{"phone":"+34600000000","consent":true}` crea el desafío y una intención de envío OTP en outbox. El teléfono debe ser un número de prueba controlado por quien ejecuta la prueba.
2. `POST /api/auth/whatsapp/verify` con `{"challengeId":"...","phone":"+34600000000","code":"123456"}` valida el código y establece una cookie `HttpOnly`. El código fijo `123456` es exclusivo del generador de pruebas; en ejecución real se genera aleatoriamente.
3. `GET /api/auth/session`, `GET /api/orders` y `GET /api/orders/:id` requieren la cookie de servidor.
4. `POST /api/orders` requiere cookie verificada y cabecera `Idempotency-Key`. El cuerpo admite únicamente `items` y `customerNote`; los campos de identidad, precio y hash se derivan en servidor.

El endpoint de desafío envía el OTP por el outbox cuando hay credenciales de Cloud API configuradas. No probar ese endpoint en una instalación con credenciales reales salvo que se haya autorizado el envío a un teléfono de prueba. Las pruebas automatizadas no llaman a ese endpoint ni usan dichas credenciales.

## Flujo WhatsApp

El webhook valida `X-Hub-Signature-256`, persiste el evento entrante y el mensaje antes de devolver HTTP 200. La identidad se vincula desde el `msg.from` del payload autenticado. La deduplicación utiliza una clave única en PostgreSQL y sobrevive a reinicios.

Las consultas habituales siguen pasando al asistente con el catálogo JSON. Para la prueba controlada de creación de pedidos se admite el mensaje estructurado:

```text
PEDIDO: {"items":[{"productId":"ID_DEL_CATALOGO","weightGramsPerUnit":250,"quantity":1}]}
```

El `productId` debe existir y estar activo en el catálogo PostgreSQL. El mensaje no admite precios ni identificadores de cliente. La solicitud queda pendiente de confirmación comercial.

## Outbox y recuperación

El worker protegido por `PHASE_B_WORKER_TOKEN` se ejecuta mediante `POST /internal/workers/phase-b`. El webhook y la creación OTP también intentan activar el worker en segundo plano después de persistir sus eventos.

- HTTP 429 de Graph API queda en reintento con espera exponencial.
- Errores HTTP 4xx permanentes quedan en `dead`.
- Errores HTTP 408/5xx, timeouts o respuestas ambiguas quedan en `reconciliation_required` y no se reenvían automáticamente, para evitar duplicados cuando Meta pudo haber aceptado el mensaje.
- El pedido y su intención outbox se confirman en la misma transacción; un fallo de notificación no revierte ni duplica el pedido.

En un entorno integrado se debe configurar un ejecutor periódico autenticado para el worker y un procedimiento operativo para conciliar `reconciliation_required`. Esta guía no autoriza configurar Render, modificar `.env`, habilitar credenciales ni realizar despliegues.
