// POST /api/ingest — tenant-scoped event ingestion.
//
// Authentication: per-tenant API key ("Authorization: Bearer lt_<prefix>_<secret>"), role integration or
// system_admin. The tenant comes from the key, never from the body. Accepted events are appended to the tenant's
// hash-chained ledger through lt.append_event (role lt_ingest, row-level security). Rate limited per key and IP.
//
// Demo mode only (LT_DEMO_MODE=on, mock connector): a signed-in browser session whose role may import data can send a
// sample without a key. It is validated and hashed but NOT stored, so the in-app API demo exposes no key.
import { SCHEMA_VERSION } from "../shared/eventSchema.js";
import { LIMITS, config } from "../server/config.js";
import { HttpError, bearer, clientIp, newRequestId, readRawBody, requireJsonContentType, send, strictJsonParse } from "../server/http.js";
import { identifyCaller } from "../server/auth.js";
import { audit, auditNoTenant, lookupApiKey, rateLimit, touchApiKey } from "../server/store.js";
import { withTenant } from "../server/db.js";
import { appendSummary, appendValidatedChecked, canonicalHash, validateBatch } from "../server/ingest.js";
import { permissionProblem, requireSameOrigin, optionalSession } from "../server/session.js";
import { log } from "../server/log.js";
import { noteLedgerWrite } from "../server/evidence/anchor.js";


export default async function handler(req, res) {
  const requestId = newRequestId(req);
  if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed", message: "Use POST with a JSON body { events: [...] }", requestId }, { allow: "POST" });
  const cfg = config();
  try {
    requireJsonContentType(req);
    const token = bearer(req);

    if (!token) {
      const session = cfg.demoMode && cfg.hasDatabase ? await optionalSession(req) : null;
      if (!session) return send(res, 401, { error: "authentication_required", message: "Send a tenant API key: Authorization: Bearer lt_…", requestId }, { "www-authenticate": "Bearer" });
      // ---- demo validate-only path (nothing persisted)
      requireSameOrigin(req);
      if (!(await rateLimit("demo-ingest:" + clientIp(req), 30, 60))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "60" });
      const problem = permissionProblem(session, "import_data");
      if (problem) return send(res, 403, { error: problem.code, message: problem.reason, requestId });
      const body = strictJsonParse(await readRawBody(req, LIMITS.ingestBodyBytes));
      const events = Array.isArray(body) ? body : body.events;
      if (!Array.isArray(events) || !events.length) throw new HttpError(400, "no_events", "Body must be an array of events or { events: [...] }");
      if (events.length > LIMITS.ingestMaxEvents) throw new HttpError(413, "too_many_events");
      const { ok, rejected } = validateBatch(events);
      const accepted = ok.map(({ index, event }) => ({ index, eventId: event.eventId ?? null, type: event.type, contentHash: canonicalHash({ tenant: session.tenant, ...event }) }));
      return send(res, rejected.length && !accepted.length ? 422 : 202, {
        schema: SCHEMA_VERSION, mode: "demo-validate-only", persisted: false, received: events.length, accepted: accepted.length, rejected: rejected.length,
        results: { accepted, rejected }, requestId,
        note: "Demo mode: validated and hashed, not stored. Stored ingestion requires a tenant API key.",
      });
    }

    // ---- authenticated path
    if (!(await rateLimit("ingest-ip:" + clientIp(req), 120, 60))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "60" });
    const auth = await identifyCaller(token, lookupApiKey, { allowedRoles: ["integration", "system_admin"] });
    if (!auth.ok) {
      // Capped per address, as in /v1: rows without an institution are outside every retention purge.
      if (await rateLimit("v1-refused:" + clientIp(req), 20, 60)) await auditNoTenant({ channel: "api", decision: "rejected", reason: auth.code, requestId, actor: "ip:" + clientIp(req) });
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
      const appended = await appendValidatedChecked(c, auth.tenant, ok, auth.keyId);
      await audit(c, { tenant: auth.tenant, channel: "api", decision: appended.length ? "accepted" : "rejected", reason: appendSummary(appended, rejected), requestId, actor: "key:" + auth.prefix });
      return appended;
    });
    if (results.some((r) => !r.duplicate)) noteLedgerWrite(auth.tenant); // after the response: sign, archive and timestamp
    // A repeated id with other content is a conflict, not a duplicate: the first version is kept and the new one is not
    // stored. The sender is told so if it may know (the same rule as /v1); the audit trail always says it.
    const conflict = (r) => r.disclose && !r.matchesStored;
    const conflicts = results.filter(conflict).length;
    return send(res, !results.length ? 422 : conflicts === results.length ? 409 : 202, {
      schema: SCHEMA_VERSION, tenant: auth.tenant, persisted: true, received: events.length,
      accepted: results.filter((r) => !r.duplicate).length, duplicates: results.filter((r) => r.duplicate && !conflict(r)).length, conflicts, rejected: rejected.length,
      results: {
        accepted: results.filter((r) => !conflict(r)).map((r) => ({ eventId: r.eventId, seq: r.seq, ...(r.disclose ? { hash: r.hash } : {}), duplicate: r.duplicate, ...(r.disclose ? {} : { compared: false }) })),
        conflicts: results.flatMap((r, i) => (conflict(r) ? [{ index: ok[i].index, sourceEventId: ok[i].event.eventId ?? null, eventId: r.eventId, seq: r.seq, message: "This event id is already stored with different content. Send a correction as a new event with a new eventId." }] : [])),
        rejected,
      }, requestId,
    });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message !== e.code ? e.message : undefined, requestId });
    log("error", "ingest failed", { requestId, error: e });
    return send(res, e?.status === 503 ? 503 : 500, { error: e?.status === 503 ? "service_unavailable" : "internal_error", requestId });
  }
}
