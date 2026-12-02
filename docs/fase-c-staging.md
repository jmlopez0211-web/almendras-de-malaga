# Fase C — puesta en marcha de staging desde Android

## Alcance y protección

Esta guía despliega únicamente los recursos nuevos de staging. No se debe seleccionar, editar ni reutilizar el servicio Render de producción, su PostgreSQL, el proyecto iZap, el número comercial ni sus credenciales. La rama de código es `feature/entrega-1.2-postgresql`; la Fase C no autoriza fusionarla con `main`.

El frontend de esta rama contiene una dirección de API de staging y una marca de entorno derivada del hostname. Antes de cualquier futura promoción a producción habrá que sustituir esa configuración de forma revisada; no desplegar esta configuración de staging en el frontend comercial.

## 1. Crear el entorno y PostgreSQL en Render

Desde Chrome en Android:

1. Abrir el Dashboard de Render y entrar en el workspace correcto.
2. Crear un entorno/proyecto independiente llamado `almendras-staging` (o la separación equivalente disponible en la cuenta). No introducir recursos de producción en él.
3. Crear una base PostgreSQL nueva llamada `almendras-staging-db`, en la misma región que los servicios web y worker.
4. Mantener la base privada. No habilitar acceso público para GitHub Actions ni para el teléfono.
5. Conservar su Internal Database URL para los servicios de Render. La base de datos lógica debe ser `almendras_test`; si el proveedor genera otro nombre, crear/configurar explícitamente esa base antes de ejecutar migraciones.
6. Copiar el hostname interno exacto, sin copiar contraseñas a chats ni documentos.

La contraseña y la URL de PostgreSQL son secretos. Deben guardarse únicamente en Environment Variables / Secret Files del servicio correspondiente.

## 2. Crear el backend staging

1. Crear un Web Service llamado `almendras-staging-api`.
2. Seleccionar el repositorio `jmlopez0211-web/almendras-de-malaga` y la rama `feature/entrega-1.2-postgresql`.
3. Runtime: Node. Build command: `npm install --no-audit --no-fund`. Start command: `npm start`.
4. Configurar región igual a PostgreSQL.
5. Añadir estas variables (los valores sensibles se generan desde Render, no se escriben en el repositorio):

| Variable | Valor |
|---|---|
| `APP_ENV` | `staging` |
| `NODE_ENV` | `production` |
| `ALLOWED_ORIGINS` | `https://almendras-staging-web.onrender.com` |
| `STAGING_DATABASE_HOST_ALLOWLIST` | hostname interno exacto (solo en el ejecutor de migraciones/importación) |
| `DATABASE_URL` | conexión del usuario `almendras_app_test`, lector de catálogo sin permisos de escritura |
| `ORDER_DATABASE_URL` | conexión de `almendras_order_writer` en la base staging |
| `CATALOG_SOURCE` | `postgres` |
| `PHASE_B_WORKER_TOKEN` | token aleatorio largo, exclusivo de staging |
| `WHATSAPP_ACCESS_TOKEN` | token de la aplicación de prueba de Meta |
| `WHATSAPP_PHONE_NUMBER_ID` | ID del número de prueba de Meta |
| `WHATSAPP_VERIFY_TOKEN` | secreto aleatorio del webhook de staging |
| `WHATSAPP_APP_SECRET` | App Secret de la aplicación Meta de staging |
| `WHATSAPP_API_VERSION` | versión Graph API vigente aprobada para la app de prueba |

No añadir `STAGING_DATABASE_URL` ni credenciales DDL al Web Service API ni al Cron Worker. Guardarlas únicamente en el proceso temporal de migraciones/importación/roles.

Render asignará la URL pública final del backend; el nombre habitual será `https://almendras-staging-api.onrender.com`. Confirmar la URL real en el Dashboard y compararla con el hostname que referencia `assistant-config.js`.

## 3. Ejecutar migraciones y carga del catálogo en staging

La primera ejecución debe realizarse desde un servicio temporal/proceso one-off de Render conectado por red privada a la nueva base. No se ejecuta en el Web Service de producción. En ese proceso estarán `STAGING_DATABASE_URL`, `STAGING_DATABASE_HOST_ALLOWLIST`, `STAGING_ORDER_WRITER_PASSWORD` y `STAGING_CATALOG_READER_PASSWORD`; el Web Service API y el Cron Worker no recibirán la URL administrativa.

Variables necesarias en ese proceso temporal:

- `APP_ENV=staging`
- `STAGING_DATABASE_URL`: URL interna exclusiva de staging.
- `STAGING_DATABASE_HOST_ALLOWLIST`: hostname interno exacto, sin comodines.
- `STAGING_ORDER_WRITER_PASSWORD`: contraseña aleatoria de al menos 40 caracteres.
- `STAGING_CATALOG_READER_PASSWORD`: contraseña distinta, aleatoria y de al menos 40 caracteres. Se provisiona para dos perfiles de solo lectura separados: `almendras_app_test` (lectura de catálogo operativo) y `almendras_app_ro` (solo lectura de la vista de equivalencia).

