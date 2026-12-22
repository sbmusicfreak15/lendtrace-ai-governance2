// Sessions and permission checks for every browser-facing route. Import from here; do not read cookies, roles or
// tenants anywhere else.
//
//   import { requireSession, requirePermission, requireSameOrigin, recordAdminAudit } from "../server/session.js";
//
//   requireSameOrigin(req)              first line of any state-changing browser route (CSRF). Throws 403.
//   await requireSession(req)           the signed-in session, or throws 401 authentication_required:
//       { sessionId, tenant, role, user, userName, isDemo, authMethod, authTime, amr, strongMfa, elevatedUntil,
//         expiresAt, familyId }
//       tenant, role and user come from the server-side session row and nowhere else. Never take them from a
//       header, a query parameter or a body. elevatedUntil is set only while elevation is active.
//   await optionalSession(req)          the same, or null.
//   requirePermission(session, perm)    throws 403 forbidden unless the role holds perm in src/data/permissions.ts.
//       For administrative permissions (ELEVATED_PERMS there) it also throws 403 elevation_required unless the
//       session was elevated in the last 60 minutes. One call covers both.
//   permissionProblem(session, perm)    the same decision without throwing: null or { code, reason }.
//   await requireAdminPermission(session, perm, { action, target, requestId })
//       requirePermission for administrative operations: also records a refusal in lt.admin_audit.
//   await recordAdminAudit(client, session, { action, target, outcome, reason, detail, requestId })
//       Appends to lt.admin_audit. client must be inside withTenant("app" | "auth", session.tenant, …), in the same
//       transaction as the operation it records.
//
// Handlers that change data for everyone must also refuse session.isDemo when the change would affect other visitors:
// all demo visitors share the two synthetic tenants (see api/connector.js).
//
// All errors are HttpError(status, code, message) from http.js; send them with the message.
//
// How it works: the cookie holds a random 256-bit token; the database holds only its SHA-256. Role lt_auth looks the
// session up by that hash (policy session_by_token in 003_auth.sql), and the same policy hides expired, idle and
// revoked sessions. 15 minutes idle, 8 hours at most, revocation takes effect on the next request.
import { randomBytes, randomUUID } from "node:crypto";
import { config, isLocalHostname, publicOrigin } from "./config.js";
import { setTenant, withRole, withTenant } from "./db.js";
import { HttpError } from "./http.js";
import { decryptField, encryptField, sha256Hex } from "./keys.js";
import { oidcSettings } from "./oidc.js";
import { passkeySettings, passkeyTenantAllowed } from "./passkeySettings.js";
import * as domain from "./generated/domain.mjs";

export const IDLE_MINUTES = 15;
export const ABSOLUTE_HOURS = 8;
export const ELEVATION_MINUTES = 60;
export const MIN_REASON = 20;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const COLUMNS = `id, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, amr, client_label, started_at,
  created_at, last_seen_at, expires_at, revoked_at, revoked_reason, strong_mfa, CASE WHEN elevated_until > now() THEN elevated_until END AS elevated_until`;

// ---------------------------------------------------------------- cookies

function hostOf(req) {
  const h = String(req.headers?.host || "").toLowerCase();
  return /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/.test(h) ? h : "";
}
/** Plain http://localhost during development. Never true on Vercel. */
export function isLocalDev(req) {
  return !process.env.VERCEL && !process.env.VERCEL_ENV && isLocalHostname(hostOf(req).replace(/:\d+$/, ""));
}
// __Host- cookies must be Secure, have Path=/ and no Domain, so a sibling subdomain cannot set or read them.
const cookieName = (req, name) => (isLocalDev(req) ? `${name}_dev` : `__Host-${name}`);

export function readCookie(req, name) {
  const want = cookieName(req, name);
  const found = String(req.headers?.cookie || "").split(";").map((p) => p.trim()).filter((p) => p.startsWith(want + "=")).map((p) => p.slice(want.length + 1));
  return found.length === 1 ? found[0] : null; // two cookies of the same name: trust neither
}
export function setCookie(req, res, name, value, maxAgeSeconds) {
  const c = `${cookieName(req, name)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}${isLocalDev(req) ? "" : "; Secure"}`;
  const prev = res.getHeader?.("set-cookie");
  res.setHeader("set-cookie", prev ? [].concat(prev, c) : [c]);
}
export const clearCookie = (req, res, name) => setCookie(req, res, name, "", 0);
export const SESSION_COOKIE = "lt_session";
export const newToken = () => randomBytes(32).toString("base64url");

// ---------------------------------------------------------------- CSRF

/**
 * Every state-changing browser request must come from our own page: SameSite=Lax cookies, an Origin equal to the host
 * being called (or LT_PUBLIC_ORIGIN), and a custom header, which a cross-site form cannot send.
 */
