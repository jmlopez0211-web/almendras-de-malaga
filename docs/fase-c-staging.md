# Fase C — puesta en marcha de staging desde Android

## Alcance y protección

Esta guía despliega únicamente los recursos nuevos de staging. No se debe seleccionar, editar ni reutilizar el servicio Render de producción, su PostgreSQL, el proyecto iZap, el número comercial ni sus credenciales. La rama de despliegue aislado de esta auditoría es `audit/preproduction-fixes`, creada desde `feature/entrega-1.2-postgresql`. No desplegar ni fusionar `main` ni ramas de catálogo, SEO o fotografías.

El frontend de esta rama contiene una dirección de API de staging y una marca de entorno derivada del hostname. Antes de cualquier futura promoción a producción habrá que sustituir esa configuración de forma revisada; no desplegar esta configuración de staging en el frontend comercial.

## 1. Crear el entorno y PostgreSQL en Render

Desde Chrome en Android:

1. Abrir el Dashboard de Render y entrar en el workspace correcto.
2. Crear un proyecto separado llamado `almendras-staging` y trabajar únicamente en su entorno de staging. No mover recursos de producción a este proyecto. Si la cuenta permite bloquear conexiones entre entornos, activar ese bloqueo para staging.
3. Crear una base PostgreSQL nueva llamada `almendras-staging-db`, en la misma región que los servicios web y worker. Seleccionar PostgreSQL 16 y establecer el campo **Database** como `almendras_test` durante la creación; Render no permite cambiar el nombre lógico después.
4. En la página de la base, abrir **Info / Networking / Access Control** y retirar la regla pública `0.0.0.0/0` para deshabilitar conexiones externas. Los servicios Render de la misma región seguirán usando la conexión interna privada.
5. En **Connect**, copiar la **Internal Database URL**. No usar la External URL ni habilitar acceso desde la IP del móvil o desde GitHub Actions.
6. Guardar la URL y el hostname interno exacto solo en los secretos del proceso temporal de migraciones. No copiarlos a chats ni documentos.

La contraseña y la URL de PostgreSQL son secretos. Deben guardarse únicamente en Environment Variables / Secret Files del servicio correspondiente.

## 2. Crear el backend staging

1. Crear un Web Service llamado `almendras-staging-api`.
2. Seleccionar el repositorio `jmlopez0211-web/almendras-de-malaga` y la rama `audit/preproduction-fixes`.
3. Runtime: Node. Build command: `npm ci --ignore-scripts --no-audit --no-fund`. Start command: `npm start`.
4. Configurar región igual a PostgreSQL y health check path `/health` (no `/health/ready` durante el despliegue inicial).
5. Añadir estas variables (los valores sensibles se generan desde Render, no se escriben en el repositorio):

| Variable | Valor |
|---|---|
| `APP_ENV` | `staging` |
| `NODE_ENV` | `production` |
| `ALLOWED_ORIGINS` | `https://almendras-staging-web.onrender.com` |
| `DATABASE_URL` | URL interna de PostgreSQL con login `almendras_api_catalog`; hereda solo lectura de catálogo |
| `ORDER_DATABASE_URL` | URL interna de PostgreSQL con login `almendras_api_orders`; hereda funciones autorizadas del escritor, sin `SET ROLE` |
| `CATALOG_SOURCE` | `postgres` |
| `OPENAI_API_KEY` | clave de API OpenAI para el asistente de staging |
| `OPENAI_MODEL` | opcional; si se omite, el servidor utiliza `gpt-4.1-mini` |
| `PHASE_B_WORKER_TOKEN` | token aleatorio largo, exclusivo de staging |
| `WHATSAPP_ACCESS_TOKEN` | token de la aplicación de prueba de Meta |
| `WHATSAPP_PHONE_NUMBER_ID` | ID del número de prueba de Meta |
| `WHATSAPP_VERIFY_TOKEN` | secreto aleatorio del webhook de staging |
| `WHATSAPP_APP_SECRET` | App Secret de la aplicación Meta de staging |
| `WHATSAPP_API_VERSION` | versión Graph API vigente aprobada para la app de prueba |

