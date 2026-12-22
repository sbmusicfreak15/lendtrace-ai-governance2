// The versioned public API (/v1). One function (api/v1.js) serves every route through rewrites in vercel.json.
//
// The contract is shared/openapi.js, served at /v1/openapi.json. tests/public-api.test.mjs checks that ROUTES and the
// document list the same operations and that every response received matches its schema, so change them together.
//
// Order of checks: per-IP limit, API key, role scope, per-key limit, then the request itself. The tenant always comes from
// the key. Cookies are never read, so there is nothing for a cross-site request to ride on, and no CORS headers are sent.
import { createHmac } from "node:crypto";
import { config, LIMITS } from "./config.js";
import { identifyCaller } from "./auth.js";
import { deriveKey, safeEqualString, sha256Hex } from "./keys.js";
import { HttpError, bearer, clientIp, monitorTraffic, newRequestId, readRawBody, rejectDuplicateKeys, requireJsonContentType, strictJsonParse } from "./http.js";
import { canonicalHash, isRfc3339, validateBatch } from "./ingest.js";
import { handleKeyAdmin } from "./apiKeysAdmin.js";
import { EVIDENCE_MAX_EVENTS, store as pgStore } from "./publicApiStore.js";
import { log } from "./log.js";
import { APP_EVENT_TYPES, EVENT_TYPES, FIELDS, KNOWN_SYSTEMS, SCHEMA_VERSION } from "../shared/eventSchema.js";
import { openapi, SCOPES_BY_ROLE } from "../shared/openapi.js";

export { SCOPES_BY_ROLE };
export const API_LIMITS = Object.freeze({ perIpPerMinute: 600, perKeyPerMinute: 120, heavyPerMinute: 10, refusalsLoggedPerMinute: 20, windowSeconds: 60, keyBodyBytes: 4096, pageDefault: 50, pageMax: 100 });
const ALL_ROLES = Object.keys(SCOPES_BY_ROLE);
const rolesFor = (scope) => ALL_ROLES.filter((r) => !scope || SCOPES_BY_ROLE[r].includes(scope));

const bad = (code, message, details) => Object.assign(new HttpError(400, code, message), { details });
const param = (field, message) => bad("invalid_parameter", "A query or path parameter is not valid", [{ field, message }]);

// ---------------------------------------------------------------- handlers: (ctx) => { status, body } | { status, raw }
const SOURCES = ["encompass", "api", "app", "selftest"];
const plainText = (s, max = 200) => s.length >= 1 && s.length <= max && s.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(s);

// Cursors are signed and bound to the tenant, the sort order and the filters, so a cursor cannot be reused elsewhere.
const cursorMac = (tenant, order, filters, seq) => createHmac("sha256", deriveKey("v1-cursor")).update(JSON.stringify([tenant, order, filters, seq])).digest("base64url").slice(0, 22);
const makeCursor = (tenant, order, filters, seq) => `${seq}.${cursorMac(tenant, order, filters, seq)}`;
function readCursor(cursor, tenant, order, filters) {
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{22})$/.exec(cursor);
  if (!m || !safeEqualString(m[2], cursorMac(tenant, order, filters, Number(m[1])))) throw bad("invalid_cursor", "The cursor is not valid for this key, order and set of filters. Start again without a cursor.");
  return Number(m[1]);
}