export function requireSameOrigin(req) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  const refuse = () => { throw new HttpError(403, "cross_site_request", "This request did not come from the LendTrace page. Reload and try again."); };
  const host = hostOf(req);
  const allowed = new Set([publicOrigin(), host && (isLocalDev(req) ? "http://" : "https://") + host].filter(Boolean));
  const origin = String(req.headers?.origin || "");
  if (!origin || !allowed.has(origin)) refuse();
  if (req.headers?.["x-lt-request"] !== "1") refuse();
  const site = req.headers?.["sec-fetch-site"];
  if (site && site !== "same-origin") refuse();
}

// ---------------------------------------------------------------- reading the session

const iso = (d) => (d ? new Date(d).toISOString() : null);
function toSession(r) {
  return {
    sessionId: r.id, tenant: r.tenant_id, role: r.role, user: r.user_id, userName: r.user_name, isDemo: r.is_demo, authMethod: r.auth_method,
    authTime: iso(r.auth_time), amr: r.amr ?? [], strongMfa: r.strong_mfa, elevatedUntil: iso(r.elevated_until), expiresAt: iso(r.expires_at), familyId: r.family_id,
  };
}

/** Looks a token up. Returns the live session or null. Records activity at most once a minute. */
export async function findSession(token) {
  if (!TOKEN_RE.test(String(token ?? ""))) return null;
  return withRole("auth", async (c) => {
    await c.query("SELECT set_config('lt.session_hash', $1, true)", [sha256Hex(token)]);
    const r = (await c.query(`SELECT ${COLUMNS}, last_seen_at < now() - interval '60 seconds' AS stale FROM lt.auth_sessions`)).rows[0];
    if (!r) return null;
    if (r.stale) {
      await setTenant(c, r.tenant_id);
      // Checked again under the row lock: a parallel request may have recorded a later time than this transaction's now().
      await c.query("UPDATE lt.auth_sessions SET last_seen_at = now() WHERE id = $1 AND revoked_at IS NULL AND last_seen_at < now() - interval '60 seconds'", [r.id]);
    }
    return toSession(r);
  });
}

/** Rules that depend on configuration rather than on the stored row. */
export function sessionAllowed(s, cfg = config(), sso = oidcSettings(), passkeys = (tenant) => passkeySettings().configured && passkeyTenantAllowed(tenant)) {
  if (!s || !domain.isRole(s.role)) return false;
  // Demo sessions exist only while demo mode is on, and only for the synthetic tenants (also a database constraint).
  if (s.isDemo && (!cfg.demoMode || !domain.DEMO_TENANTS.includes(s.tenant))) return false;
  // Privileged roles only with phishing-resistant MFA proved at sign-in (also refused by the database, 009_mfa.sql).
  if (!s.isDemo && Object.hasOwn(domain.STRONG_MFA_ROLES, s.role) && !s.strongMfa) return false;
  // An organization session lasts only while some group still grants that role there. Turning SSO off, or taking a
  // group out of LT_OIDC_GROUP_MAP, ends the sessions it granted at once instead of after up to 8 hours.
  if (!s.isDemo && s.authMethod !== "passkey" && !(sso.configured && [...sso.groupMap.values()].some((g) => g.tenant === s.tenant && g.role === s.role))) return false;
  // A passkey session lasts only while passkeys are set up here and allowed for that institution.
  if (!s.isDemo && s.authMethod === "passkey" && !passkeys(s.tenant)) return false;
  return true;
}

export async function optionalSession(req) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  const s = await findSession(token);
  return sessionAllowed(s) ? s : null;
}
export async function requireSession(req) {
  const s = await optionalSession(req);
  if (!s) throw new HttpError(401, "authentication_required", "Sign in to continue. Sessions end after 15 minutes without activity or 8 hours in total.");
  return s;
}

// ---------------------------------------------------------------- permissions

export function permissionProblem(session, perm) {
  if (!session || !domain.can(session.role, perm)) {
    return { code: "forbidden", reason: `The ${domain.roleLabel(session?.role ?? "").toLowerCase() || "current"} role does not have this permission: ${(domain.PERM_LABELS[perm] ?? perm).toLowerCase()}.` };
  }
  if (domain.ELEVATED_PERMS.includes(perm) && !(session.elevatedUntil && Date.parse(session.elevatedUntil) > Date.now())) {
    return { code: "elevation_required", reason: "Request administrator access first. It needs a written reason, lasts 60 minutes and is recorded." };
  }
  return null;
}
export function requirePermission(session, perm) {
  const p = permissionProblem(session, perm);
  if (p) throw new HttpError(403, p.code, p.reason);
}

// ---------------------------------------------------------------- creating, rotating and ending sessions

/** "Chrome on Windows": enough to recognise a device in a list, without keeping the raw user agent or IP address. */
export function clientLabel(req) {
  const ua = String(req.headers?.["user-agent"] || "");
  const b = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\/|CriOS\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Unknown browser";
  const o = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "unknown system";
  return `${b} on ${o}`;
}

