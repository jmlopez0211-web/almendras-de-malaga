# AGENTS.md — Almendras de Málaga

## Proyecto y arquitectura
- Sitio estático publicado con GitHub Pages. No añadir servidores, backend, bases de datos, paneles de administración, funciones serverless ni pasarelas de pago.
- Mantener el flujo de compra existente: catálogo en el navegador, carrito local y envío del resumen por WhatsApp.
- Estructura prevista:
  - `index.html`: estructura y contenido semántico.
  - `styles.css`: estilos y diseño adaptable.
  - `data/catalog.js`: datos del catálogo; expone `window.PRODUCTS`.
  - `js/app.js`: renderizado, filtros, búsqueda, formatos, carrito y WhatsApp.
  - El asistente local de catálogo está integrado actualmente en `js/app.js`, al final del archivo; no existe todavía un `js/chatbot.js` independiente.
  - `img/frutos-secos/`: fotografías locales verificadas de la Fase 1.
  - `assets/products/`: imágenes existentes; no moverlas hasta comprobar cada ruta y actualizar sus referencias.
- Usar rutas relativas compatibles con el subdirectorio de GitHub Pages. Los scripts clásicos se cargan en orden: catálogo antes que aplicación.

## Integridad del catálogo
- No eliminar, renombrar ni ocultar productos para resolver un problema visual.
- Conservar nombres, descripciones, categorías, precios y formatos salvo que exista una corrección respaldada por la tarifa original y se solicite aplicarla.
- El catálogo operativo de `data/catalog.js` en `main` contiene 151 fichas (comprobación del 20-11-2026). `catalogo-revisado.md` conserva 152 filas históricas; la ficha adicional «Almendra frita con piel» no está en el catálogo operativo y no debe añadirse sin confirmar existencia y precio con la tarifa vigente. Toda modificación debe informar de cualquier variación del recuento.
- La falta de fotografía nunca debe impedir que una ficha aparezca en la cuadrícula.

## Fotografías: regla estricta
- Una imagen solo se asigna cuando representa el producto y su preparación concretos.
- Prohibido reutilizar una fotografía en dos productos distintos o usar una imagen aproximada para rellenar un hueco.
- No inferir por una fotografía el aceite utilizado, la presencia de sal, el origen ni otros atributos que la imagen no pueda demostrar.
- Priorizar archivos locales dentro de `img/frutos-secos/`; optimizar imágenes para web y usar nombres descriptivos.
- Para imágenes de terceros, comprobar licencia comercial, autor y fuente originales. Guardar la atribución y mostrarla cuando la licencia lo exija. No enlazar directamente imágenes externas cuando sea posible alojar una copia autorizada local.
- Si no hay una imagen fiel y con licencia válida, conservar un marcador limpio y registrar el producto como pendiente.
- No sustituir las imágenes existentes ni cambiar su estado de verificación sin inspeccionar el archivo y su fuente.

## Diseño y compra móvil
- Conservar la identidad visual existente: crema, verde oscuro/oliva, acentos cálidos y tipografía editorial.
- Mantener tarjetas legibles en móvil, títulos breves, fotografías con proporción coherente y precio por kilo visible.
- Mantener los formatos disponibles de 100 g, 250 g, 500 g y 1 kg cuando correspondan al producto y el cálculo proporcional existente.
- No cambiar la cuadrícula, el modal de producto, los filtros ni los botones de compra al trabajar solo con imágenes o datos.
- Mantener accesibles búsqueda, carrito, contacto, ubicación y WhatsApp.
- En el orden de presentación del catálogo, priorizar las fichas con fotografía realmente verificada y única, manteniendo todas las fichas y el orden original entre productos con el mismo estado fotográfico.

## WhatsApp
- El único teléfono comercial autorizado es `34678219755` (+34 678 21 97 55). Usarlo para llamadas (`tel:+34678219755`) y WhatsApp (`https://wa.me/34678219755?text=`), codificando mensajes con `encodeURIComponent()`. No publicar ni conservar teléfonos alternativos en la web.
- No borrar ni modificar contactos alternativos que ya estén presentes sin autorización.
- El mensaje debe incluir los artículos, cantidades, peso/formato, precios orientativos y datos del comprador que solicita el formulario.
- No presentar el pedido como confirmado hasta que el comercio lo confirme.

## Cambios y verificación obligatoria
- Leer los archivos implicados y sus dependencias antes de editar.
- Hacer cambios pequeños, localizados y reversibles. Para fotografías, trabajar en micro-lotes de 6 a 8 productos como máximo.
- Antes de cada commit:
  1. Ejecutar `node --check js/app.js`.
  2. Ejecutar `python3 scripts/validate_site.py`.
  3. Ejecutar `python3 -m unittest discover -s tests -v`.
  4. Comprobar que `window.PRODUCTS` se carga antes de `js/app.js`.
  3. Contar las fichas y comparar con el recuento anterior.
  4. Detectar URLs/archivos de imagen repetidos en productos distintos.
  5. Comprobar que las referencias de imagen existen y que las fichas sin foto siguen visibles.
  6. Revisar que se conservan los selectores y elementos DOM usados por el renderizador.
  7. Revisar el diff y confirmar que no hay cambios ajenos a la tarea.
- No dar por válida una modificación solo porque el commit se haya creado. Distinguir entre validación estática, prueba en navegador y publicación efectiva de GitHub Pages.
- Si una modificación rompe `renderProducts()`, la cuadrícula, los filtros o el carrito, revertir o corregir antes de continuar. Documentar brevemente la causa y la solución.
- No pasar a otra categoría hasta que la Fase 1 (Frutos secos) esté revisada y validada.


## Excepción de arquitectura — Entrega 1.2 (solo rama feature/entrega-1.2-postgresql)
- Esta excepción habilita exclusivamente el trabajo aislado de la Entrega 1.2 en la rama `feature/entrega-1.2-postgresql`; no modifica la arquitectura publicada ni autoriza despliegues.
- Se permite preparar módulos de acceso a PostgreSQL (`db/pool.js`, repositorios y contratos), importadores y pruebas automatizadas conectadas únicamente a PostgreSQL efímero/de pruebas.
- La integración de `server.js` autorizada en la subfase 1.2c queda limitada exclusivamente a `POST /api/chat` y a la carga aislada del catálogo web. Esa autorización no habilita otras rutas HTTP ni cambia el modo JSON predeterminado.
- La subfase 1.2d comprende la auditoría de solo lectura del modelo de pedidos, la verificación de esquema/permisos y la documentación del contrato. No autoriza todavía crear `db/orderRepository.js`, rutas HTTP de pedidos, conectar el carrito ni activar escrituras de pedidos desde la aplicación.
- `data/catalog.js`, `data/commercial.json`, imágenes, precios, identificadores y referencias siguen siendo fuentes maestras de solo lectura durante esta entrega. El importador copia; no corrige ni completa datos.
- El carrito, las rutas HTTP de pedidos, los webhooks y las integraciones con servicios externos quedan fuera de esta excepción. No conectar Render, iZap, WhatsApp ni producción.
- Prohibido leer, escribir, crear, modificar o mostrar archivos `.env`; la conexión de pruebas se proporciona por variables de entorno efímeras del runner.
- El importador exige una confirmación explícita de base de datos de pruebas y rechaza cualquier base cuyo nombre no coincida con el nombre esperado.
- No se permite añadir variantes ficticias. Los formatos calculados por kilogramo permanecen como cálculos de aplicación, no como filas de `product_variants`.
- Esta excepción solo puede retirarse o ampliarse mediante autorización expresa y no debe propagarse a `main` ni a `test/entrega-1.1-postgresql`.