async function listEvents({ query, tenant, store }) {
  const { type, source, subjectRef, occurredFrom, occurredTo, order = "desc", limit = String(API_LIMITS.pageDefault), cursor } = query;
  if (type != null && !EVENT_TYPES.includes(type) && !APP_EVENT_TYPES.includes(type)) throw param("type", "Must be one of the event types in the API reference");
  if (source != null && !SOURCES.includes(source)) throw param("source", `Must be one of ${SOURCES.join(", ")}`);
  if (subjectRef != null && !plainText(subjectRef)) throw param("subjectRef", "Must be 1 to 200 characters without control characters");
  for (const [k, v] of Object.entries({ occurredFrom, occurredTo })) if (v != null && !isRfc3339(v)) throw param(k, "Must be an RFC 3339 date-time with a time zone (encode + as %2B)");
  if (!["asc", "desc"].includes(order)) throw param("order", "Must be asc or desc");
  if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > API_LIMITS.pageMax) throw param("limit", `Must be a whole number from 1 to ${API_LIMITS.pageMax}`);
  const filters = [type, source, subjectRef, occurredFrom, occurredTo].map((v) => v ?? null);
  const after = cursor == null ? null : readCursor(cursor, tenant, order, filters);
  const at = (v) => v && new Date(v).toISOString();
  const { events, hasMore } = await store.listEvents(tenant, { type, source, subjectRef, occurredFrom: at(occurredFrom), occurredTo: at(occurredTo), order, after, limit: Number(limit) });
  const last = events.at(-1)?.sequence ?? null;
  // Oldest first, a cursor is always returned once there is a position, so a caller can poll for new events with it.
  const position = last ?? after;
  const nextCursor = position != null && (hasMore || order === "asc") ? makeCursor(tenant, order, filters, position) : null;
  return { status: 200, body: { events, page: { order, limit: Number(limit), hasMore, nextCursor } } };
}

async function getEvent({ params, tenant, store }) {
  const e = plainText(params.eventId) ? await store.getEvent(tenant, params.eventId) : null;
  if (!e) throw new HttpError(404, "not_found", "No event with this id in your institution's ledger");
  return { status: 200, body: { event: e } };
}

async function ingestEvents({ req, json, tenant, key, store, requestId, actor }) {
  const idemKey = req.headers["idempotency-key"];
  if (idemKey != null && !/^[\x21-\x7e]{1,255}$/.test(idemKey)) throw bad("invalid_idempotency_key", "Idempotency-Key must be 1 to 255 printable ASCII characters without spaces");
  const body = await json(LIMITS.ingestBodyBytes);
  const extra = Array.isArray(body) ? [""] : Object.keys(body).filter((k) => k !== "events");
  if (extra.length || !Array.isArray(body.events) || !body.events.length) {
    throw bad("invalid_request", "The body must be { \"events\": [...] } with at least one event and no other fields", extra[0] ? extra.slice(0, 20).map((k) => ({ field: k.slice(0, 80), message: k === "tenant" ? "The institution is set by your API key" : "Unknown field" })) : undefined);
  }
  if (body.events.length > LIMITS.ingestMaxEvents) throw new HttpError(413, "too_many_events", `Send at most ${LIMITS.ingestMaxEvents} events per request`);
  const { ok, rejected } = validateBatch(body.events, { strict: true });
  const idempotency = idemKey == null ? null : { family: key.family_id, keyHash: sha256Hex(idemKey), requestHash: canonicalHash(["POST /v1/events", body]) };
  const respond = (appended) => {
    if (!appended.length) return { status: 422, body: null };
    return { status: 202, body: {
      requestId, schema: SCHEMA_VERSION, received: body.events.length,
      appended: appended.filter((a) => !a.duplicate).length, duplicates: appended.filter((a) => a.duplicate).length, rejected: rejected.length,
      results: {
        accepted: appended.map((a, i) => ({ index: ok[i].index, sourceEventId: ok[i].event.eventId ?? null, id: a.eventId, sequence: a.seq, duplicate: a.duplicate,
          // For a repeat, both of these say something about the stored event: only for a key that may know it.
          ...(a.disclose ? { hash: a.hash, matchesStored: a.matchesStored } : {}) })),
        rejected: rejected.map((r) => ({ index: r.index, sourceEventId: r.eventId, errors: r.errors })),
      },
    } };
  };
  const out = await store.ingest({ tenant, keyId: key.key_id, ok, rejected, idempotency, respond, requestId, actor });
  if (out.status === 422) {
    const details = rejected.flatMap((r) => r.errors.map((e) => ({ index: r.index, field: e.field, message: e.message })));
    throw Object.assign(new HttpError(422, "all_events_rejected", `None of the ${body.events.length} event(s) passed validation; nothing was stored${details.length > 100 ? ". The first 100 problems are listed" : ""}`), { details: details.slice(0, 100) });
  }
  return { status: out.status, raw: out.raw, headers: idempotency ? { "idempotency-replayed": String(out.replayed) } : {} };
}