Comandos, en este orden:

```bash
npm install --no-audit --no-fund
npm run staging:migrate
npm run staging:roles
npm run staging:catalog:import
```

El ejecutor comprueba entorno, URL PostgreSQL, hostname autorizado y `current_database() = almendras_test`. Si alguno no coincide, aborta. Ejecuta 001–005 en orden y registra huella SHA-256/estado. Un estado `failed` o `applying` no se repite automáticamente: primero debe revisarse PostgreSQL y el registro de migraciones.

La API usa `almendras_app_test` en `DATABASE_URL` y `almendras_order_writer` en `ORDER_DATABASE_URL`. El rol histórico `almendras_app_ro` se reserva a la prueba de equivalencia del snapshot y no se usa como conexión del backend. No copiar los permisos administrativos del usuario migrador al backend.

## 4. Crear frontend staging

1. Crear un Static Site nuevo llamado `almendras-staging-web` desde la misma rama.
2. Confirmar que la URL asignada coincide con el origen configurado en `ALLOWED_ORIGINS`.
3. El sitio deberá publicar el `index.html`, `assistant-config.js`, `data/`, `assets/`, `js/` y `styles.css` de esa rama.
4. Abrir la URL desde Android. Debe verse el aviso «ENTORNO DE PRUEBAS» y no deben funcionar enlaces `tel:` ni enlaces de WhatsApp comerciales.

URL habitual: `https://almendras-staging-web.onrender.com`. Utilizar la URL real asignada por Render.

## 5. Crear Cron Job de staging

1. Crear un Cron Job llamado `almendras-staging-worker`, misma región y repositorio/rama de staging.
2. Build command: `npm install --no-audit --no-fund`.
3. Command: `npm run staging:worker:once`.
4. Schedule: `*/1 * * * *` (cada minuto).
5. Añadir `APP_ENV=staging`, `STAGING_API_INTERNAL_URL=http://almendras-staging-api:10000` (usar el hostname/puerto privado reales) y el mismo `PHASE_B_WORKER_TOKEN` exclusivo de staging.

El worker solo llama a `POST /internal/workers/phase-b`. No expone un puerto público ni recibe credenciales de base de datos.

## 6. Configurar Meta Developers sin número comercial

1. Entrar en Meta for Developers desde el navegador Android y crear/seleccionar una aplicación de pruebas independiente.
2. Añadir el producto WhatsApp y completar el alta del número de prueba que proporciona Meta.
3. Desde WhatsApp > API Setup, añadir tu número personal de pruebas como destinatario permitido y completar el proceso de verificación.
4. Copiar el Phone Number ID y generar un token de pruebas/sistema limitado a esta aplicación. No reutilizar el token de WhatsApp Business comercial.
5. Configurar el webhook de la app con la URL real `https://almendras-staging-api.onrender.com/webhook/whatsapp`, un Verify Token nuevo y la suscripción al campo `messages`. Meta envía en ese campo tanto mensajes como actualizaciones `statuses`.
6. Guardar App Secret, Verify Token, token de acceso y Phone Number ID únicamente en las variables protegidas del servicio API staging.
7. Confirmar que el número de prueba puede iniciar conversaciones con el destinatario autorizado y que llegan mensajes y estados de entrega al webhook.

Los nombres de menú de Meta/Render pueden cambiar. No completar este proceso con activos comerciales ni aceptar una sustitución de número que pertenezca a producción.

## 7. Comprobaciones desde el móvil

Abrir estas direcciones en Chrome Android:

- `https://<staging-web-real>/`: catálogo y carrito de staging.
- `https://<staging-api-real>/health`: servicio activo y entorno.
- `https://<staging-api-real>/health/ready`: API y ambas conexiones PostgreSQL disponibles.
- `https://<staging-api-real>/api/auth/session`: antes de OTP debe dar `401`; después, desde el frontend con cookie debe dar sesión autenticada.

El checkout se ejecuta desde el carrito, no escribiendo un POST en la barra del navegador. Se debe recibir el OTP en el destinatario de prueba, verificarlo y registrar un pedido. La respuesta debe mostrar `pending_confirmation` y nunca un pago confirmado.

## 8. GitHub Actions y pruebas live

El workflow `.github/workflows/phase-c-staging-e2e.yml` usa un PostgreSQL efímero en el runner cloud. Ejecuta guardas, migraciones 001–005, provisionamiento del usuario de pruebas, importación de catálogo, pruebas integradas Fase B y nuevas pruebas de C.

Para habilitar además la comprobación live de Render, añadir a GitHub Actions Environment `staging` las variables no sensibles `STAGING_API_BASE_URL` y `STAGING_FRONTEND_URL`. La prueba live exige que ambas direcciones identifiquen staging. No añadir secretos de Meta a la suite que no los necesite.

## 9. Criterio de aceptación y no promoción

No se considera staging listo hasta que:
- migraciones 001–005 aparecen aplicadas y sus checksums coinciden;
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
