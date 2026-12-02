import { pathToFileURL } from "node:url";

function validateWorkerConfig(env = process.env) {
  if (env.APP_ENV !== "staging") throw new Error("Cron bloqueado: APP_ENV debe ser staging");
  const token = env.PHASE_B_WORKER_TOKEN;
  if (typeof token !== "string" || token.length < 40) throw new Error("PHASE_B_WORKER_TOKEN debe contener al menos 40 caracteres");
  let target;
  try { target = new URL(env.STAGING_API_INTERNAL_URL); }
  catch { throw new Error("STAGING_API_INTERNAL_URL debe ser una URL interna de staging"); }
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password ||
      (target.pathname !== "/" && target.pathname !== "") || target.search || target.hash) {
    throw new Error("STAGING_API_INTERNAL_URL debe contener solo el origen interno");
  }
  if (!/(staging|\.internal$)/i.test(target.hostname)) {
    throw new Error("Destino rechazado: el host no identifica staging ni la red interna");
  }
  return { origin: target.origin.replace(/\/$/, ""), token };
}

export async function triggerPhaseBWorker({
  env = process.env,
  fetchImpl = fetch,
  timeoutMs = 25000
} = {}) {
  const config = validateWorkerConfig(env);
  const response = await fetchImpl(config.origin + "/internal/workers/phase-b", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + config.token,
      "Content-Type": "application/json"
    },
    body: "{}",
    signal: AbortSignal.timeout(timeoutMs)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error("Worker API respondió HTTP " + response.status);
  if (!body || typeof body !== "object" || !body.webhooks || !body.outbox) {
    throw new Error("Respuesta del worker incompleta");
  }
  return body;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  triggerPhaseBWorker().then(result => {
    const safe = {
      webhooksClaimed: result.webhooks.claimed,
      webhooksProcessed: result.webhooks.processed?.length ?? 0,
      outboxClaimed: result.outbox.claimed,
      outboxResults: result.outbox.results?.length ?? 0
    };
    console.log(JSON.stringify(safe));
  }).catch(error => {
    console.error("Cron worker staging fallido:", error.message);
    process.exitCode = 1;
  });
}