async function verifyChain({ query, tenant, store }) {
  const { mode = "full" } = query;
  if (!["full", "incremental"].includes(mode)) throw param("mode", "Must be full or incremental");
  return { status: 200, body: { verifiedAt: new Date().toISOString(), ...(await store.verification(tenant, mode)) } };
}

const LIMITATIONS = [
  "Lists what LendTrace received for this subject. A missing record does not show that something did not happen.",
  "Free-text summaries are encrypted at rest and are not included; events name them in encryptedFields.",
  "Integrity results are application-level tamper evidence computed by LendTrace, not an independent attestation or immutable storage.",
  "Synthetic data in a prototype. Not legal advice and not a compliance determination.",
];
async function evidence({ params, tenant, store, requestId, actor }) {
  const e = plainText(params.subjectRef) ? await store.evidence(tenant, params.subjectRef, { requestId, actor }) : null;
  if (!e) throw new HttpError(404, "not_found", "Nothing is recorded for this subject in your institution");
  const pkg = { format: "lendtrace.evidence.v1", tenant, subjectRef: params.subjectRef, generatedAt: new Date().toISOString(), generatedBy: actor, requestId, ...e, limitations: LIMITATIONS };
  return { status: 200, body: { package: pkg, sha256: canonicalHash(pkg) } };
}

function introspect({ key, tenant, role }) {
  const iso = (d) => (d == null ? null : new Date(d).toISOString());
  return { status: 200, body: {
    keyId: key.key_id, prefix: key.prefix, tenant, role, scopes: SCOPES_BY_ROLE[role], label: key.label, isDemo: key.is_demo,
    createdAt: iso(key.created_at), expiresAt: iso(key.expires_at), lastUsedAt: iso(key.last_used_at), rotated: key.rotated,
    rateLimit: { requests: key.rate_limit_per_minute ?? API_LIMITS.perKeyPerMinute, windowSeconds: API_LIMITS.windowSeconds },
  } };
}

async function connector({ tenant, store, cfg }) {
  const s = await store.connector(tenant); const { mode, enabledByEnv } = cfg().encompass;
  return { status: 200, body: { mode, enabled: enabledByEnv && s.enabledInDatabase, enabledByDeployment: enabledByEnv, ...s } };
}

async function keyAdmin({ req, json, params, action, tenant, role, actor, keyAdminHandler }) {
  if (req.headers["idempotency-key"] != null) throw bad("idempotency_not_supported", "Key administration does not accept Idempotency-Key: replaying a response would mean storing the secret");
  const body = req.method === "GET" ? undefined : await json(API_LIMITS.keyBodyBytes, { optional: Boolean(action) });
  return keyAdminHandler({ tenant, role, user: actor }, { method: req.method, keyId: params.keyId ?? null, action, body });
}

const eventSchema = () => ({ schema: SCHEMA_VERSION, eventTypes: EVENT_TYPES, fields: FIELDS, registeredSystems: KNOWN_SYSTEMS, notes: ["confidence values are rejected unless confidenceDefinition is supplied", "duplicate detection uses eventId, or sourceSystem + sourceRecordId + eventType"] });
const CACHE = { "cache-control": "public, max-age=300" };

// scope null = any valid key; public = no key. heavy = also counted against the stricter limit for costly reads.
export const ROUTES = Object.freeze([
  { method: "GET", path: "/v1/openapi.json", public: true, run: () => ({ status: 200, body: openapi, headers: CACHE }) },
  { method: "GET", path: "/v1/schema", public: true, run: () => ({ status: 200, body: eventSchema(), headers: CACHE }) },
  { method: "GET", path: "/v1/key", scope: null, run: introspect },
  { method: "POST", path: "/v1/events", scope: "events:write", run: ingestEvents },
  { method: "GET", path: "/v1/events", scope: "events:read", query: ["type", "source", "subjectRef", "occurredFrom", "occurredTo", "order", "limit", "cursor"], run: listEvents },
  { method: "GET", path: "/v1/events/{eventId}", scope: "events:read", run: getEvent },
  { method: "GET", path: "/v1/chain/verification", scope: "chain:read", heavy: true, query: ["mode"], run: verifyChain },
  { method: "GET", path: "/v1/chain/checkpoint", scope: "chain:read", run: async ({ tenant, store }) => ({ status: 200, body: await store.checkpoint(tenant) }) },
  { method: "GET", path: "/v1/subjects/{subjectRef}/evidence", scope: "evidence:read", heavy: true, run: evidence },
  { method: "GET", path: "/v1/connector", scope: "connector:read", run: connector },
  { method: "GET", path: "/v1/keys", scope: "keys:admin", run: keyAdmin },
  { method: "POST", path: "/v1/keys", scope: "keys:admin", run: keyAdmin },
  { method: "POST", path: "/v1/keys/{keyId}/rotate", scope: "keys:admin", action: "rotate", run: keyAdmin },
  { method: "POST", path: "/v1/keys/{keyId}/revoke", scope: "keys:admin", action: "revoke", run: keyAdmin },
].map((r) => Object.freeze({ ...r, segments: r.path.split("/").slice(2) })));

