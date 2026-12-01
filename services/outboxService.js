import { randomUUID } from "node:crypto";

function graphConfig({ accessToken, phoneNumberId, apiVersion }) {
  if (!accessToken || !phoneNumberId || !apiVersion) {
    throw new Error("La configuración de WhatsApp Cloud API está incompleta");
  }
  return { accessToken, phoneNumberId, apiVersion };
}

export async function dispatchNotificationOutbox({
  pool,
  accessToken,
  phoneNumberId,
  apiVersion,
  fetchImpl = fetch,
  workerId = "phase-b-" + randomUUID(),
  limit = 20
}) {
  const config = graphConfig({ accessToken, phoneNumberId, apiVersion });
  const client = await pool.connect();
  let rows;
  try {
    const result = await client.query(
      "SELECT * FROM public.claim_notification_outbox($1,$2)",
      [workerId, limit]
    );
    rows = result.rows;
  } finally {
    client.release();
  }

  const results = [];
  for (const row of rows) {
    try {
      const response = await fetchImpl(
        "https://graph.facebook.com/" + config.apiVersion + "/" + config.phoneNumberId + "/messages",
        {
          method: "POST",
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: "Bearer " + config.accessToken,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: row.recipient_e164,
            type: "text",
            text: { preview_url: false, body: String(row.message_body || "").slice(0, 4096) }
          })
        }
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const retryable = response.status === 429;
        const ambiguous = response.status === 408 || response.status >= 500;
        const db = await pool.connect();
        try {
          await db.query(
            "SELECT public.fail_notification_outbox($1::uuid,$2,$3,$4,$5)",
            [row.outbox_id, workerId, data.error?.message || "Graph API HTTP " + response.status, retryable, ambiguous]
          );
        } finally {
          db.release();
        }
        results.push({ outboxId: row.outbox_id, status: ambiguous ? "reconciliation_required" : retryable ? "retry" : "dead" });
        continue;
      }
      const providerMessageId = data.messages?.[0]?.id;
      if (typeof providerMessageId !== "string" || !providerMessageId) {
        const db = await pool.connect();
        try {
          await db.query(
            "SELECT public.fail_notification_outbox($1::uuid,$2,$3,FALSE,TRUE)",
            [row.outbox_id, workerId, "Graph API aceptó HTTP sin devolver messages[0].id; requiere conciliación"]
          );
        } finally {
          db.release();
        }
        results.push({ outboxId: row.outbox_id, status: "reconciliation_required" });
        continue;
      }
      const db = await pool.connect();
      try {
        await db.query(
          "SELECT public.complete_notification_outbox($1::uuid,$2,$3)",
          [row.outbox_id, workerId, providerMessageId]
        );
      } finally {
        db.release();
      }
      results.push({ outboxId: row.outbox_id, status: "sent", providerMessageId });
    } catch (error) {
      // A transport timeout may occur after Graph accepted the request. Do not
      // blindly retry: that could send a duplicate. Persist for reconciliation.
      const db = await pool.connect();
      try {
        await db.query(
          "SELECT public.fail_notification_outbox($1::uuid,$2,$3,FALSE,TRUE)",
          [row.outbox_id, workerId, error.message || "Resultado de envío ambiguo"]
        );
      } finally {
        db.release();
      }
      results.push({ outboxId: row.outbox_id, status: "reconciliation_required" });
    }
  }
  return { claimed: rows.length, results };
}
