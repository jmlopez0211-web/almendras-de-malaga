# Auditoría de identidad y duplicados de fotografías publicadas

**Fecha:** 2026-12-06  
**Rama de corrección:** `fix/catalog-image-identity-2026-12`  
**Base auditada:** `main`, commit `16e8d972b714b013a18f7843d2bc7df6f02c8e1f`

## Alcance

Se revisaron las 151 fichas del catálogo, las imágenes de `assets/products/`, sus referencias locales y la imagen local de nuez chilena. Se inspeccionaron visualmente los archivos locales y se compararon los identificadores de blob de GitHub para detectar copias byte a byte.

Esta auditoría se centra en que la imagen represente el producto correcto y no esté duplicada en otro producto. No puntúa la calidad estética, la resolución ni la idoneidad comercial. Las referencias externas alojadas fuera del repositorio quedan pendientes de inspección visual independiente.

## Inventario antes y después de la corrección

| Medida | Antes | En esta rama |
|---|---:|---:|
| Fichas de producto | 151 | 151 |
| Fichas con referencia de imagen | 121 | 120 |
| Fichas sin referencia de imagen | 30 | 31 |
| Archivos en `assets/products/` | 51 | 50 |
| Referencias del catálogo a `assets/products/` | 46 | 45 |
| Archivos locales no referenciados | 5 | 5 |
| Rutas locales compartidas entre productos | 0 | 0 |
| Pares de archivos byte a byte idénticos | 1 | 0 |

Los cinco archivos locales no referenciados se conservan; no se borran por estar fuera del catálogo. La ficha de Macadamia tostada con sal queda sin foto hasta disponer de una imagen distinta confirmada. No se sustituye por una imagen aproximada.

## Hallazgo confirmado: Macadamia tostada

Antes de la corrección, estos dos archivos tenían el mismo blob SHA de GitHub y, por tanto, eran copias binarias exactas:

- `assets/products/macadamia-tostada-sal-propia.webp`
- `assets/products/pictolin-eucalipto-con-azucar-propia.webp`

Ambos tenían SHA de blob `ed0ac9fc089452355063e6a2f13c092a4511b0fa` y tamaño de 53.796 bytes.

El catálogo asignaba una copia a **Macadamia tostada con sal** y la otra a **Macadamia tostada sin sal**. La segunda llevaba además un nombre de archivo de Pictolín. Esto duplicaba la misma fotografía entre dos variantes y dejaba una falsa referencia de Pictolín.

La identificación posterior confirmada por el propietario asigna la fotografía 16 (`aportacion-16.webp`) a **Macadamia tostada sin sal**. También se corrigió el manifiesto de las 19 fotografías propias para que registre esa misma asignación. La corrección:
- conserva esa fotografía una sola vez, con el nombre `macadamia-tostada-sin-sal-propia.webp`;
- la asigna únicamente a Macadamia tostada sin sal;
- deja Macadamia tostada con sal sin fotografía hasta disponer de una imagen distinta confirmada;
- elimina la copia con nombre de Pictolín, sin tocar la fotografía verde correcta de `pictolinEucaliptoCA.webp`.

## Otros puntos que requieren confirmación de identidad

- **Bastón de almendra:** la imagen actual representa visualmente una barra o pieza compacta con almendra, mientras que la descripción de la ficha dice «almendra cortada en bastones». No se cambia automáticamente: hay que confirmar si el producto real es una barra o almendra en bastones.
- **Marcona:** la fotografía muestra almendras, pero la variedad Marcona no puede distinguirse de forma concluyente solo por la imagen. Se conserva la asignación del propietario, sin convertir la apariencia en una prueba de variedad.
- **Granillo de almendra:** existe un archivo local antiguo no referenciado; la ficha actual utiliza otra referencia. No se altera ese archivo ni se le asigna al catálogo.

## Referencias externas y coincidencia de producto

El catálogo contiene **74 referencias externas**. Tras normalizar las URL y comparar las páginas de origen registradas, no aparecen dos fichas apuntando a la misma URL o a la misma página de origen. Esto descarta reutilizaciones por referencia idéntica, pero no demuestra que dos URL externas distintas no sirvan el mismo archivo: para eso habría que descargar y comparar sus bytes.

Se contrastaron visualmente varias referencias externas con sus páginas de origen. La mayoría de las muestras revisadas representan la familia correcta del producto. Quedan señalados estos casos concretos:

- **Pipa de calabaza pelada tostada:** la página de origen llama a la imagen «Shelled and fried pumpkin seeds» (semillas peladas y fritas), mientras que la ficha indica «tostada». La preparación no coincide literalmente; queda pendiente de una imagen de tostadas o confirmación del propietario.
- **Bastón de almendra:** la fotografía local parece representar una barra o pieza compacta, mientras que la descripción de la ficha dice «almendra cortada en bastones». La foto y el texto no describen claramente el mismo formato.
- **Variantes que no se distinguen solo por la foto:** sal/sin sal, aceite utilizado y algunas variedades u orígenes no pueden probarse por apariencia. No se da por confirmada una variante solo porque la imagen muestre el fruto seco correcto.

No se borran ni sustituyen estos casos en esta corrección porque no hay una fotografía alternativa confirmada para asignarles.

## Salvaguardas

- No se modifican precios, nombres, identificadores ni descripciones.
- No se generan fotografías nuevas ni se sustituyen imágenes con candidatas de búsqueda.
- Los productos sin imagen continúan sin imagen; no se rellenan con fotografías aproximadas.
- La corrección se prepara en una rama separada y no se publica directamente en `main`.
