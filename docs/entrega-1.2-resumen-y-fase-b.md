# Entrega 1.2 — resumen y contrato de integración de Fase B

**Rama:** `feature/entrega-1.2-postgresql`  
**Referencia de cierre revisada:** `266caf95bd90322f2c11479648cc755f407e3670`  
**Estado de este documento:** Entrega 1.2 (1.2a–1.2d) y Fase A cerradas formalmente. Las decisiones técnicas de Fase B quedan aprobadas como contrato; esto no inicia su implementación ni autoriza despliegues.

## 1. Resumen ejecutivo

La Entrega 1.2 prepara una capa PostgreSQL aislada para el catálogo, integra de forma controlada su lectura en el asistente web y deja implementado un repositorio transaccional de pedidos. El alcance se mantuvo en la rama de trabajo y en bases PostgreSQL efímeras/de prueba; no se ha conectado la persistencia de pedidos a las rutas HTTP, al carrito ni a WhatsApp.

### 1.2a — capa de datos e importación aislada del catálogo

- Incorpora pool PostgreSQL, contrato de datos, repositorios de catálogo/productos e importador idempotente.
- Importa y compara exactamente las 151 fichas del catálogo fuente, preservando los datos de origen y sin crear variantes ficticias.
- La ejecución de escritura exige la base de pruebas `almendras_test`; no habilita producción.
- Commit de arranque: [50b990941d0e123da6c9689806b4692e3239ffbc](https://github.com/jmlopez0211-web/almendras-de-malaga/commit/50b990941d0e123da6c9689806b4692e3239ffbc).

### 1.2b — equivalencia y lectura aislada

- Comprueba equivalencia entre catálogo JSON y snapshot PostgreSQL, incluidos los datos de producto y el orden.
- Define y prueba el rol de lectura restringida del asistente, sin conceder escritura.
- Incluye pruebas de permisos y de aislamiento.
- Commit representativo: [d423dde805b9f654c18589c319aa2621f6bfb480](https://github.com/jmlopez0211-web/almendras-de-malaga/commit/d423dde805b9f654c18589c319aa2621f6bfb480).

### 1.2c — integración controlada del catálogo en el asistente web

- La ruta web `POST /api/chat` resuelve la fuente de catálogo por petición: JSON por defecto o PostgreSQL cuando se configura expresamente.
- En modo PostgreSQL lee la vista de snapshot con rol de solo lectura y libera la conexión antes de invocar el proveedor de IA.
- Los fallos del catálogo producen HTTP 503 explícito; no se hace fallback silencioso a JSON.
- El webhook de WhatsApp permanece aislado y sigue usando el catálogo JSON global; no consulta el pool PostgreSQL.
- Añade pruebas de equivalencia HTTP, error 503 y aislamiento de WhatsApp.
- Commit representativo: [8cc5deba6c04c8000fffdea74773a1dec5dc5082](https://github.com/jmlopez0211-web/almendras-de-malaga/commit/8cc5deba6c04c8000fffdea74773a1dec5dc5082).
- Cierre de pruebas de integración/equivalencia: [71535d510539f6b224ffaf6326ba6f0be04c196c](https://github.com/jmlopez0211-web/almendras-de-malaga/commit/71535d510539f6b224ffaf6326ba6f0be04c196c).

### 1.2d — modelo y repositorio transaccional de pedidos

- Auditoría del modelo existente y contrato de escritura acotado.
- Migración aditiva 003: huella SHA-256 de payload, idempotencia y frontera privilegiada mediante funciones `SECURITY DEFINER`.
- Roles separados `almendras_order_executor` y `almendras_order_writer`; el escritor no recibe DML directo sobre pedidos, líneas ni historiales y no obtiene privilegios sobre `order_admin_corrections` ni `correct_order_status()`.
- `db/orderRepository.js` implementa creación transaccional, recuperación por ID/clave y listado por cliente. La creación completa cabecera y líneas dentro de una transacción; los fallos revierten la operación.
- Diez escenarios de prueba cubren creación, importes decimales, cotización pendiente, concurrencia/idempotencia, conflicto, rollback y aislamiento/permisos.
- Commit de la migración: [a11dbf156a4986240c8108ae3559ca25bcbb12cd](https://github.com/jmlopez0211-web/almendras-de-malaga/commit/a11dbf156a4986240c8108ae3559ca25bcbb12cd).
- Cadena de endurecimiento y documentación previa al cierre: `df653f0`, `e25a4f9`, `682e652`, `b0d2b62`.
- Commit de cierre revisado: [266caf95bd90322f2c11479648cc755f407e3670](https://github.com/jmlopez0211-web/almendras-de-malaga/commit/266caf95bd90322f2c11479648cc755f407e3670).

## 2. Evidencia de GitHub Actions

Los estados siguientes se han consultado en GitHub Actions; se distingue el último workflow verde disponible de cada bloque y no se extrapola un resultado a una ejecución que no ocurrió.

| Bloque validado | Workflow | Ejecución | Resultado |
|---|---|---:|---|
| Importación 1.2a y repetición idempotente | `postgres-catalog-import.yml` | [46677536292](https://github.com/jmlopez0211-web/almendras-de-malaga/actions/runs/46677536292), SHA `266caf9` | **success** |
| Equivalencia 1.2b e integración web/aislamiento WhatsApp 1.2c | `postgres-assistant-catalog-equivalence.yml` | [46616996867](https://github.com/jmlopez0211-web/almendras-de-malaga/actions/runs/46616996867), SHA `71535d5` | **success** |
| Repositorios, permisos mínimos y pruebas transaccionales 1.2d | `postgres-repository-tests.yml` | [46677536046](https://github.com/jmlopez0211-web/almendras-de-malaga/actions/runs/46677536046), SHA `266caf9` | **success** |

La ejecución 1.2d del SHA de cierre aplicó las migraciones 001, 002 y 003 en PostgreSQL 16 efímero con nombre exacto `almendras_test`, verificó permisos y ejecutó `node --test tests/order-repository.test.js`. El workflow de equivalencia 1.2b/1.2c tiene filtro por rutas y su última ejecución verde indicada corresponde al SHA `71535d5`, no al SHA `266caf9`.

Los workflows prueban en infraestructura efímera. Un estado verde no equivale a despliegue, migración de producción, activación de rutas ni envío real por WhatsApp.

## 3. Recursos y límites protegidos

Durante la Entrega 1.2 se mantuvieron fuera del alcance de integración y producción:

- Ramas `main` y `test/entrega-1.1-postgresql`: no fueron destino de los commits de esta entrega.
- Migraciones históricas `database/001_initial_v1.1.sql` y `database/002_catalog_source_order.sql`: no se modificaron; la ampliación de pedidos se hizo mediante migración aditiva 003.
- Fuente comercial `data/catalog.js`, precios, identificadores, referencias e imágenes: se trataron como fuente de solo lectura para la importación; no se autorizó corregir ni completar datos comerciales.
- Fotografías y referencias de imagen: no formaron parte de los cambios de 1.2.
- Render, iZap, configuración y credenciales de WhatsApp, y archivos `.env`: no se conectaron ni modificaron.
- La migración 003 y las pruebas de escritura de pedidos se ejecutaron exclusivamente en `almendras_test`.

**Precisión de alcance:** la subfase 1.2c sí modificó `server.js` para la integración controlada del catálogo en el asistente web, además de su proveedor y pruebas. En 1.2d, en cambio, `server.js`, rutas HTTP, carrito y WhatsApp quedaron expresamente intactos. Este documento no amplía ni revoca esas fronteras.

## 4. Contrato cerrado de integración — Fase B

Fase B queda definida como el siguiente contrato de diseño. No se implementa en este commit. Cualquier cambio de código, esquema, configuración o comportamiento comercial requiere aprobación posterior y ejecución separada.

### B1. Resolución de identidad de cliente por canal

- **Web:** la identidad se resolverá mediante identificación verificada en servidor. El `session_id` temporal del chat, el nombre y el teléfono escritos en el formulario no constituyen por sí solos autenticación.
- **WhatsApp:** el cliente se resolverá y vinculará mediante el teléfono remitente verificado por Cloud API (`msg.from`), recibido en un webhook cuya firma también debe validarse.
- Nunca se aceptará un `customerId` enviado directamente desde el navegador como prueba de identidad. Ningún canal podrá autorizar consultas usando un identificador de cliente no validado.
- El servicio de aplicación generará un contexto de acceso confiable después de resolver y autorizar la identidad.

### B2. Servicio intermedio entre las entradas y `db/orderRepository.js`

- Crear una capa de servicio de pedidos entre `server.js`/futuras rutas y el repositorio.
- Esa capa será responsable de validar el contexto autenticado, normalizar la solicitud, validar productos y snapshots contra la fuente de catálogo aprobada, calcular/normalizar importes decimales, generar la clave de solicitud y construir la entrada del repositorio.
- Las rutas no accederán directamente a tablas ni duplicarán reglas de negocio SQL.
- El servicio llamará a `createOrder`, `findOrderById`, `findOrderByRequestKey` y `listOrdersForCustomer` usando una conexión obtenida del pool y liberada en `finally`.
- Se adopta oficialmente la firma de cuatro argumentos `listOrdersForCustomer(client, customerId, pagination, accessContext)`, ya implementada en `db/orderRepository.js`. `accessContext.customerId` debe proceder exclusivamente del contexto autenticado del servidor y coincidir con `customerId`.
- La huella SHA-256 se calcula y valida en la capa de repositorio sobre el payload validado y su representación canónica; un hash aportado por el navegador nunca será autoritativo. La huella no sustituye autenticación ni autorización.
- No se ejecutarán llamadas a IA, WhatsApp, iZap ni otros sistemas externos dentro de la transacción PostgreSQL.

### B3. Idempotencia persistente y trazabilidad de mensajes

- La deduplicación de webhooks debe sobrevivir a reinicios y múltiples instancias; el `Set` en memoria actual no satisface ese requisito.
- Registrar de forma durable el identificador de evento/mensaje entrante, su estado de procesamiento, intentos, marcas temporales y resultado, con restricción única para impedir procesar dos veces el mismo evento.
- Registrar los mensajes salientes y los identificadores devueltos por WhatsApp, con estados de envío/aceptación/error y trazabilidad suficiente para reconciliar fallos.
- Definir estados y política de reintentos, incluyendo backoff, errores permanentes y mensajes que requieren intervención.
- No marcar un evento como completado únicamente por haber devuelto HTTP 200 al webhook. La respuesta HTTP, la aceptación del evento y la entrega del mensaje son hechos distintos.

### B4. Pedido desacoplado de notificación — patrón outbox

- Confirmar primero el pedido en PostgreSQL. La persistencia del pedido no dependerá de que WhatsApp esté disponible.
- En la misma transacción del pedido, insertar una intención de notificación en una tabla outbox; pedido y evento outbox se confirman o revierten juntos.
- Un worker separado reclama eventos pendientes, envía el mensaje y registra respuesta, identificador remoto, intentos y error.
- La entrega será al menos una vez; se diseñará idempotencia de salida para minimizar duplicados y reconciliar resultados ambiguos de la API externa.
- Un fallo de WhatsApp no debe crear otro pedido, borrar el pedido confirmado ni alterar precios, líneas o estados comerciales. La notificación no equivale a confirmación comercial del pedido.

### B5. Pruebas aisladas, sin número real ni efectos externos

- Usar PostgreSQL efímero `almendras_test`, fixtures controlados y rollback/limpieza verificable. La migración 003 conserva su barrera exclusiva para `almendras_test` hasta que se autorice expresamente una migración específica para el entorno integrado.
- Simular sesiones web, remitentes WhatsApp y firmas HMAC con secretos de prueba; no usar teléfonos reales ni números comerciales.
- Sustituir Graph API, OpenAI y otros servicios externos por dobles/mocks deterministas. Ninguna prueba enviará mensajes reales ni consumirá servicios comerciales.
- Probar identidad válida/ausente/contradictoria, aislamiento entre clientes, repetición concurrente de webhooks, reinicio/reprocesamiento, fallos de worker, reintentos, respuesta ambigua de proveedor y recuperación de outbox.
- Probar atomicidad pedido+outbox, unicidad de eventos, ausencia de pedidos duplicados y conservación del pedido ante fallo de notificación.
- Verificar explícitamente que no se alteran el catálogo, las fotos, los precios ni el flujo comercial existente.

## 5. Decisiones técnicas aprobadas para Fase B

Las tres decisiones que estaban pendientes quedan aprobadas y fijadas como criterio obligatorio de diseño para cualquier implementación futura:

1. **Identidad y vinculación de clientes.** En WhatsApp, el cliente se resolverá y vinculará mediante el teléfono remitente verificado por Cloud API (`msg.from`), con validación de la firma del webhook. En la web, la identidad se resolverá mediante identificación verificada en servidor. Nunca se aceptará un `customerId` enviado directamente desde el navegador como prueba de identidad.

2. **Firma de `listOrdersForCustomer` y huella SHA-256.** Se adopta oficialmente la firma de cuatro argumentos `listOrdersForCustomer(client, customerId, pagination, accessContext)`, ya implementada en `db/orderRepository.js`. `accessContext.customerId` debe proceder exclusivamente del contexto autenticado del servidor y coincidir con `customerId`. Se mantiene el cálculo de la huella SHA-256 en la capa de repositorio sobre el payload validado y canónico; cualquier hash enviado por el navegador carece de autoridad. La huella no sustituye autenticación ni autorización.

3. **Entorno de ejecución y migración 003.** La migración 003 conserva su barrera exclusiva para la base `almendras_test`. No se retirará ni modificará esa protección ni se ejecutará la migración en el entorno integrado hasta que se autorice expresamente una migración específica para dicho entorno, con destino, credenciales/roles, estrategia de rollback, observabilidad y ventana de activación definida.

## 6. Fuera de alcance hasta una autorización de implementación

Aunque las decisiones técnicas anteriores ya están aprobadas, no se inicia desarrollo ni integración en este cierre documental. Hasta que se autorice expresamente abrir la implementación de Fase B:

- No modificar `server.js`, rutas HTTP, carrito, `processWhatsApp()`, `sendWhatsApp()` ni el webhook.
- No conectar `db/orderRepository.js` a ningún punto de entrada ni crear endpoints de pedidos.
- No modificar migraciones 001/002 ni aplicar 003 fuera de `almendras_test`.
- No cambiar catálogo, fotos, precios, identificadores, Render, iZap, WhatsApp ni `.env`.
- No ejecutar envíos reales, despliegues ni migraciones integradas.

**Criterio de salida de este cierre:** Entrega 1.2 y Fase A quedan cerradas, y las tres decisiones de Fase B quedan aprobadas documentalmente. La implementación de Fase B requiere una decisión posterior y un plan de trabajo aprobado antes de cualquier cambio de código.

---
Documento de síntesis y contrato de diseño. La referencia de código y CI es el commit `266caf95bd90322f2c11479648cc755f407e3670`; este documento registra el cierre de Entrega 1.2/Fase A y la aprobación del contrato de Fase B, pero no afirma que Fase B esté implementada.
