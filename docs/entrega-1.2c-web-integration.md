# Subfase 1.2c — integración controlada del catálogo en el servidor

## Separación de canales
La ruta web `POST /api/chat` resuelve `CATALOG_SOURCE` por petición. Si no está definida, el proveedor usa JSON. En `json`, el servidor carga `data/catalog.js` sin abrir el pool PostgreSQL. En `postgres`, obtiene un cliente del pool, lee exclusivamente la vista `assistant_catalog_snapshot` con `almendras_app_ro` y libera el cliente antes de llamar al proveedor de IA. El catálogo cargado se inyecta en el contexto y en todas las herramientas de esa conversación.

El webhook de WhatsApp sigue llamando a `aiReply(..., "whatsapp")` sin catálogo inyectado; por tanto utiliza el objeto global `PRODUCTS` leído desde `data/catalog.js`. No consulta `CATALOG_SOURCE` ni el pool PostgreSQL.

## Fallos
Un fallo de conexión, consulta, vista vacía, orden incompleto, identificador duplicado o snapshot inválido se convierte en HTTP 503 con `code: CATALOG_UNAVAILABLE` y `mode: unavailable`. No hay fallback silencioso a JSON. La respuesta se produce antes de llamar a OpenAI y antes de guardar historial; el servidor permanece operativo y la sesión no incorpora el mensaje fallido. El pool mantiene un límite de conexión configurado y el cliente se libera en `finally`.

## Pruebas
- `npm run test:server-integration`: comparación de respuesta web JSON/PostgreSQL con llamada determinista a la herramienta de precio; fallo de catálogo 503 sin IA; aislamiento del webhook de WhatsApp.
- `npm run test:db-equivalence`: igualdad de las 151 fichas, orden y snapshot.
- Workflows previos: importación/idempotencia, permisos mínimos de repositorio y equivalencia de catálogo. Los workflows anteriores siguen verificando importación, permisos y equivalencia; las pruebas HTTP de integración se ejecutan mediante el nuevo script de npm.

Las pruebas usan bases PostgreSQL efímeras en CI. No despliegan ni cambian servicios externos.

## Alcance protegido
Solo se modifica `server.js`, `services/assistantCatalogProvider.js` y `package.json`; se añaden tres archivos de pruebas y esta documentación. No se modifican `main`, `test/entrega-1.1-postgresql`, catálogo JSON, fotos, migraciones, Render, iZap, credenciales ni configuración de WhatsApp. No se cambia el número comercial.