/**
 * Creates a session with a fresh token and, in the same transaction, revokes the one it replaces.
 * replaces: the current session, if any. keepClock: a demo persona switch keeps the original 8-hour limit and family.
 */
export async function createSession({ tenant, role, user, userName, isDemo, authMethod = isDemo ? "demo" : "oidc", strongMfa = false, authTime = new Date(), amr = [], label = null }, { replaces = null, keepClock = false } = {}) {
  const token = newToken();
  const row = await withRole("auth", async (c) => {
    // Taken before the old session's row is locked. Removing someone's access takes this lock first and the row second;
    // the opposite order here made the two deadlock, and the removal could be the one that failed.
    await setTenant(c, tenant);
    await c.query("SELECT lt.lock_person($1)", [user]);
    let clock = { family_id: randomUUID(), started_at: null, expires_at: null, auth_time: authTime };
    if (replaces) {
      await setTenant(c, replaces.tenant);
      const old = (await c.query(`UPDATE lt.auth_sessions SET revoked_at = now(), revoked_reason = 'rotated' WHERE id = $1 AND revoked_at IS NULL
        RETURNING family_id, started_at, expires_at, auth_time`, [replaces.sessionId])).rows[0];
      if (keepClock) {
        if (!old) throw new HttpError(401, "authentication_required", "This session has already ended. Sign in again.");
        clock = old;
      }
    }
    await setTenant(c, tenant);
    return (await c.query(`INSERT INTO lt.auth_sessions (token_hash, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, amr, client_label, started_at, expires_at, strong_mfa)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, coalesce($12, now()), coalesce($13, now() + make_interval(hours => ${ABSOLUTE_HOURS})), $14) RETURNING ${COLUMNS}`,
    [sha256Hex(token), tenant, clock.family_id, user, userName, role, isDemo, authMethod, clock.auth_time, amr, label, clock.started_at, clock.expires_at, strongMfa])).rows[0];
  });
  return { token, session: toSession(row) };
}
export function setSessionCookie(req, res, token, session) {
  setCookie(req, res, SESSION_COOKIE, token, (Date.parse(session.expiresAt) - Date.now()) / 1000);
}

/** Ends one session of the caller's tenant. Returns the ended row's id and owner, or null if it was not live. */
export async function revokeSession(client, sessionId, reason) {
  return (await client.query(`UPDATE lt.auth_sessions SET revoked_at = now(), revoked_reason = $2 WHERE id = $1 AND revoked_at IS NULL
    RETURNING id, user_id, role`, [sessionId, reason])).rows[0] ?? null;
}

/** Deletes sessions that ended long enough ago: 1 day for demo sessions, 30 days for people. Called by the daily job. */
export async function purgeSessions(tenants) {
  let sessions = 0;
  for (const t of tenants) {
    sessions += await withTenant("auth", t, async (c) => (await c.query(`DELETE FROM lt.auth_sessions
      WHERE coalesce(revoked_at, least(expires_at, last_seen_at + interval '15 minutes')) < now() - CASE WHEN is_demo THEN interval '25 hours' ELSE interval '30 days' END`)).rowCount);
  }
  const flows = await withRole("auth", async (c) => (await c.query("DELETE FROM lt.auth_flows WHERE expires_at < now()")).rowCount
    + (await c.query("DELETE FROM lt.webauthn_challenges WHERE expires_at < now()")).rowCount
    + (await c.query("DELETE FROM lt.passkey_throttle WHERE last_failed_at < now() - interval '1 day'")).rowCount);
  return { sessions, flows };
}

// ---------------------------------------------------------------- admin audit

/** requirePermission for administrative operations: a refusal is recorded in the audit trail before it is thrown. */
export async function requireAdminPermission(session, perm, { action, target = null, requestId = null }) {
  const p = permissionProblem(session, perm);
  if (!p) return;
  await withTenant("auth", session.tenant, (c) => recordAdminAudit(c, session, { action, target, outcome: "refused", detail: { code: p.code }, requestId }));
  throw new HttpError(403, p.code, p.reason);
}

const auditAad = (tenant) => `${tenant}|admin_audit|reason`;
export async function recordAdminAudit(client, session, { action, target = null, outcome = "allowed", reason = null, detail = {}, requestId = null }) {
  await client.query(`INSERT INTO lt.admin_audit (tenant_id, actor_id, actor_name, actor_role, session_id, family_id, is_demo, action, target, outcome, reason_enc, detail, request_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
  [session.tenant, session.user, session.userName, session.role, session.sessionId, session.familyId, session.isDemo, action, target ? String(target).slice(0, 120) : null, outcome,
    reason ? encryptField(reason, auditAad(session.tenant)) : null, JSON.stringify(detail), requestId ? String(requestId).slice(0, 130) : null]);
}
export function readAuditReason(tenant, enc) {
  if (!enc) return null;
  try { return decryptField(enc, auditAad(tenant)); } catch { return "(could not be decrypted)"; }
}
