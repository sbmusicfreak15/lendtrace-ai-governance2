// Core webhook handling, independent of HTTP and the database (dependencies are injected so every
// security decision is unit-testable). Order matters: cheap, unauthenticated checks first, then the signature,
// then parsing, then tenant mapping — nothing from an unsigned body is trusted or stored.
import { strictJsonParse, HttpError } from "../http.js";
import { headerValue, verifySignature } from "./signature.js";
import { validateNotification } from "./notification.js";

export async function handleNotification(input, deps) {
  const { rawBody, headers, requestId, clientIp, now = Date.now() } = input;
  const cfg = deps.config;
  let authenticated = false;
  const reject = async (status, code, reason, extra = {}) => {
    // Anyone can send unsigned requests, so the audit rows they cause are capped per address. The response is unchanged.
    if (!authenticated && clientIp && !(await deps.rateLimit("wh-reject:" + clientIp, 30, 60).catch(() => false))) return { status, body: { error: code, requestId }, headers: extra.headers };
    await deps.audit({ tenant: extra.tenant ?? null, channel: deps.channel ?? "webhook", decision: "rejected", reason: `${code}: ${reason}`, requestId, actor: extra.actor, subjectRef: extra.subjectRef, detail: { code } });
    return { status, body: { error: code, requestId }, headers: extra.headers };
  };

  // 1. Deployment-level kill switch (503 so ICE retries later; reconciliation also backfills).
  if (!cfg.enabledByEnv) return { status: 503, body: { error: "connector_disabled", requestId }, headers: { "retry-after": "300" } };

  // 2. Signature over the raw bytes, with the subscription's key(s).
  const sig = headerValue(headers, "elli-signature", "x-elli-signature");
  const subscriptionId = headerValue(headers, "elli-subscriptionid");
  if (!sig) return reject(401, "missing_signature", "no Elli-Signature header");
  const keys = deps.signingKeysFor(subscriptionId);
  if (!keys.length) return reject(401, "unknown_subscription", "no signing key for this subscription", { actor: subscriptionId ? "subscription:" + String(subscriptionId).slice(0, 40) : undefined });
  if (!verifySignature(rawBody, sig, keys)) return reject(401, "bad_signature", "signature does not match", { actor: "subscription:" + subscriptionId.slice(0, 40) });
  authenticated = true;

  // 3. Parse and validate (signed, but still untrusted input).
  let parsed;
  try { parsed = strictJsonParse(rawBody, { maxDepth: 4 }); }
  catch (e) { return reject(400, e instanceof HttpError ? e.code : "invalid_json", "body is not valid JSON"); }
  const v = validateNotification(parsed, { now, maxAgeSeconds: cfg.maxEventAgeSeconds, maxFutureSkewSeconds: cfg.maxFutureSkewSeconds });
  if (!v.ok) return reject(v.code === "invalid_notification" ? 400 : 409, v.code, v.errors.join("; ").slice(0, 200));
  const n = v.value;

  // 4. Instance -> tenant mapping, server-side. Unknown instances are rejected and logged.
  const inst = await deps.lookupInstance(n.instanceId);
  if (!inst) return reject(403, "unknown_instance", "instance is not mapped to a tenant", { actor: "instance:" + n.instanceId });
  if (inst.is_mock !== (cfg.mode === "mock")) return reject(403, "instance_mode_mismatch", "instance mode does not match connector mode", { actor: "instance:" + n.instanceId });
  // Live API credentials belong to one instance; accepting another would fetch its loans with the wrong lender's access.
  if (cfg.mode === "live" && n.instanceId !== cfg.instanceId) return reject(403, "instance_not_configured", "instance is not the one this deployment holds credentials for", { tenant: inst.tenant_id, actor: "instance:" + n.instanceId });
  // An instance registered without a subscription id is refused: otherwise any subscription's key could sign for it.
  if (inst.subscription_id !== subscriptionId) return reject(403, "subscription_mismatch", "subscription is not registered for this instance", { tenant: inst.tenant_id, actor: "instance:" + n.instanceId });
  const env = headerValue(headers, "elli-environment");
  if (inst.environment && env && env !== inst.environment) return reject(403, "environment_mismatch", "Elli-Environment does not match the instance", { tenant: inst.tenant_id });
  const tenant = inst.tenant_id;

  // 5. Database kill switch (no redeploy needed) and per-instance rate limit.
  if (!(await deps.connectorEnabled(tenant))) return { status: 503, body: { error: "connector_paused", requestId }, headers: { "retry-after": "300" } };
  if (!(await deps.rateLimit("wh:" + n.instanceId, 600, 60))) {
    await deps.audit({ tenant, channel: deps.channel ?? "webhook", decision: "rejected", reason: "rate_limited", requestId, actor: "instance:" + n.instanceId, detail: {} });
    return { status: 503, body: { error: "rate_limited", requestId }, headers: { "retry-after": "60" } };
  }

  // 6. Record receipt + enqueue fetch-back atomically. A repeated eventId is acknowledged but not reprocessed.
  const subjectRef = deps.pseudonymize(tenant, "loan", n.loanGuid);
  const loanRefEnc = deps.encrypt(n.loanGuid, `${tenant}|connector_jobs|loan_ref`);
  const r = await deps.recordAndEnqueue({ tenant, eventId: n.eventId, instanceId: n.instanceId, subscriptionId, eventType: n.eventType, eventTime: n.eventTime, subjectRef, loanRefEnc, source: deps.receiptSource ?? "webhook" });
  if (r.duplicate) {
    await deps.audit({ tenant, channel: deps.channel ?? "webhook", decision: "duplicate", reason: "eventId already received; not reprocessed", requestId, actor: "instance:" + n.instanceId, subjectRef, detail: { eventId: n.eventId } });
    return { status: 200, body: { status: "duplicate", eventId: n.eventId, requestId } };
  }
  await deps.audit({ tenant, channel: deps.channel ?? "webhook", decision: "accepted", reason: "notification verified and queued", requestId, actor: "instance:" + n.instanceId, subjectRef, detail: { eventId: n.eventId, jobId: r.jobId } });
  return { status: 202, body: { status: "accepted", eventId: n.eventId, requestId }, tenant, jobId: r.jobId };
}
