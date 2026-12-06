# Motor fotográfico V15.3 — auditoría visual explicable

## Objetivo
V15.3 añade una evaluación técnica orientativa de calidad visual a cada candidata descargada, sin convertir una puntuación automática en aprobación editorial o comercial.

## Cambios
- Registra una puntuación heurística de 0 a 100 basada en resolución, proporción, detalle de bordes y neutralidad/brillo del borde de la imagen.
- Conserva métricas observables y motivos de advertencia para facilitar la revisión.
- Añade siempre `review_required: true` y `approval_effect: NONE_HEURISTIC_ONLY`.
- Mantiene las puertas previas de identidad, variante exacta, composición y derechos comerciales de V15.2.
- Mantiene la conversión WebP, SHA-256, procedencia, licencia, autor y página fuente.
- No modifica el catálogo, no sustituye imágenes existentes, no aprueba candidatas y no publica.

## Interpretación
La puntuación queda registrada junto a cada candidata para ayudar a comparar su calidad técnica; en esta versión todavía no reordena automáticamente la cola y no decide qué producto representa la imagen. Un fondo blanco o una nitidez alta no prueban identidad, variante, ausencia de sal, tipo de aceite ni composición de una mezcla. Esos datos requieren evidencia específica y revisión humana.

## Verificación prevista
```bash
python3 -m py_compile scripts/catalog_candidate_batch.py
python3 -m unittest discover -s tests -v
```

La integración solo podrá considerarse terminada después de ejecutar estas comprobaciones en el entorno del repositorio y revisar el lote de candidatas. La aprobación y publicación siguen fuera del alcance automático.
