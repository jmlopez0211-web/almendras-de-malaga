# Auditoría de identidad y duplicados de fotografías publicadas

**Fecha:** 2026-12-06  
**Rama de corrección:** `fix/catalog-image-identity-2026-12`  
**Base auditada:** `main`, commit `16e8d972b714b013a18f7843d2bc7df6f02c8e1f`

## Alcance

Se revisaron las 151 fichas del catálogo, las 51 imágenes de `assets/products/`, sus referencias locales y la imagen local de nuez chilena. Se inspeccionaron visualmente los archivos locales y se compararon los identificadores de blob de GitHub para detectar copias byte a byte.

Esta auditoría se centra en que la imagen represente el producto correcto y no esté duplicada en otro producto. No puntúa la calidad estética, la resolución ni la idoneidad comercial. Las referencias externas alojadas fuera del repositorio quedan pendientes de inspección visual independiente.

## Inventario

- Fichas de producto: **151**
- Fichas con referencia de imagen: **121**
- Fichas sin referencia de imagen: **30**
- Archivos en `assets/products/`: **51**
- Referencias del catálogo a archivos de `assets/products/`: **46**
- Archivos locales no referenciados por el catálogo: **5**
- Referencias a una misma ruta local desde varios productos: **0**
- Pares de archivos byte a byte idénticos detectados antes de la corrección: **1**

Los cinco archivos locales no referenciados se conservan; no se borran por estar fuera del catálogo.

## Hallazgo confirmado: Macadamia tostada

Antes de la corrección, estos dos archivos tenían el mismo blob SHA de GitHub y, por tanto, eran copias binarias exactas:

- `assets/products/macadamia-tostada-sal-propia.webp`
- `assets/products/pictolin-eucalipto-con-azucar-propia.webp`

Ambos tenían SHA de blob `ed0ac9fc089452355063e6a2f13c092a4511b0fa` y tamaño de 53.796 bytes.

El catálogo asignaba una copia a **Macadamia tostada con sal** y la otra a **Macadamia tostada sin sal**. Además, la segunda llevaba un nombre de archivo de Pictolín. Esto duplicaba la misma fotografía entre dos variantes y dejaba una falsa referencia de Pictolín.

La identificación posterior confirmada por el propietario asigna la fotografía 16 (`aportacion-16.webp`) a **Macadamia tostada sin sal**. La corrección:
- conserva esa fotografía una sola vez, con el nombre `macadamia-tostada-sin-sal-propia.webp`;
- la asigna únicamente a Macadamia tostada sin sal;
- deja Macadamia tostada con sal sin fotografía hasta disponer de una imagen distinta confirmada;
- elimina la copia con nombre de Pictolín, sin tocar la fotografía verde correcta de `pictolinEucaliptoCA.webp`.

## Otros puntos que requieren confirmación de identidad

- **Bastón de almendra:** la imagen actual representa visualmente una barra o pieza compacta con almendra, mientras que la descripción de la ficha dice «almendra cortada en bastones». No se cambia automáticamente: hay que confirmar si el producto real es una barra o almendra en bastones.
- **Marcona:** la fotografía muestra almendras, pero la variedad Marcona no puede distinguirse de forma concluyente solo por la imagen. Se conserva la asignación del propietario, sin convertir la apariencia en una prueba de variedad.
- **Granillo de almendra:** existe un archivo local antiguo no referenciado; la ficha actual utiliza otra referencia. No se altera ese archivo ni se le asigna al catálogo.

## Salvaguardas

- No se modifican precios, nombres, identificadores, descripciones ni otras fichas.
- No se generan fotografías nuevas ni se sustituyen imágenes con candidatas de búsqueda.
- Los 30 productos sin imagen continúan sin imagen; no se rellenan con fotografías aproximadas.
- La corrección se prepara en una rama separada y no se publica directamente en `main`.