// ---------------------------------------------------------------- routing
/** Works whether the platform hands the function the original URL or the rewritten one (/api/v1?lt_path=…). */
export function parseTarget(url) {
  const cut = url.indexOf("?");
  const pathname = cut < 0 ? url : url.slice(0, cut);
  const search = new URLSearchParams(cut < 0 ? "" : url.slice(cut + 1));
  const routed = search.getAll("lt_path").join("/"); search.delete("lt_path");
  if (pathname === "/api/schema") return { segments: ["schema"], search };
  const m = /^\/(?:api\/)?v1(?:\/(.*))?$/.exec(pathname);
  const rest = m?.[1] ? m[1].split("/").map((s) => { try { return decodeURIComponent(s); } catch { throw bad("invalid_path", "The path is not valid percent-encoding"); } }) : routed.split("/");
  if (rest.length > 1 && rest.at(-1) === "") rest.pop();
  return { segments: m ? rest : [], search };
}
function match(segments) {
  const found = [];
  for (const r of ROUTES) {
    if (r.segments.length !== segments.length) continue;
    const params = {};
    if (r.segments.every((s, i) => (s.startsWith("{") ? ((params[s.slice(1, -1)] = segments[i]), segments[i] !== "") : s === segments[i]))) found.push({ route: r, params });
  }
  return found;
}
function readQuery(search, allowed = []) {
  const q = {};
  for (const [k, v] of search) {
    if (!allowed.includes(k)) throw param(k.slice(0, 80), "Unknown parameter");
    if (k in q) throw param(k, "Given more than once");
    q[k] = v;
  }
  return q;
}

const MESSAGES = {
  authentication_required: "Send an API key: Authorization: Bearer lt_<prefix>_<secret>", invalid_credentials: "The API key is not valid",
  credential_revoked: "This API key has been revoked or has expired", payload_too_large: "The request body is too large", invalid_json: "The body is not valid JSON",
  forbidden_key: "The body contains a reserved key name", too_deep: "The body is nested too deeply", internal_error: "Something went wrong. Quote the request id if you report it",
  service_unavailable: "The service is temporarily unavailable. Retry after a short wait", rate_limited: "Too many requests. Wait for the number of seconds in Retry-After",
};
const unavailable = (e) => e?.status === 503 || e?.code === "57014" || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "53300", "57P01", "57P03"].includes(e?.code) || /timeout exceeded when trying to connect|Query read timeout|Connection terminated/.test(e?.message ?? "");

function write(res, status, raw, headers) {
  res.statusCode = status;
  for (const [k, v] of Object.entries({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers })) res.setHeader(k, v);
  res.end(raw);
  monitorTraffic();
}

