// API key administration: list, create, rotate with an overlap, revoke.
//
// Every function takes an ALREADY AUTHORIZED actor { tenant, role, user, record? } and trusts it. Two callers build it:
//   * server/publicApi.js (/v1/keys): from a system_admin API key. /v1 never reads cookies.
//   * api/auth.js (?op=api-keys, api-key-create, api-key-rotate, api-key-revoke): from a session with the permission
//     manage_api_keys and active administrator access, after the same-origin check. Demo sessions are refused there.
// Only role "system_admin" is accepted (checked again below). `user` is written to lt.ingest_audit by the database.
// `record(client, { action, target, detail })`, if given, runs in the same transaction as the change.
//
// The secret is generated here, returned once and never stored, logged or sent to the database: only its SHA-256 is.
import { randomBytes } from "node:crypto";
import { withTenant } from "./db.js";
import { sha256Hex } from "./keys.js";
import { HttpError } from "./http.js";

export const KEY_ROLES = Object.freeze(["integration", "reader", "system_admin"]);
export const DEFAULT_OVERLAP_SECONDS = 24 * 3600;
export const MAX_OVERLAP_SECONDS = 7 * 24 * 3600;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const iso = (d) => (d == null ? null : new Date(d).toISOString());
const invalid = (details) => Object.assign(new HttpError(400, "invalid_request", "The request body is not valid"), { details });

function requireAdmin(actor) {
  if (!actor || typeof actor !== "object" || !actor.tenant || !actor.user) throw new HttpError(401, "authentication_required", "Sign in to manage API keys");
  if (actor.role !== "system_admin") throw new HttpError(403, "insufficient_scope", "Managing API keys requires the system_admin role");
  return actor;
}
function fields(body, allowed) {
  if (body == null || typeof body !== "object" || Array.isArray(body)) throw invalid([{ field: "", message: "Must be a JSON object" }]);
  const errors = Object.keys(body).filter((k) => !allowed.includes(k)).map((k) => ({ field: k.slice(0, 80), message: "Unknown field" }));
  return errors;
}
const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

function newKey() {
  const prefix = randomBytes(6).toString("hex"); const secret = randomBytes(32).toString("hex");
  return { prefix, secretHash: sha256Hex(secret), token: `lt_${prefix}_${secret}` };
}

function view(r, now = Date.now()) {
  const expired = r.expires_at != null && new Date(r.expires_at).getTime() <= now;
  return {
    keyId: r.key_id, prefix: r.prefix, role: r.role, label: r.label, isDemo: r.is_demo,
    status: r.revoked_at ? "revoked" : expired ? "expired" : r.rotated_to ? "retiring" : "active",
    rateLimitPerMinute: r.rate_limit_per_minute, createdAt: iso(r.created_at), createdBy: r.created_by, lastUsedAt: iso(r.last_used_at),
    expiresAt: iso(r.expires_at), revokedAt: iso(r.revoked_at), revokedBy: r.revoked_by, rotatedFrom: r.rotated_from, rotatedTo: r.rotated_to,
  };
}
const readAll = async (c) => (await c.query("SELECT * FROM lt.keys_list()")).rows.map((r) => view(r));
const readOne = async (c, id) => view((await c.query("SELECT * FROM lt.keys_list() WHERE key_id = $1", [id])).rows[0]);
const note = async (actor, c, entry) => { if (actor.record) await actor.record(c, entry); };
const notFound = () => new HttpError(404, "not_found", "No API key with this id in your institution");

export async function listKeys(actor) {
  const { tenant } = requireAdmin(actor);
  return { keys: await withTenant("keys", tenant, readAll) };
}

