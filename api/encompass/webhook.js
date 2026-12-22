// POST /api/encompass/webhook — receives Encompass webhook notifications.
// Verifies Elli-Signature over the raw body, validates and maps the instance to a tenant, records the receipt
// (idempotent on eventId), queues a fetch-back job and acknowledges within milliseconds. The loan itself is fetched
// afterwards from the Encompass API by the worker; the notification is treated as a notice only.
import { LIMITS } from "../../server/config.js";
import { HttpError, clientIp, newRequestId, readRawBody, requireJsonContentType, send, waitUntil } from "../../server/http.js";
import { handleNotification } from "../../server/encompass/webhook.js";
import { runDueJobs, webhookDeps } from "../../server/encompass/connector.js";
import { log } from "../../server/log.js";

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "POST" });
  try {
    requireJsonContentType(req);
    const rawBody = await readRawBody(req, LIMITS.webhookBodyBytes);
    const out = await handleNotification({ rawBody, headers: req.headers, requestId, clientIp: clientIp(req) }, webhookDeps());
    send(res, out.status, out.body, out.headers ?? {});
    if (out.status === 202 && out.tenant) {
      // Process after acknowledging. Without waitUntil the queue is drained by the worker endpoint/cron instead.
      waitUntil(runDueJobs({ tenant: out.tenant, maxJobs: 3, budgetMs: 20_000 }).catch((e) => log("warn", "post-ack processing failed", { requestId, error: e })));
    }
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, requestId });
    log("error", "webhook failed", { requestId, error: e });
    // 5xx makes Encompass retry; reconciliation covers anything still missed.
    return send(res, 503, { error: "temporarily_unavailable", requestId }, { "retry-after": "60" });
  }
}
