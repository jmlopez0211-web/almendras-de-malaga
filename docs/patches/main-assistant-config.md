# Parche aislado para `main/assistant-config.js`

Este parche no se aplica en `audit/preproduction-fixes`: esta rama debe conservar su API de staging (`almendras-staging-api.onrender.com`). Se aplica solo cuando se autorice una corrección independiente de `main`.

El archivo actual de `main` contiene secuencias `\\n` literales en el código JavaScript, por lo que la asignación de `window.ALMENDRAS_ASSISTANT_API` no se evalúa correctamente. `main-assistant-config.patch` contiene el diff exacto generado contra el blob actual de `origin/main`.

La forma correcta esperada del archivo de producción es:

```javascript
// Backend seguro del asistente AI.
window.ALMENDRAS_ASSISTANT_API = "https://almendras-de-malaga-assistant.onrender.com";
```

Aplicar exclusivamente sobre `main` después de confirmar el hostname real de producción en Render. No copiar la configuración staging de esta rama a `main`, no fusionar la rama de auditoría para resolver este defecto y no publicar sin una verificación independiente del backend.
