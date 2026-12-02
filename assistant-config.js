// La rama de integración apunta exclusivamente a la API aislada de Render staging.
window.ALMENDRAS_ASSISTANT_API = "https://almendras-staging-api.onrender.com";
const almendrasApiHost = new URL(window.ALMENDRAS_ASSISTANT_API).hostname.toLowerCase();
window.ALMENDRAS_APP_ENV = almendrasApiHost.includes("staging") ? "staging" : "production";
window.ALMENDRAS_CONTACT_ACTIONS_ENABLED = window.ALMENDRAS_APP_ENV !== "staging";
window.ALMENDRAS_WEB_CHECKOUT_ENABLED = window.ALMENDRAS_APP_ENV === "staging";
