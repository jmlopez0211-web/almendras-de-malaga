# Subfase 1.2d — auditoría del modelo de pedidos y contrato técnico

Estado: auditoría de esquema y permisos en PostgreSQL efímero; contrato propuesto para revisión. No implementa repositorios, endpoints ni flujos de pedidos.

## Alcance y fuentes

La revisión se realiza sobre la rama `feature/entrega-1.2-postgresql`, a partir de `database/001_initial_v1.1.sql` y `database/002_catalog_source_order.sql`. La migración 002 solo añade la posición original del catálogo y la vista de lectura del asistente; no altera el modelo de pedidos.

La validación de CI utiliza PostgreSQL 16 efímero con nombre exacto `almendras_test`. No conecta con Render, iZap, WhatsApp ni producción. La suite heredada `tests/postgres/001_initial_v1.1.test.sql` comprueba el comportamiento P01–P22 y termina con ROLLBACK de los datos de prueba. `tests/postgres/orders-readonly-audit.sql` consulta metadatos y permisos efectivos y falla ante cualquier concesión no prevista a los roles de lectura actuales.

## Informe de auditoría del esquema

### Clientes: `customers`

- Clave primaria UUID generada por PostgreSQL.
- `phone_e164` es nullable y, si tiene valor, debe cumplir el formato E.164 con prefijo `+`.
- Índice único parcial sobre `phone_e164` cuando no es NULL. Por tanto, puede haber varios clientes sin teléfono; el teléfono no es obligatorio por esquema.
- `display_name` y `email` son opcionales.
- `created_at` y `updated_at` tienen valores predeterminados; un trigger mantiene `updated_at` en las actualizaciones.

### Conversaciones: `conversations`

- Clave primaria UUID.
- `customer_id` referencia a `customers` con `ON DELETE SET NULL`.
- `channel` solo admite `whatsapp` o `web`; `provider` y `provider_account_id` son obligatorios.
- `external_conversation_id` es opcional. Hay unicidad parcial por `(channel, provider_account_id, external_conversation_id)` cuando el identificador externo no es NULL.
- Estado inicial `open`; los valores admitidos son `open`, `closed` y `handoff`.
- El índice por cliente y última actividad facilita búsquedas ordenadas. El esquema no comprueba que una conversación enlazada a un pedido pertenezca al mismo cliente; esa coherencia debe validarse en la capa de servicio si se permite enlazarla.

### Pedidos: `orders`

- Clave primaria UUID; `order_number` es opcional y único, pero el esquema no define secuencia, formato ni generador.
- `request_key` es obligatorio y único globalmente en la tabla. Es la clave disponible para deduplicar solicitudes.
- `customer_id` es obligatorio y usa `ON DELETE RESTRICT`.
- `conversation_id` y `originating_message_id` son opcionales y usan `ON DELETE SET NULL`; el segundo referencia a `messages`.
- Estado inicial permitido: `draft` o `pending_confirmation`. Estado de pago inicial: `unpaid` o `pending`.
- Moneda predeterminada: `EUR`. Los importes `subtotal`, `shipping_amount` y `total` son `NUMERIC(12,2)`, no coma flotante.
- `pricing_status` admite `estimated`, `confirmed` y `quote_required`. `shipping_quote_status` admite `not_applicable`, `provisional`, `confirmed` y `quote_required`.
- La restricción `orders_total_matches` controla las combinaciones válidas de estados e importes. Para precios estimados/confirmados con envío cuantificado exige `total = subtotal + shipping_amount`; en casos `quote_required` permite que los importes todavía no existan según las combinaciones declaradas.
- Índices por cliente/fecha, estado/fecha y conversación.

### Líneas: `order_items`

- Clave primaria UUID; `order_id` es obligatorio y tiene `ON DELETE CASCADE`.
- `product_id` y `product_variant_id` son referencias opcionales a catálogo y variante; ambas usan `ON DELETE SET NULL` para que el snapshot de la línea pueda sobrevivir a la desaparición de la referencia viva.
- `product_key_snapshot`, `product_name_snapshot`, `sale_mode_snapshot`, `quantity` y `unit_label_snapshot` son obligatorios.
- `quantity` debe ser entero positivo. Los modos permitidos son `weight`, `unit` y `fixed_pack`.
- Para `weight`, `weight_grams_per_unit` debe ser positivo y, salvo cotización pendiente, se exige `price_per_kg_snapshot` no negativo.
- Para `fixed_pack`, se exige peso positivo y `price_per_kg_snapshot` debe ser NULL.
- Para `unit`, peso y precio por kilogramo deben ser NULL.
- La restricción `order_item_line_total_matches` exige ausencia de precio e importe en líneas `quote_required`; en líneas estimadas/confirmadas exige `unit_price_snapshot` y que `line_total = round(unit_price_snapshot * quantity, 2)`.
- Índices por pedido y producto.