export async function createKey(actor, body) {
  const { tenant, user } = requireAdmin(actor);
  const errors = fields(body, ["role", "label", "rateLimitPerMinute", "expiresInDays"]);
  if (!KEY_ROLES.includes(body.role)) errors.push({ field: "role", message: `Must be one of ${KEY_ROLES.join(", ")}` });
  if (typeof body.label !== "string" || !/^[\p{L}\p{N}\p{P}\p{S} ]{1,80}$/u.test(body.label) || !body.label.trim()) errors.push({ field: "label", message: "Must be 1 to 80 printable characters" });
  if (body.rateLimitPerMinute != null && !int(body.rateLimitPerMinute, 1, 6000)) errors.push({ field: "rateLimitPerMinute", message: "Must be a whole number from 1 to 6000" });
  if (body.expiresInDays != null && !int(body.expiresInDays, 1, 730)) errors.push({ field: "expiresInDays", message: "Must be a whole number from 1 to 730" });
  if (errors.length) throw invalid(errors);
  const k = newKey();
  return withTenant("keys", tenant, async (c) => {
    const r = (await c.query("SELECT * FROM lt.keys_create($1,$2,$3,$4,$5,$6,$7)", [k.prefix, k.secretHash, body.role, body.label.trim(), body.rateLimitPerMinute ?? null, body.expiresInDays ?? null, user])).rows[0];
    if (r.outcome === "limit_reached") throw new HttpError(409, "key_limit_reached", "This institution already has 50 active keys; revoke one first");
    await note(actor, c, { action: "api_key.create", target: k.prefix, detail: { role: body.role, label: body.label.trim() } });
    return { key: await readOne(c, r.out_key_id), secret: k.token };
  });
}

export async function rotateKey(actor, keyId, body = {}) {
  const { tenant, user } = requireAdmin(actor);
  const errors = fields(body, ["overlapSeconds"]);
  const overlap = body.overlapSeconds ?? DEFAULT_OVERLAP_SECONDS;
  if (!int(overlap, 0, MAX_OVERLAP_SECONDS)) errors.push({ field: "overlapSeconds", message: `Must be a whole number from 0 to ${MAX_OVERLAP_SECONDS}` });
  if (errors.length) throw invalid(errors);
  if (!UUID.test(keyId)) throw notFound();
  const k = newKey();
  return withTenant("keys", tenant, async (c) => {
    const r = (await c.query("SELECT * FROM lt.keys_rotate($1,$2,$3,$4,$5)", [keyId, k.prefix, k.secretHash, overlap, user])).rows[0];
    if (r.outcome === "not_found") throw notFound();
    if (r.outcome === "not_active") throw new HttpError(409, "key_not_active", "This key is revoked or expired; create a new key instead");
    if (r.outcome === "limit_reached") throw new HttpError(409, "key_limit_reached", "This institution already has 50 active keys. Rotate with overlapSeconds 0, which replaces the key at once, or revoke one first");
    if (r.outcome === "already_rotated") throw new HttpError(409, "key_already_rotated", "This key already has a successor; rotate the successor instead");
    const previousKey = await readOne(c, keyId);
    await note(actor, c, { action: "api_key.rotate", target: previousKey.prefix, detail: { successor: k.prefix, overlapSeconds: overlap } });
    return { key: await readOne(c, r.out_key_id), secret: k.token, previousKey };
  });
}

export async function revokeKey(actor, keyId, body = {}) {
  const { tenant, user } = requireAdmin(actor);
  const errors = fields(body, []);
  if (errors.length) throw invalid(errors);
  if (!UUID.test(keyId)) throw notFound();
  return withTenant("keys", tenant, async (c) => {
    if ((await c.query("SELECT lt.keys_revoke($1,$2) AS o", [keyId, user])).rows[0].o !== "ok") throw notFound();
    const key = await readOne(c, keyId);
    await note(actor, c, { action: "api_key.revoke", target: key.prefix });
    return { key };
  });
}

/** One entry point for an HTTP route. Returns { status, body }; throws HttpError (status, code, message, details). */
export async function handleKeyAdmin(actor, { method, keyId = null, action = null, body = {} }) {
  if (method === "GET" && !keyId) return { status: 200, body: await listKeys(actor) };
  if (method === "POST" && !keyId) return { status: 201, body: await createKey(actor, body) };
  if (method === "POST" && action === "rotate") return { status: 201, body: await rotateKey(actor, keyId, body) };
  if (method === "POST" && action === "revoke") return { status: 200, body: await revokeKey(actor, keyId, body) };
  requireAdmin(actor);
  throw new HttpError(405, "method_not_allowed");
}