No añadir `STAGING_DATABASE_URL`, `STAGING_DATABASE_HOST_ALLOWLIST` ni credenciales DDL al Web Service API ni al worker. Guardarlas únicamente en el proceso temporal de migraciones/importación/roles.

Render asignará la URL pública final del backend; el nombre habitual será `https://almendras-staging-api.onrender.com`. Confirmar la URL real en el Dashboard y compararla con el hostname que referencia `assistant-config.js`.

## 3. Ejecutar migraciones y carga del catálogo en staging

La primera ejecución se hace con un **Cron Job temporal** de Render, en la misma región y red privada que PostgreSQL. No se ejecuta desde el API Web Service ni desde producción.

1. Crear un Cron Job temporal llamado `almendras-staging-migrator`, desde el mismo repositorio y la rama `audit/preproduction-fixes`.
2. Build command: `npm ci --ignore-scripts --no-audit --no-fund`.
3. Command: `npm run staging:migrate && npm run staging:roles && npm run staging:catalog:import`.
4. Schedule: `0 0 29 2 *` (el disparo habitual se hará manualmente; esta programación evita una repetición accidental próxima).
5. Añadir a este Cron Job temporal las variables siguientes:

| Variable | Valor |
|---|---|
| `APP_ENV` | `staging` |
| `STAGING_DATABASE_URL` | Internal Database URL exclusiva de staging |
| `STAGING_DATABASE_HOST_ALLOWLIST` | Solo el hostname de esa URL, sin puerto ni comodines |
| `STAGING_ORDER_WRITER_PASSWORD` | Contraseña generada de al menos 40 caracteres |
| `STAGING_CATALOG_READER_PASSWORD` | Contraseña generada de al menos 40 caracteres para el lector de catálogo |
| `STAGING_API_CATALOG_PASSWORD` | Contraseña independiente de al menos 32 caracteres para `almendras_api_catalog` |
| `STAGING_API_ORDER_PASSWORD` | Contraseña independiente de al menos 32 caracteres para `almendras_api_orders` |

6. Abrir la pestaña **Runs** del Cron Job y pulsar **Trigger Run**. Revisar los logs hasta confirmar que las migraciones 001–006, el provisionamiento de roles y la importación terminan correctamente.
7. Si la ejecución termina en `failed` o `applying`, no repetirla automáticamente: revisar primero la tabla `staging_migration_audit` y el estado de PostgreSQL.
8. Tras guardar el resultado correcto, eliminar el Cron Job temporal para retirar las credenciales DDL. No borrar la base ni los servicios persistentes de staging.

El ejecutor comprueba `APP_ENV=staging`, `STAGING_DATABASE_URL`, el host autorizado y `current_database() = almendras_test`. Si algo no coincide, aborta. Ejecuta 001–006 en orden y registra huella SHA-256 y estado.

La API usa exclusivamente `almendras_api_catalog` en `DATABASE_URL` y `almendras_api_orders` en `ORDER_DATABASE_URL`. Son logins separados que heredan permisos mínimos de `almendras_app_test` y `almendras_order_writer`, respectivamente, sin permiso para ejecutar `SET ROLE`. El provisionador abre una conexión real con cada login, comprueba `current_user` y `current_database()`, verifica SELECT de catálogo y ausencia de escritura, y verifica EXECUTE de las funciones de pedidos e historial WhatsApp junto con la ausencia de lectura directa de `orders`. El rol histórico `almendras_app_ro` se reserva a la prueba de equivalencia del snapshot y no se usa como conexión del backend. No copiar los permisos administrativos del usuario migrador al backend. Las contraseñas de los dos logins API se generan y guardan como secretos en el proceso temporal de migraciones; al crear el API, `DATABASE_URL` se forma con el hostname exacto de la Internal Database URL y el usuario `almendras_api_catalog`; `ORDER_DATABASE_URL` se forma con el mismo hostname y el usuario `almendras_api_orders`. No añadir `STAGING_DATABASE_URL`, `STAGING_ORDER_WRITER_PASSWORD` ni `STAGING_CATALOG_READER_PASSWORD` al API ni al worker.