### Relaciones, triggers y funciones

- Los historiales `order_status_history` y `order_payment_history`, y la tabla `order_admin_corrections`, referencian al pedido con `ON DELETE RESTRICT`; por ello, un pedido con historial no se puede borrar físicamente.
- Al insertar un pedido, los triggers registran el estado inicial y el estado de pago inicial.
- Las transiciones de pedido se validan y generan `order_status_history`. La ruta normal definida es: `draft → pending_confirmation → confirmed → processing → ready → dispatched → delivered → completed`, con cancelaciones/rechazos solo en los saltos expresamente permitidos en la función.
- Las transiciones de pago también se validan y registran en `order_payment_history`.
- `correct_order_status(uuid,text,text,text)` es `SECURITY DEFINER`, fija `search_path = pg_catalog, public`, exige responsable y motivo de al menos diez caracteres y permite una corrección excepcional auditada. La migración revoca `EXECUTE` a `PUBLIC`; el comentario del DDL indica que el permiso se conceda explícitamente a un rol de backend administrativo una vez definido.
- El trigger de `order_items` bloquea las filas padre en orden UUID estable antes de insertar, actualizar o borrar líneas. Dos constraint triggers diferidos verifican al final de la transacción que el subtotal coincide con la suma de líneas y que una línea `quote_required` obliga a marcar el pedido de la misma manera.
- La validación diferida permite insertar primero la cabecera y después sus líneas dentro de la misma transacción; la coherencia se exige al COMMIT, no entre cada sentencia.

## Hallazgos y brechas que condicionan la implementación

1. **No existe un rol de escritura de pedidos.** Los roles actuales `almendras_app_test` y `almendras_app_ro` son roles de lectura con ámbitos distintos. Ninguno debe recibir acceso a clientes, conversaciones, pedidos o líneas.
2. **Los triggers no son todos SECURITY DEFINER.** Las funciones de trigger que escriben los historiales y las que bloquean/leen filas padre operan con el contexto de permisos del invocador. Conceder solamente `INSERT` sobre `orders` y `order_items` no basta: puede fallar al escribir los historiales o al ejecutar `SELECT … FOR UPDATE`; conceder DML directo sobre las tablas de historial permitiría falsificar auditoría. La futura ruta de escritura debe encapsular estas operaciones con una frontera privilegiada y `search_path` fijo, y probarla con el rol restringido. No se debe conceder al rol ordinario `UPDATE/DELETE` de historial ni acceso a `order_admin_corrections`.
3. **La clave idempotente no conserva huella del contenido.** `request_key` impide duplicar la clave, pero no permite distinguir en base de datos una repetición idéntica de una reutilización de la misma clave con un carrito distinto. Antes del repositorio se debe decidir cómo persistir y comparar una huella SHA-256 canónica del payload (o un snapshot canónico equivalente). Es una justificación concreta para valorar una migración aditiva; no se ha modificado ninguna migración en esta subfase.
4. **No hay referencia de versión del catálogo en la línea.** La línea guarda clave/nombre/precio como snapshot, pero no un `catalog_version_id` que permita enlazar el precio con `product_revisions` y `catalog_versions`. Para importes auditables se recomienda añadir una referencia de versión por línea, con FK restrictiva, y validar que producto, revisión y versión coinciden. El diseño no presupone que esa columna exista hoy.
5. **No existe generador de `order_number`.** No se debe inventar un formato ni usarlo como identidad técnica. La clave técnica actual es `orders.id`; `order_number` permanecerá NULL hasta definir numeración comercial.
6. **Hay reglas cruzadas que no están implementadas como constraints.** El esquema no fuerza que la moneda de cada línea coincida con la cabecera, que el precio unitario de peso sea el resultado de precio/kg por gramos, que haya al menos una línea, ni que una conversación pertenezca al mismo cliente. El contrato de aplicación debe validar estas condiciones, salvo que posteriormente se decida añadir constraints específicos.
7. **No hay autorización de cliente ni RLS en este modelo.** Las consultas deben estar filtradas por un `customer_id` obtenido de un contexto autenticado y confiable del servidor, nunca confiar en un identificador de cliente enviado sin verificar por el navegador. El esquema por sí solo no aísla clientes.
8. **No se define dirección, impuestos, método de envío, stock ni pago online.** No deben añadirse importes, disponibilidad o datos comerciales por inferencia. El envío solo puede representarse con los estados e importes que el comercio haya proporcionado.

