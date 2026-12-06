// POST /api/ingest — tenant-scoped event ingestion.
//
// Authentication: per-tenant API key ("Authorization: Bearer lt_<prefix>_<secret>"), role integration or
// system_admin. The tenant comes from the key, never from the body. Accepted events are appended to the tenant's
// hash-chained ledger through lt.append_event (role lt_ingest, row-level security). Rate limited per key and IP.
//
// Demo mode only (LT_DEMO_MODE=on, mock connector): requests without a key but with the old x-lendtrace-role header
// are validated and hashed but NOT stored, so the in-app API demo keeps working without exposing a key.
import { createHash } from "node:crypto";
import { validateEvent, dedupeKey, SCHEMA_VERSION, KNOWN_SYSTEMS } from "../shared/eventSchema.js";
import { LIMITS, config } from "../server/config.js";
import { HttpError, bearer, clientIp, newRequestId, readRawBody, requireJsonContentType, send, strictJsonParse } from "../server/http.js";
import { verifyApiKey } from "../server/auth.js";
import { appendEvents, audit, auditNoTenant, lookupApiKey, rateLimit, touchApiKey } from "../server/store.js";
import { withTenant } from "../server/db.js";
import { encryptField } from "../server/keys.js";
import { log } from "../server/log.js";

const DEMO_ROLES = new Set(["integration", "system_admin"]);

function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}

function validateBatch(events) {
  const seen = new Set(); const ok = []; const rejected = [];
  events.forEach((raw, i) => {
    const r = validateEvent(raw && typeof raw === "object" ? raw : {}, { knownSystems: KNOWN_SYSTEMS });
    if (!r.ok) return rejected.push({ index: i, eventId: typeof raw?.eventId === "string" ? raw.eventId.slice(0, 80) : null, errors: r.errors });
    const key = dedupeKey(r.event);
    if (seen.has(key)) return rejected.push({ index: i, eventId: r.event.eventId ?? null, errors: [{ field: "eventId", message: "Duplicate within request" }] });
    seen.add(key); ok.push({ index: i, event: r.event, key });
  });
  return { ok, rejected };
}

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed", message: "Use POST with a JSON body { events: [...] }", requestId }, { allow: "POST" });
  const cfg = config();
  try {
    requireJsonContentType(req);
    const token = bearer(req);
    const demoRole = String(req.headers["x-lendtrace-role"] || "");

    if (!token) {
      if (!cfg.demoMode || !demoRole) return send(res, 401, { error: "authentication_required", message: "Send a tenant API key: Authorization: Bearer lt_…", requestId }, { "www-authenticate": "Bearer" });
      // ---- demo validate-only path (nothing persisted)
      if (cfg.hasDatabase && !(await rateLimit("demo-ingest:" + clientIp(req), 30, 60))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "60" });
      if (!DEMO_ROLES.has(demoRole)) return send(res, 403, { error: "forbidden", message: `Role '${demoRole.slice(0, 40)}' may not ingest events. Allowed: integration, system_admin.`, requestId });
      const body = strictJsonParse(await readRawBody(req, LIMITS.ingestBodyBytes));
      const events = Array.isArray(body) ? body : body.events;
      if (!Array.isArray(events) || !events.length) throw new HttpError(400, "no_events", "Body must be an array of events or { events: [...] }");
      if (events.length > LIMITS.ingestMaxEvents) throw new HttpError(413, "too_many_events");
      const { ok, rejected } = validateBatch(events);
      const accepted = ok.map(({ index, event }) => ({ index, eventId: event.eventId ?? null, type: event.type, contentHash: createHash("sha256").update(canonical({ tenant: cfg.demoTenant, ...event })).digest("hex") }));
      return send(res, rejected.length && !accepted.length ? 422 : 202, {
        schema: SCHEMA_VERSION, mode: "demo-validate-only", persisted: false, received: events.length, accepted: accepted.length, rejected: rejected.length,
        results: { accepted, rejected }, requestId,
        note: "Demo mode: validated and hashed, not stored. Stored ingestion requires a tenant API key.",
      });
    }

    // ---- authenticated path
    if (!(await rateLimit("ingest-ip:" + clientIp(req), 120, 60))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "60" });
    const auth = await verifyApiKey(token, lookupApiKey, { allowedRoles: ["integration", "system_admin"] });
    if (!auth.ok) {
      await auditNoTenant({ channel: "api", decision: "rejected", reason: auth.code, requestId, actor: "ip:" + clientIp(req) });
      return send(res, auth.status, { error: auth.code, requestId });
    }
    if (!(await rateLimit("ingest-key:" + auth.prefix, 60, 60))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "60" });
    touchApiKey(auth.keyId);

    const body = strictJsonParse(await readRawBody(req, LIMITS.ingestBodyBytes));
    if (!Array.isArray(body) && body.tenant != null && body.tenant !== auth.tenant) {
      await withTenant("ingest", auth.tenant, (c) => audit(c, { tenant: auth.tenant, channel: "api", decision: "rejected", reason: "body tenant does not match credential", requestId, actor: "key:" + auth.prefix }));
      return send(res, 403, { error: "tenant_mismatch", message: "The tenant is set by your API key; the body may not name another tenant.", requestId });
    }
    const events = Array.isArray(body) ? body : body.events;
    if (!Array.isArray(events) || !events.length) throw new HttpError(400, "no_events", "Body must be an array of events or { events: [...] }");
    if (events.length > LIMITS.ingestMaxEvents) throw new HttpError(413, "too_many_events");
    const { ok, rejected } = validateBatch(events);

    const results = await withTenant("ingest", auth.tenant, async (c) => {
      const toAppend = ok.map(({ event, key }) => {
        const eventId = "api:" + createHash("sha256").update(key).digest("hex").slice(0, 32);
        const { summary, ...rest } = event;
        // Free text is stored only as AES-256-GCM ciphertext.
        const payload = { ...rest, schema: SCHEMA_VERSION, summaryEnc: summary ? encryptField(summary, `${auth.tenant}|ledger|summary`) : undefined };
        return { eventId, eventType: event.type, occurredAt: new Date(event.at).toISOString(), source: "api", subjectRef: event.loanId ?? null, payload: JSON.parse(JSON.stringify(payload)) };
      });
      const appended = await appendEvents(c, toAppend);
      await audit(c, { tenant: auth.tenant, channel: "api", decision: appended.length ? "accepted" : "rejected", reason: `${appended.filter((a) => !a.duplicate).length} appended, ${appended.filter((a) => a.duplicate).length} duplicate, ${rejected.length} rejected`, requestId, actor: "key:" + auth.prefix });
      return appended;
    });
    return send(res, rejected.length && !results.length ? 422 : 202, {
      schema: SCHEMA_VERSION, tenant: auth.tenant, persisted: true, received: events.length,
      accepted: results.filter((r) => !r.duplicate).length, duplicates: results.filter((r) => r.duplicate).length, rejected: rejected.length,
      results: { accepted: results.map((r) => ({ eventId: r.eventId, seq: r.seq, hash: r.hash, duplicate: r.duplicate })), rejected }, requestId,
    });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message !== e.code ? e.message : undefined, requestId });
    log("error", "ingest failed", { requestId, error: e });
    return send(res, e?.status === 503 ? 503 : 500, { error: e?.status === 503 ? "service_unavailable" : "internal_error", requestId });
  }
}