## 4. Crear frontend staging

1. Crear un Static Site nuevo llamado `almendras-staging-web` desde la misma rama.
2. Confirmar que la URL asignada coincide con el origen configurado en `ALLOWED_ORIGINS`.
3. Root Directory: repositorio raíz (`/`). Build command: `npm ci --ignore-scripts --no-audit --no-fund && npm run staging:web:build`. Publish Directory: `dist`. El sitio publicará las 191 páginas HTML y los recursos de `blog/`, `productos/`, `categorias/`, `data/`, `assets/`, `img/` y `js/` de `audit/preproduction-fixes`.
4. Abrir la URL desde Android. Debe verse el aviso «ENTORNO DE PRUEBAS» y no deben funcionar enlaces `tel:` ni enlaces de WhatsApp comerciales.

URL habitual: `https://almendras-staging-web.onrender.com`. Utilizar la URL real asignada por Render.

## 5. Worker periódico de staging sin coste de Render

Para respetar el presupuesto cero, no crear un Cron Job de Render: ese tipo de servicio puede generar un cargo mensual. La rama incorpora `.github/workflows/phase-b-staging-worker.yml` como definición preparada, pero **no se activa mientras no esté en la rama predeterminada de GitHub**. GitHub exige que los workflows de `schedule` y `workflow_dispatch` existan en la rama predeterminada. Como `main` está protegida y no se autoriza modificarla ni fusionar esta rama, el worker periódico queda pendiente de una decisión posterior. No se debe interpretar el archivo como un job ya programado.

1. Abrir GitHub desde Chrome Android y entrar en el repositorio `jmlopez0211-web/almendras-de-malaga`.
2. Ir a **Settings → Secrets and variables → Actions → New repository secret**.
3. Crear `STAGING_API_INTERNAL_URL` con la URL HTTPS pública exacta del API de staging: `https://almendras-staging-api.onrender.com`. Aunque el nombre histórico del parámetro diga INTERNAL, para GitHub Actions se usa la URL HTTPS pública del servicio; nunca una URL de producción.
4. Crear `PHASE_B_WORKER_TOKEN` con el mismo secreto aleatorio que está configurado en el API staging.
5. No fusionar el workflow en `main` para activarlo sin una autorización separada. Si más adelante se autoriza integrarlo en la rama predeterminada, ejecutar **Run workflow** y comprobar que el job termina en SUCCESS. El log solo muestra recuentos de eventos procesados, no el token.

El workflow llama a `POST /internal/workers/phase-b` con `Authorization: Bearer`. No necesita conexión a PostgreSQL ni permisos de escritura del repositorio. Si falta cualquiera de los dos secretos, el job queda omitido en lugar de fallar.

## 6. Configurar Meta Developers sin número comercial