## Contrato técnico propuesto (todavía no implementado)

### Operaciones internas del repositorio

- `createOrder(client, input)`: crea cabecera y líneas en una única transacción; devuelve el pedido persistido y su identificador UUID.
- `findOrderById(client, orderId, accessContext)`: consulta una cabecera y sus líneas; exige contexto de acceso validado.
- `findOrderByRequestKey(client, requestKey)`: recupera la solicitud idempotente existente; no equivale por sí sola a autorización para mostrar datos personales.
- `listOrdersForCustomer(client, customerId, pagination)`: lista solo pedidos del cliente ya autenticado; paginación con límite máximo y orden estable por `created_at DESC, id DESC`.

Son contratos de diseño, no funciones creadas ni endpoints HTTP aprobados.

### Datos de entrada y snapshots

- `requestKey`: obligatorio, opaco, estable entre reintentos de la misma solicitud y no reutilizable para otro contenido.
- Cliente: solo los datos disponibles y verificados que correspondan a `phone_e164`, `display_name` y `email`. El esquema permite teléfono NULL; la obligatoriedad comercial del teléfono sigue pendiente de decisión. No sobrescribir datos existentes con NULL ni actualizar datos de cliente sin una regla aprobada.
- Cada línea debe conservar `productId` cuando exista referencia viva, `productKeySnapshot`, `productNameSnapshot`, modo de venta, cantidad, etiqueta de unidad, peso por unidad, precio/kg, precio unitario, total de línea, moneda y estado de precio.
- Las líneas de peso deben almacenar peso entero en gramos y precio/kg del snapshot del catálogo usado. El cálculo propuesto para el precio por unidad es decimal: `round(price_per_kg_snapshot * weight_grams_per_unit / 1000, 2)`; el total de línea debe coincidir con la restricción existente. No usar `Number` binario para calcular importes.
- Para productos a peso variable, los formatos calculados por la aplicación no se convierten en filas ficticias de `product_variants`.
- Cada línea vinculada al catálogo deberá referenciar la versión exacta de catálogo incorporada en el snapshot, una vez aprobada la columna aditiva propuesta. Los datos de producto y precio recibidos del cliente no serán fuente autoritativa: el servidor debe validarlos contra la revisión de catálogo correspondiente.
- Todas las líneas y la cabecera deben compartir moneda; por ahora, la moneda fuente es EUR según el catálogo/DDL existente. No se permite conversión monetaria tácita.
- Si falta un precio o requiere confirmación, usar `quote_required` y NULL donde lo exige el DDL; nunca sustituirlo por cero. No presentar el pedido como confirmado antes de que el comercio lo confirme.
- `order_number` no se genera en esta fase. El UUID es la referencia técnica interna.

### Transacción e idempotencia

1. Obtener un único cliente del pool y ejecutar `BEGIN`.
2. Validar formato y normalizar entradas; calcular huella SHA-256 de una representación canónica versionada del payload.
3. Resolver o insertar cliente sin sobrescribir datos existentes; usar el índice único parcial del teléfono solo cuando el teléfono no sea NULL.
4. Comprobar `request_key`. Si ya existe, comparar la huella persistida: misma huella devuelve la misma orden; huella distinta produce conflicto de idempotencia sin modificar el pedido.
5. Verificar referencias de catálogo y preparar los snapshots e importes decimales en el servidor.
6. Insertar `orders` y todas las `order_items`; las validaciones diferidas deben cumplirse al COMMIT. La creación completa debe usar una única frontera de escritura privilegiada, sin DML directo a las tablas de historial desde el rol de aplicación.
7. Leer el resultado persistido, ejecutar `COMMIT` y devolver el mismo `id` ante un reintento idéntico. En cualquier excepción, ejecutar `ROLLBACK` y propagar un error tipado; liberar siempre el cliente en `finally`.

