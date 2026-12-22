// POST /api/encompass/mock-send — demo only (LT_DEMO_MODE=on and LT_ENCOMPASS_MODE=mock; 404 otherwise).
// Builds a synthetic Encompass notification, signs it with the mock subscription's key and runs it through exactly
// the same verification path as /api/encompass/webhook. Variants demonstrate each rejection.
// Needs a signed-in session whose role may run the simulator, at the institution the mock instance belongs to.
import { randomUUID } from "node:crypto";
import { config } from "../../server/config.js";
import { HttpError, clientIp, newRequestId, readRawBody, send, strictJsonParse } from "../../server/http.js";
import { computeSignature } from "../../server/encompass/signature.js";
import { handleNotification } from "../../server/encompass/webhook.js";
import { runDueJobs, webhookDeps } from "../../server/encompass/connector.js";
import { mockSigningKey } from "../../server/keys.js";
import { rateLimit } from "../../server/store.js";
import { requirePermission, requireSameOrigin, requireSession } from "../../server/session.js";
import { log } from "../../server/log.js";

export const DAILY = Object.freeze({ perAddress: 60, total: 500 });
const VARIANTS = new Set(["valid", "replay", "tampered", "wrong_key", "stale", "unknown_instance", "failing_loan", "missing_evidence"]);

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  const cfg = config();
  if (!cfg.demoMode) return send(res, 404, { error: "not_found", requestId });
  if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "POST" });
  try {
    requireSameOrigin(req);
    const session = await requireSession(req);
    requirePermission(session, "run_simulator");
    if (session.tenant !== cfg.demoTenant) return send(res, 409, { error: "no_mock_instance", message: "The mock Encompass instance belongs to Cascade Ridge FCU. Switch institution to use it.", requestId });
    if (!(await rateLimit("mock-send:" + clientIp(req), 20, 60))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "60" });
    // Each notification adds events to a ledger that is never purged, and this endpoint is open to anyone in demo mode.
    if (!(await rateLimit("mock-send-day:" + clientIp(req), DAILY.perAddress, 86_400)) || !(await rateLimit("mock-send-day", DAILY.total, 86_400))) {
      return send(res, 429, { error: "daily_limit_reached", message: "The demo sender has reached its limit for today. It starts again at 00:00 UTC.", requestId }, { "retry-after": String(86_400 - Math.floor(Date.now() / 1000) % 86_400) });
    }
    const raw = await readRawBody(req, 2048);
    const body = raw.length ? strictJsonParse(raw) : {};
    const variant = VARIANTS.has(body.variant) ? body.variant : "valid";

    let guid = randomUUID();
    if (variant === "failing_loan") guid = "f00dcafe" + guid.slice(8);
    if (variant === "missing_evidence") guid = "0badda7a" + guid.slice(8);
    const n = {
      eventId: randomUUID(),
      eventTime: new Date(Date.now() - (variant === "stale" ? 3 * 3600_000 : 2_000)).toISOString(),
      eventType: "change",
      meta: { userId: "lo.synthetic.01", instanceId: variant === "unknown_instance" ? "BE-UNKNOWN-9999" : "BE-MOCK-0001", resourceId: guid, resourceType: "Loan", resourceRef: `/encompass/v3/loans/${guid}` },
    };
    let rawBody = Buffer.from(JSON.stringify(n));
    const signature = computeSignature(rawBody, variant === "wrong_key" ? "not-the-subscription-signing-key" : mockSigningKey());
    if (variant === "tampered") rawBody = Buffer.from(rawBody.toString("utf8").replace('"change"', '"delete"'));
    const headers = { "content-type": "application/json", "elli-signature": signature, "elli-subscriptionid": "sub-mock-0001", "elli-environment": "mock" };

    const deps = webhookDeps({ channel: "mock", receiptSource: "mock" });
    let out = await handleNotification({ rawBody, headers, requestId }, deps);
    let firstDelivery = null; let acceptedTenant = out.status === 202 ? out.tenant : null;
    if (variant === "replay") {
      // Deliver the identical signed bytes a second time, as an attacker or a retry would.
      firstDelivery = { status: out.status, body: out.body };
      out = await handleNotification({ rawBody, headers, requestId }, deps);
    }
    let processing = null;
    if (acceptedTenant) processing = await runDueJobs({ tenant: acceptedTenant, maxJobs: 2, budgetMs: 15_000 });
    return send(res, 200, {
      variant, sent: { eventId: n.eventId, instanceId: n.meta.instanceId, eventTime: n.eventTime, signed: variant === "tampered" ? "HMAC of the original body (body altered after signing)" : variant === "wrong_key" ? "HMAC with a wrong key" : "valid HMAC" },
      firstDelivery, webhookResponse: { status: out.status, body: out.body }, processing, requestId,
      note: "Synthetic notification for the mock Encompass instance. The loan GUID is random and is never stored in clear text.",
    });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message !== e.code ? e.message : undefined, requestId });
    log("error", "mock-send failed", { requestId, error: e });
    return send(res, 500, { error: "internal_error", requestId });
  }
}
