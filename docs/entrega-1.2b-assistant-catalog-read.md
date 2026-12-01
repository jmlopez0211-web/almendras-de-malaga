# Entrega 1.2b — lectura aislada y equivalencia del catálogo

## Hallazgo sobre el orden
El snapshot `product_revisions.source_snapshot` usa PostgreSQL `JSONB`. Conserva valores, campos ausentes y cadenas vacías, pero JSONB no garantiza el orden de las propiedades del objeto. Por tanto, no es una fuente válida para reconstruir el orden de las 151 fichas.

La solución es `product_revisions.source_position`: un entero de base cero asignado durante `Object.entries(window.PRODUCTS)`. Se guarda por pareja producto/versión, con índice único por versión. No cambia el SHA-256, el snapshot ni la clave del producto. La segunda importación conserva la idempotencia y actualiza la posición; también completa posiciones para una revisión ya importada antes de esta migración.

## Vista y permisos
La migración `database/002_catalog_source_order.sql` crea `assistant_catalog_snapshot`, que une el producto vigente con su snapshot y posición. La vista no filtra por `active` y no impone un límite de filas. El rol `almendras_app_ro` recibe SELECT sobre la vista, pero no sobre `products` ni `product_revisions`, y no recibe privilegios de escritura.

## Proveedor
`services/assistantCatalogProvider.js` permite cargar JSON o PostgreSQL sin abrir conexiones por sí mismo. El valor predeterminado de `CATALOG_SOURCE` es `json`; en ese modo lee únicamente `data/catalog.js` y no invoca el pool. El modo postgres requiere un cliente explícito y reconstruye el objeto por `source_position`. Rechaza identificadores duplicados, posiciones ausentes/no contiguas y snapshots inválidos. Esta subfase no integra el proveedor en `server.js`.

## Alcance del catálogo actual
El JSON de esta rama contiene 151 productos y no contiene campos de stock ni `active`. La base marca los productos importados como activos, pero ese estado operativo no filtra la reconstrucción. Las pruebas marcan una ficha como inactiva solo en PostgreSQL efímero y comprueban que siguen apareciendo las 151 fichas, sin inyectar `active` ni `stock` en el objeto JSON.

Los valores ausentes, vacíos y los metadatos originales se comparan contra `source_snapshot`. Los precios comerciales se toman del snapshot original; la importación sigue comprobando por separado el precio NUMERIC(12,2).

## Validación
`npm run test:db-equivalence` comprueba que el modo por defecto JSON no ejecuta consultas PostgreSQL y, cuando existe `APP_DATABASE_URL`, conecta mediante `almendras_app_ro` para comparar el orden, los identificadores y la estructura de los 151 productos.

Los workflows de importación y repositorio aplican también la nueva migración para conservar las pruebas previas. Las pruebas usan PostgreSQL 16 efímero, sin credenciales persistentes.

## Límites
No se modifican `server.js`, el catálogo fuente, las fotografías, `main`, `test/entrega-1.1-postgresql`, Render, iZap, WhatsApp ni archivos `.env`. No se crean pedidos ni se habilita PostgreSQL como fuente predeterminada.