No se harán llamadas a IA, WhatsApp, iZap, correo ni otros servicios dentro de la transacción. La escritura PostgreSQL debe quedar confirmada antes de cualquier efecto externo futuro.

### Consulta y privacidad

- El repositorio consultará cabecera y líneas con consultas parametrizadas.
- La búsqueda por cliente debe recibir un `customer_id` validado por el servidor; el navegador no puede decidir libremente qué cliente consulta.
- Las referencias a conversación/mensaje serán opcionales. Si se aceptan, el repositorio verificará que la conversación corresponde al mismo cliente y al canal admitido; esta auditoría no autoriza a enlazar el webhook de WhatsApp.
- No habilitar listado global de pedidos al rol ordinario. Las vistas administrativas y las correcciones de estado requieren autorización separada.

### Permisos mínimos a diseñar y probar

El rol de escritura futuro debe ser distinto de `almendras_app_test` y `almendras_app_ro`, sin superusuario, creación de roles/bases, herencia ni bypass RLS. Como objetivo, solo necesitaría:

- `CONNECT` a la base efímera y `USAGE` en `public`.
- Lectura acotada de `customers`, `orders`, `order_items` y, si se permite enlazar, `conversations`.
- Validación de precios/referencias con lectura de `products`, `product_revisions` y `catalog_versions`.
- La capacidad de crear clientes, cabeceras y líneas únicamente mediante una función o procedimiento de escritura revisado con `SECURITY DEFINER` y `search_path` fijo. No conceder DML directo sobre historiales ni `order_admin_corrections`.
- Sin `UPDATE/DELETE/TRUNCATE` directo sobre pedidos o líneas para el rol ordinario. La corrección administrativa de estado, si se autoriza más adelante, usará `correct_order_status` solo desde una ruta autenticada de personal y un rol específico.
- Sin acceso a `messages`, `webhook_events`, credenciales o servicios externos en esta subfase.

El DDL actual no proporciona todavía esa frontera segura de creación; debe resolverse y probarse antes de crear `db/orderRepository.js`.

## Diseño de pruebas transaccionales para la siguiente etapa

| Caso | Preparación/acción | Resultado exigido |
|---|---|---|
| Creación normal | Cliente, pedido y varias líneas con snapshot y totales coherentes | Una cabecera, N líneas e historiales iniciales; COMMIT correcto |
| Importe decimal | Precio/kg × gramos y cantidad con redondeo decimal PostgreSQL | Valores exactos NUMERIC(12,2), subtotal y total coherentes |
| Cotización pendiente | Una línea `quote_required` | Pedido también `quote_required`; importes desconocidos permanecen NULL |
| Duplicado idéntico | Dos solicitudes con la misma clave y la misma huella, incluso concurrentes | Una sola orden; ambas respuestas resuelven al mismo UUID |
| Clave reutilizada | Misma clave con una huella diferente | Conflicto idempotente; ningún cambio en la orden original |
| Error tras cliente | Fallo forzado después de insertar/identificar cliente | ROLLBACK sin cliente huérfano creado por la transacción |
| Error tras cabecera | Fallo forzado después de insertar pedido | ROLLBACK sin pedido ni historiales residuales |
| Error en línea | Línea inválida o FK inválida después de insertar otras líneas | ROLLBACK de cabecera, líneas e historiales |
| Fallo diferido al COMMIT | Subtotal que no coincide con las líneas | COMMIT rechazado y rollback íntegro |
| Concurrencia en líneas | Dos conexiones modifican líneas del mismo pedido | Bloqueo del padre, total coherente y sin pérdida de actualización |
| Permisos | Ejecutar como rol ordinario restringido | Escritura solo por la frontera aprobada; historial y correcciones no manipulables |
| Lectura aislada | Usuario/cliente fuera del ámbito solicitado | Cero filas; no fuga de pedidos de otro cliente |
| Liberación del pool | Éxito y fallo en cualquier fase | Cliente liberado en ambos caminos |

## Límites de esta subfase

No se ha creado `db/orderRepository.js`, no hay rutas HTTP de pedidos, ni conexión con carrito, WhatsApp o servicios externos. No se ha modificado `database/001_initial_v1.1.sql` ni `database/002_catalog_source_order.sql`. El defecto conocido de `processWhatsApp()/sendWhatsApp()` permanece aparcado y separado.