1. Desde Chrome Android, entrar en [Meta for Developers](https://developers.facebook.com/apps) y crear una aplicación independiente. Elegir el caso de uso **Connect with customers through WhatsApp**; no seleccionar ni vincular el número comercial.
2. En la aplicación, abrir **Start using the API / API Setup**. Conectar o crear una Messaging account de pruebas. Meta mostrará un número remitente de prueba, su **Phone Number ID** y un token temporal.
3. En el campo **To**, añadir el número personal de pruebas en formato internacional y completar el código de confirmación. Enviar el mensaje de prueba `hello_world` y responder desde WhatsApp al número de pruebas para abrir la ventana de atención de 24 horas. El OTP del checkout actual se envía como texto libre; debe probarse con esa ventana abierta.
4. Para pruebas prolongadas, crear un System User en Business Settings, asignarle únicamente la app y la Messaging account de staging y generar un token con los permisos `whatsapp_business_messaging` y `whatsapp_business_management`. El token temporal de API Setup caduca y solo es adecuado para una prueba inicial.
5. En **App Dashboard → WhatsApp → Configuration**, o en **Use cases → Customize → Configuration** si se creó con el nuevo caso de uso, configurar:
   - **Callback URL**: `https://almendras-staging-api.onrender.com/webhook/whatsapp` (usar la URL real del API).
   - **Verify token**: un valor nuevo y aleatorio, idéntico al `WHATSAPP_VERIFY_TOKEN` de Render.
   - Verificar y guardar. Meta enviará un GET; el servidor debe devolver el `hub.challenge` con HTTP 200.
6. Suscribirse al campo `messages`. Ese campo notifica tanto los mensajes entrantes como los estados de mensajes salientes (`sent`, `delivered`, `read`, `failed`); no es necesario inventar un campo separado llamado `statuses`.
7. En **App Dashboard → Settings → Basic**, copiar el **App Secret**. Guardar App Secret, Verify Token, token de acceso, Phone Number ID y versión Graph API compatible únicamente en los secretos del API staging.
8. Desde el número personal de pruebas, enviar un mensaje al número de prueba de Meta. Confirmar que el webhook lo recibe, y repetir el mismo mensaje para comprobar que la deduplicación evita duplicados. Después, iniciar el OTP desde el checkout web y probar el registro de pedido.

Los nombres de menú de Meta/Render pueden cambiar. No completar este proceso con activos comerciales ni aceptar una sustitución de número que pertenezca a producción.

## 7. Comprobaciones desde el móvil

Abrir estas direcciones en Chrome Android:

- `https://<staging-web-real>/`: catálogo y carrito de staging.
- `https://<staging-api-real>/health`: servicio activo y entorno.
- `https://<staging-api-real>/health/ready`: API y ambas conexiones PostgreSQL disponibles.
- `https://<staging-api-real>/api/auth/session`: antes de OTP debe dar `401`; después, desde el frontend con cookie debe dar sesión autenticada.

El checkout se ejecuta desde el carrito, no escribiendo un POST en la barra del navegador. Se debe recibir el OTP en el destinatario de prueba, verificarlo y registrar un pedido. La respuesta debe mostrar `pending_confirmation` y nunca un pago confirmado.

## 8. GitHub Actions y pruebas live

El workflow `.github/workflows/phase-c-staging-e2e.yml` usa un PostgreSQL efímero en el runner cloud. Ejecuta guardas, migraciones 001–006, provisionamiento del usuario de pruebas, importación de catálogo, pruebas integradas Fase B y nuevas pruebas de C.

Para habilitar además la comprobación live de Render, añadir a GitHub Actions Environment `staging` las variables no sensibles `STAGING_API_BASE_URL` y `STAGING_FRONTEND_URL`. La prueba live exige que ambas direcciones identifiquen staging. No añadir secretos de Meta a la suite que no los necesite.

## 9. Criterio de aceptación y no promoción

No se considera staging listo hasta que:
- migraciones 001–006 aparecen aplicadas y sus checksums coinciden;
- la importación compara exactamente los 151 productos;
- `/health/ready` responde 200;
- OTP, cookie de sesión y consulta de pedidos funcionan;
- la misma Idempotency-Key no crea dos pedidos;
- un webhook repetido no duplica el evento;
- un timeout de Meta queda en conciliación sin reenvío automático;
- mensajes/statuses se reciben usando solo el número de prueba;
- el checkout móvil conserva el carrito si falla una solicitud;
- no existe enlace operativo a teléfono o WhatsApp comercial desde staging.

Este cierre no autoriza despliegue o migración a producción. La promoción requerirá una revisión independiente, configuración explícita de producción, plan de rollback y aprobación separada.