/** Dependencies are injectable so routing, scopes and error shapes can be tested without a database. */
export function createHandler({ store = pgStore, cfg = config, keyAdminHandler = handleKeyAdmin } = {}) {
  return async function handler(req, res) {
    const requestId = newRequestId(req);
    const headers = { "x-request-id": requestId };
    const limit = (r) => { Object.assign(headers, { "ratelimit-limit": String(r.limit), "ratelimit-remaining": String(r.remaining), "ratelimit-reset": String(r.resetSeconds) }); };
    const take = async (bucket, max) => {
      const r = await store.take(bucket, max, API_LIMITS.windowSeconds);
      if (!r.allowed) { limit(r); throw Object.assign(new HttpError(429, "rate_limited"), { retryAfter: r.resetSeconds }); }
      return r;
    };
    try {
      const { segments, search } = parseTarget(req.url);
      const found = match(segments);
      if (!found.length) throw new HttpError(404, "not_found", "No such endpoint. See /v1/openapi.json");
      const hit = found.find((f) => f.route.method === req.method);
      if (!hit) { headers.allow = found.map((f) => f.route.method).join(", "); throw new HttpError(405, "method_not_allowed", `Use ${headers.allow}`); }
      const { route, params } = hit;
      const ctx = { req, params, action: route.action ?? null, requestId, store, cfg, keyAdminHandler };

      if (!route.public) {
        const ip = clientIp(req);
        await take("v1-ip:" + ip, API_LIMITS.perIpPerMinute);
        const token = bearer(req);
        if (!token) throw new HttpError(401, "authentication_required");
        const auth = await identifyCaller(token, async (prefix) => { const row = await store.lookupKey(prefix); ctx.key = row && { ...row, prefix }; return row; }, { allowedRoles: rolesFor(route.scope) });
        if (!auth.ok) {
          const row = { channel: "api", decision: "rejected", reason: `${auth.code} (${route.method} ${route.path})`, requestId, actor: auth.tenant ? "key:" + ctx.key.prefix : "ip:" + ip };
          // Anyone can cause these, and a row without an institution is outside every retention purge: log the first ones
          // from an address each minute, enough to see an attack without letting it fill the database.
          if (auth.tenant) await store.auditTenant(auth.tenant, row);
          else if ((await store.take("v1-refused:" + ip, API_LIMITS.refusalsLoggedPerMinute, API_LIMITS.windowSeconds)).allowed) await store.auditNoTenant(row);
          if (auth.status === 403) throw new HttpError(403, "insufficient_scope", `This key's role does not include the scope ${route.scope}`);
          throw new HttpError(auth.status, auth.code);
        }
        // Counted per key family, so rotating a key does not hand out a second allowance. Costly reads are counted per
        // institution: their cost is that of its whole ledger, and an administrator can create any number of keys.
        const perMinute = ctx.key.rate_limit_per_minute ?? API_LIMITS.perKeyPerMinute;
        let r = await take("v1-key:" + ctx.key.family_id, perMinute);
        if (route.heavy) { const h = await take("v1-heavy:" + auth.tenant, API_LIMITS.heavyPerMinute); if (h.remaining < r.remaining) r = h; }
        limit(r);
        if (!ctx.key.last_used_at || Date.now() - new Date(ctx.key.last_used_at).getTime() > 60_000) await store.touchKey(auth.keyId);
        Object.assign(ctx, { tenant: auth.tenant, role: auth.role, actor: "key:" + auth.prefix });
      }

      ctx.query = readQuery(search, route.query);
      ctx.json = async (maxBytes, { optional = false } = {}) => {
        const raw = await readRawBody(req, maxBytes);
        if (!raw.length && optional) return {};
        requireJsonContentType(req);
        const body = strictJsonParse(raw);
        rejectDuplicateKeys(new TextDecoder().decode(raw));
        return body;
      };
      const out = await route.run(ctx);
      return write(res, out.status, out.raw ?? JSON.stringify(out.body), { ...headers, ...out.headers });
    } catch (e) {
      let { status, code, message, details, retryAfter } = e;
      if (!(e instanceof HttpError)) {
        const down = unavailable(e);
        [status, code, message, retryAfter] = down ? [503, "service_unavailable", "", 5] : [500, "internal_error", ""];
        log("error", "public api failed", { requestId, error: e });
      }
      if (status === 401) headers["www-authenticate"] = 'Bearer realm="lendtrace"';
      if (retryAfter) headers["retry-after"] = String(retryAfter);
      if (!message || message === code) message = MESSAGES[code] ?? code.replaceAll("_", " ");
      return write(res, status, JSON.stringify({ error: { code, message, requestId, ...(details?.length ? { details } : {}) } }), headers);
    }
  };
}
export { EVIDENCE_MAX_EVENTS };
