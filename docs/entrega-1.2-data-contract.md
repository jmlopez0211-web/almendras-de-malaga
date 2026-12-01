# Entrega 1.2 — contrato inicial de datos

Estado: contrato técnico para pruebas aisladas. No autoriza conexión de producción ni cambia la fuente maestra.

## Fuente y clave

- Fuente canónica de esta fase: `data/catalog.js`, asignación `window.PRODUCTS`.
- El objeto contiene 151 productos. La clave de cada propiedad es el `product_id`; no se deriva ni se regenera.
- El SHA-256 se calcula sobre los bytes UTF-8 del archivo completo y se registra en `catalog_versions.source_sha256`.
- El objeto original de cada producto se guarda íntegro en `product_revisions.source_snapshot` (JSONB), para conservar también campos ausentes y valores originales.

## Mapeo

| Origen | Destino PostgreSQL | Regla |
|---|---|---|
| Clave del objeto | `products.product_id` | Exacta, sin renombrar |
| `name` | `name` | Obligatorio, literal |
| `desc` | `description` | Obligatorio, literal |
| `tag` | `tag` | Opcional; ausente/vacío -> NULL |
| `category` | `category` | Obligatorio, literal |
| `price` | `price_per_kg` | NUMERIC(12,2), cadena decimal normalizada a dos decimales sin cálculo binario |
| implícito por catálogo | `default_sale_mode` | `weight`: el precio de origen es por kg |
| implícito | `currency` | `EUR`, moneda del catálogo comercial |
| `image` | `image` | Opcional; ausente/vacío -> NULL |
| `imageVerified` | `image_verified` | Solo true si el origen es exactamente true; el resto false por restricción NOT NULL del esquema |
| `imageCredit` | `image_credit` | Opcional; ausente/vacío -> NULL |
| `imageSource` | `image_source` | Opcional; ausente/vacío -> NULL |
| `imageLicense` | `image_license` | Opcional; ausente/vacío -> NULL |
| snapshot original | `product_revisions.source_snapshot` | Preserva los campos opcionales exactamente como estaban |

Los metadatos de imagen no se infieren ni se completan. La normalización de `image_verified` a false cuando el campo no está presente es una adaptación del esquema actual, no una afirmación de que la imagen haya sido revisada; el snapshot permite distinguir false explícito de propiedad ausente.

## Variantes y precios

Los precios actuales son precios por kilogramo. Los formatos calculados por la aplicación (100 g, 250 g, 500 g, 1 kg y formatos mayores disponibles en el asistente) no se importan como variantes independientes. Por ello, esta importación crea cero filas en `product_variants`.

No se generan precios nuevos, SKU, stock, origen, alérgenos, ingredientes ni atributos de producto. Los importes se transfieren como decimal exacto con escala de dos posiciones para el tipo NUMERIC(12,2).

## Idempotencia y límites de escritura

- La versión de catálogo se identifica por SHA-256.
- Productos se insertan o actualizan por su `product_id`.
- Revisiones se insertan una vez por pareja producto/versión.
- Todo el proceso de importación y comparación se ejecuta en una única transacción; ante diferencias, se hace ROLLBACK.
- No se borran productos que no estén en la fuente.
- El modo predeterminado del importador es dry-run; para escribir se requieren `--apply`, `--expect-database almendras_test` y `DATABASE_URL`.
- El proceso comprueba en el servidor que la base se llama exactamente `almendras_test` y que PostgreSQL es 13 o superior.
- El workflow crea una instancia efímera PostgreSQL 16; no reutiliza credenciales ni datos de servicios comerciales.

## Repositorios iniciales

- `db/pool.js`: pool PostgreSQL basado en `pg`; no carga archivos `.env`.
- `db/catalogRepository.js`: versionado, upsert de productos y snapshots.
- `db/productRepository.js`: lectura por ID y listado filtrado/paginado.
- `db/catalogContract.js`: parser, hash, validación y mapeo del contrato.
- `scripts/import-catalog.js`: dry-run o importación protegida con comparación posterior.

## Criterio de aceptación de la importación

PASS requiere simultáneamente:
1. 151 productos fuente.
2. 151 productos comparados para la versión importada.
3. 151 productos en la base aislada.
4. Cero diferencias en identificador, nombre, descripción, categoría, precio y campos de imagen.
5. Snapshot JSON original equivalente, sin depender del orden de las claves.
6. Segunda ejecución idempotente, sin duplicar productos ni revisiones.

Este contrato no implica integración de `server.js`, creación de pedidos, migración del carrito ni cambios en la web.
