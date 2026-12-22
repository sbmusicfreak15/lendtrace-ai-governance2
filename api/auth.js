// Sign-in, sessions and administrator access for the browser app. One function, selected by ?op=:
//   GET  me                     the current session (or null), whether demo sign-in and SSO are available
//   POST demo                   { tenant, role, user? } demo persona on synthetic data; switching rotates the session
//   GET  start?returnTo=/path   redirects to the identity provider          (also /api/auth/start)
//   GET  callback               the identity provider returns here          (also /api/auth/callback)
//   POST logout                 ends the current session
//   GET  sessions?scope=mine|institution
//   POST revoke                 { sessionId } or { others: true } (all of my other sessions)
//   POST elevate                { reason } administrator access for 60 minutes; POST end-elevation
//   GET  audit                  the admin audit trail
//   GET  signin-activity        recent sign-in attempts and open sign-in alerts      (server/signin/monitor.js)
//   POST signin-reviewed        { alertId, note } closes a new-location or unusual-hour alert
//   GET  access                 people, access reviews and access changes            (server/signin/reviews.js)
//   GET  access-review&id=      one review with every decision
//   POST access-review-start    {}; POST access-review-decide { reviewId, entryId, decision, note }; POST access-review-complete { reviewId }
//   POST access-review-update   { reviewId } adds what has changed since the list was made
//   POST access-change          { user, action: "remove" | "restore", note }
//   passkey-*                   passkey sign-in, invitations and management (server/passkeys.js)
// Every POST needs our own origin and the x-lt-request header (CSRF). See server/session.js.
import { config } from "../server/config.js";
import { HttpError, background, clientIp, newRequestId, readRawBody, requireJsonContentType, send, strictJsonParse } from "../server/http.js";
import { handleKeyAdmin } from "../server/apiKeysAdmin.js";
import { rateLimit } from "../server/store.js";
import { withTenant } from "../server/db.js";
import { log } from "../server/log.js";
import {
  ELEVATION_MINUTES, IDLE_MINUTES, MIN_REASON, SESSION_COOKIE, clearCookie, clientLabel, createSession, newToken, optionalSession, permissionProblem,
  readAuditReason, readCookie, recordAdminAudit, requireAdminPermission, requirePermission, requireSameOrigin, requireSession, revokeSession, setCookie, setSessionCookie,
} from "../server/session.js";
import { FLOW_COOKIE, SignInError, finishSignIn, oidcSettings, safeReturnPath, startSignIn } from "../server/oidc.js";
import { recordAttemptSafely, reviewableAlert, signInActivity, signalsOf } from "../server/signin/monitor.js";
import { accessOverview, asRefusal, completeReview, decide, getReview, noteFrom, remindAccessReview, setAccess, startReview, updateReview } from "../server/signin/reviews.js";
import { recoverAlert } from "../server/ops/alerts.js";
import { PASSKEY_ATTEMPTS, PASSKEY_OPS, passkeyStatus } from "../server/passkeys.js";
import * as domain from "../server/generated/domain.mjs";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const publicSession = (s) => {
  if (!s) return null;
  const { familyId: _f, ...rest } = s;
  return { ...rest, idleMinutes: IDLE_MINUTES };
};
const redirect = (res, to) => { res.statusCode = 303; res.setHeader("location", to); res.setHeader("cache-control", "no-store"); res.setHeader("referrer-policy", "no-referrer"); res.end(); };
const limit = async (bucket, n) => { if (!(await rateLimit(bucket, n, 60))) throw new HttpError(429, "rate_limited", "Too many attempts. Wait a minute and try again."); };
async function body(req) {
  requireJsonContentType(req);
  const b = strictJsonParse(await readRawBody(req, 4096));
  if (Array.isArray(b)) throw new HttpError(400, "invalid_request");
  return b;
}

/**
 * Records a sign-in attempt after the response. attempt collects what is known as the sign-in proceeds: tenant, user
 * (someone who has or had access), account (a verified identity that was refused) and familyId (a demo visit).
 */
function recordSignIn({ req, requestId, attempt }, method, outcome, reason) {
  try {
    const signals = signalsOf(req, clientLabel(req));
    background(() => recordAttemptSafely({ ...attempt, method, outcome, reason, signals, requestId }));
  } catch (e) { log("error", "sign-in attempt not recorded", { requestId, error: e }); }
}
/** createSession, with the database's refusal of a removed person turned into a clear answer. */
const openSession = (...args) => createSession(...args).catch((e) => { throw asRefusal(e); });

// ---------------------------------------------------------------- operations

async function me({ req, res, requestId }) {
  const s = await optionalSession(req);
  if (!s && readCookie(req, SESSION_COOKIE)) clearCookie(req, res, SESSION_COOKIE);
  const sso = oidcSettings();
  return send(res, 200, { requestId, session: publicSession(s), demo: config().demoMode, sso: { configured: sso.configured, problems: sso.problems ?? [] }, passkeys: passkeyStatus() });
}

async function demo(ctx) {
  const { req, res, requestId, attempt } = ctx;
  await limit("auth-demo:" + clientIp(req), 30);
  if (!config().demoMode) throw new HttpError(403, "demo_off", "Demo sign-in is turned off on this site.");
  const current = await optionalSession(req);
  attempt.familyId = current?.familyId ?? null;
  if (current && !current.isDemo) throw new HttpError(403, "sso_session", "You are signed in with your organization's account. Sign out before trying the demo.");
  const b = await body(req);
  if (!domain.DEMO_TENANTS.includes(b.tenant)) throw new HttpError(400, "unknown_tenant", "Choose one of the two synthetic institutions.");
  attempt.tenant = b.tenant;
  if (!domain.isRole(b.role)) throw new HttpError(400, "invalid_role", "Choose one of the demo roles.");
  const user = b.user ?? domain.DEMO_USER_FOR_ROLE[b.role];
  const person = typeof user === "string" ? domain.empById(user) : null;
  if (!person || person.role !== b.role) throw new HttpError(400, "invalid_user", "That demo person does not have this role.");
  attempt.user = person.id;
  const { token, session } = await openSession({ tenant: b.tenant, role: b.role, user: person.id, userName: person.name, isDemo: true, label: clientLabel(req) },
    current ? { replaces: current, keepClock: true } : {});
  setSessionCookie(req, res, token, session);
  attempt.familyId = session.familyId;
  recordSignIn(ctx, "demo", "success", "ok");
  return send(res, 200, { requestId, session: publicSession(session) });
}

async function start({ req, res, q }) {
  await limit("auth-start:" + clientIp(req), 20);
  const s = oidcSettings();
  if (!s.configured) return redirect(res, "/#/signin?error=sso_not_configured");
  const returnTo = safeReturnPath(q.get("returnTo") ?? "");
  const strong = q.get("strong") === "1"; // ask for phishing-resistant MFA (server/mfa.js)
  // The cookies must be set on the site the provider returns to, so another alias of this deployment hops there first.
  if (String(req.headers.host || "").toLowerCase() !== new URL(s.origin).host) return redirect(res, `${s.origin}/api/auth/start?returnTo=${encodeURIComponent(returnTo)}${strong ? "&strong=1" : ""}`);
  const browserToken = newToken();
  const url = await startSignIn(s, { returnTo, browserToken, strong });
  setCookie(req, res, FLOW_COOKIE, browserToken, 600);
  return redirect(res, url.href);
}

async function callback(ctx) {
  const { req, res, q, requestId, attempt } = ctx;
  const s = oidcSettings();
  if (!s.configured) return redirect(res, "/#/signin?error=sso_not_configured");
  try {
    await limit("auth-callback:" + clientIp(req), 20);
    const browserToken = readCookie(req, FLOW_COOKIE);
    clearCookie(req, res, FLOW_COOKIE);
    const p = await finishSignIn(s, { params: q, browserToken });
    attempt.tenant = p.tenant; attempt.user = p.user;
    const { token, session } = await openSession({ ...p, isDemo: false, label: clientLabel(req) }, { replaces: await optionalSession(req) });
    setSessionCookie(req, res, token, session);
    recordSignIn(ctx, "oidc", "success", "ok");
    log("info", "sso sign-in", { requestId, tenant: p.tenant, role: p.role });
    return redirect(res, p.returnTo);
  } catch (e) {
    const code = e instanceof SignInError ? e.code : e instanceof HttpError ? e.code : "provider_unreachable";
    if (e instanceof SignInError && e.account) attempt.account = e.account;
    if (!e?.stepUp) recordSignIn(ctx, "oidc", "failure", code); // being sent back for a stronger sign-in is not a refusal yet
    log("warn", "sso sign-in refused", { requestId, reason: code, detail: e instanceof SignInError ? e.detail : String(e?.code ?? e?.name ?? "error") });
    if (e?.stepUp) return redirect(res, `/api/auth/start?strong=1&returnTo=${encodeURIComponent(e.stepUp)}`);
    return redirect(res, `/#/signin?error=${encodeURIComponent(code)}&ref=${encodeURIComponent(requestId)}`);
  }
}

async function logout({ req, res, requestId }) {
  const s = await optionalSession(req);
  if (s) await withTenant("auth", s.tenant, (c) => revokeSession(c, s.sessionId, "signed_out"));
  clearCookie(req, res, SESSION_COOKIE);
  return send(res, 200, { requestId, signedOut: true });
}

// Demo visitors share two synthetic institutions, so a demo session only ever sees and changes its own visit's
// sessions and audit entries (same family). People signed in with SSO see their institution, without demo visitors.
const scopeOf = (s) => (s.isDemo ? s.familyId : null);

async function sessions({ req, res, q, requestId }) {
  const s = await requireSession(req);
  const institution = q.get("scope") === "institution";
  if (institution) requirePermission(s, "view_admin");
  const rows = await withTenant("auth", s.tenant, async (c) => (await c.query(`SELECT id, user_id, user_name, role, is_demo, auth_method, client_label, started_at, created_at, last_seen_at,
      expires_at, revoked_at, revoked_reason, (revoked_at IS NULL AND expires_at > now() AND last_seen_at > now() - make_interval(mins => ${IDLE_MINUTES})) AS live
    FROM lt.auth_sessions WHERE ($1::uuid IS NULL OR family_id = $1) AND ($2::text IS NULL OR user_id = $2) AND is_demo = $3 ORDER BY created_at DESC LIMIT 100`,
  [scopeOf(s), institution || s.isDemo ? null : s.user, s.isDemo])).rows);
  return send(res, 200, {
    requestId, scope: institution ? "institution" : "mine", demoScope: s.isDemo,
    sessions: rows.map((r) => ({ sessionId: r.id, user: r.user_id, userName: r.user_name, role: r.role, isDemo: r.is_demo, authMethod: r.auth_method, client: r.client_label, createdAt: r.created_at,
      lastSeenAt: r.last_seen_at, expiresAt: r.expires_at, live: r.live, ended: r.revoked_reason ?? (r.live ? null : "expired"), current: r.id === s.sessionId })),
  });
}

async function revoke({ req, res, requestId }) {
  const s = await requireSession(req);
  await limit("auth-revoke:" + s.sessionId, 30);
  const b = await body(req);
  if (b.others === true) {
    const n = await withTenant("auth", s.tenant, async (c) => (await c.query(`UPDATE lt.auth_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_user'
      WHERE user_id = $1 AND id <> $2 AND is_demo = $3 AND ($4::uuid IS NULL OR family_id = $4) AND revoked_at IS NULL`, [s.user, s.sessionId, s.isDemo, scopeOf(s)])).rowCount);
    return send(res, 200, { requestId, revoked: n });
  }
  if (typeof b.sessionId !== "string" || !UUID.test(b.sessionId)) throw new HttpError(400, "invalid_request", "Send { sessionId } or { others: true }.");
  const out = await withTenant("auth", s.tenant, async (c) => {
    const target = (await c.query("SELECT id, user_id FROM lt.auth_sessions WHERE id = $1 AND ($2::uuid IS NULL OR family_id = $2) AND is_demo = $3", [b.sessionId, scopeOf(s), s.isDemo])).rows[0];
    const own = target && target.user_id === s.user;
    if (!own) {
      const problem = permissionProblem(s, "manage_sessions");
      if (problem) {
        await recordAdminAudit(c, s, { action: "session.revoke", target: b.sessionId, outcome: "refused", detail: { code: problem.code }, requestId });
        return { problem };
      }
    }
    if (!target) return { missing: true };
    const ended = await revokeSession(c, target.id, own ? "revoked_by_user" : "revoked_by_admin");
    if (!own) await recordAdminAudit(c, s, { action: "session.revoke", target: target.id, detail: { person: target.user_id, alreadyEnded: !ended }, requestId });
    return { ended: Boolean(ended) };
  });
  if (out.problem) throw new HttpError(403, out.problem.code, out.problem.reason);
  if (out.missing) throw new HttpError(404, "not_found", "No such session at this institution.");
  if (b.sessionId === s.sessionId) clearCookie(req, res, SESSION_COOKIE);
  return send(res, 200, { requestId, revoked: out.ended ? 1 : 0 });
}

const mayElevate = (role) => domain.ELEVATED_PERMS.some((p) => domain.can(role, p));

async function elevate({ req, res, requestId }) {
  const s = await requireSession(req);
  await limit("auth-elevate:" + s.sessionId, 6);
  const b = await body(req);
  if (!mayElevate(s.role)) throw new HttpError(403, "forbidden", "This role has no administrative permissions to unlock.");
  const reason = typeof b.reason === "string" ? b.reason.replace(/\s+/g, " ").trim() : "";
  if (reason.length < MIN_REASON || reason.length > 500) throw new HttpError(400, "reason_required", `Give a reason of ${MIN_REASON} to 500 characters. It is recorded.`);
  const until = await withTenant("auth", s.tenant, async (c) => {
    const r = (await c.query(`UPDATE lt.auth_sessions SET elevated_until = least(now() + make_interval(mins => ${ELEVATION_MINUTES}), expires_at) WHERE id = $1 AND revoked_at IS NULL RETURNING elevated_until`, [s.sessionId])).rows[0];
    if (!r) throw new HttpError(401, "authentication_required", "This session has ended. Sign in again.");
    await recordAdminAudit(c, s, { action: "admin_access.start", reason, detail: { until: r.elevated_until }, requestId });
    return r.elevated_until;
  });
  return send(res, 200, { requestId, session: publicSession({ ...s, elevatedUntil: new Date(until).toISOString() }) });
}

async function endElevation({ req, res, requestId }) {
  const s = await requireSession(req);
  if (s.elevatedUntil) {
    await withTenant("auth", s.tenant, async (c) => {
      await c.query("UPDATE lt.auth_sessions SET elevated_until = NULL WHERE id = $1 AND revoked_at IS NULL", [s.sessionId]);
      await recordAdminAudit(c, s, { action: "admin_access.end", requestId });
    });
  }
  return send(res, 200, { requestId, session: publicSession({ ...s, elevatedUntil: null }) });
}

async function audit({ req, res, requestId }) {
  const s = await requireSession(req);
  requirePermission(s, "view_admin");
  const rows = await withTenant("auth", s.tenant, async (c) => (await c.query(`SELECT id, at, actor_id, actor_name, actor_role, is_demo, action, target, outcome, reason_enc, detail
    FROM lt.admin_audit WHERE ($1::uuid IS NULL OR family_id = $1) AND is_demo = $2 ORDER BY id DESC LIMIT 200`, [scopeOf(s), s.isDemo])).rows);
  return send(res, 200, {
    requestId, demoScope: s.isDemo,
    entries: rows.map((r) => ({ id: Number(r.id), at: r.at, user: r.actor_id, userName: r.actor_name, role: r.actor_role, isDemo: r.is_demo, action: r.action, target: r.target, outcome: r.outcome, reason: readAuditReason(s.tenant, r.reason_enc), detail: r.detail })),
  });
}

// ---------------------------------------------------------------- sign-in activity and access reviews

const uuidFrom = (v) => { if (typeof v !== "string" || !UUID.test(v)) throw new HttpError(400, "invalid_request", "Name the review."); return v; };
const idFrom = (v) => { if (!Number.isSafeInteger(v) || v < 1) throw new HttpError(400, "invalid_request"); return v; };
/** For the POST operations below: body first, so that the session, rate limit and permission are current when it is used. */
async function administer({ req, requestId }, action) {
  const b = await body(req);
  const s = await requireSession(req);
  await limit("auth-access:" + s.sessionId, 120);
  await requireAdminPermission(s, "review_access", { action, requestId });
  return { s, b };
}

async function activity({ req, res, requestId }) {
  const s = await requireSession(req);
  requirePermission(s, "view_admin");
  return send(res, 200, { requestId, demoScope: s.isDemo, ...(await signInActivity(s.tenant, { familyId: scopeOf(s), isDemo: s.isDemo })) });
}
async function signInReviewed(ctx) {
  const { s, b } = await administer(ctx, "signin_alert.review");
  const id = idFrom(b.alertId); const note = noteFrom(b.note);
  const a = s.isDemo ? null : await reviewableAlert(s.tenant, id);
  if (!a) throw new HttpError(404, "not_found", "No such open alert at this institution.");
  await withTenant("auth", s.tenant, (c) => recordAdminAudit(c, s, { action: "signin_alert.review", target: String(id), reason: note, detail: { alert: a.title }, requestId: ctx.requestId }));
  await recoverAlert({ tenant: s.tenant, key: a.dedupe_key, note: "Reviewed by an administrator." });
  return send(ctx.res, 200, { requestId: ctx.requestId, reviewed: true });
}
async function access({ req, res, requestId }) {
  const s = await requireSession(req);
  requirePermission(s, "view_admin");
  return send(res, 200, { requestId, ...(await accessOverview(s)) });
}
async function accessReview({ req, res, q, requestId }) {
  const s = await requireSession(req);
  requirePermission(s, "view_admin");
  return send(res, 200, { requestId, review: await getReview(s, uuidFrom(q.get("id"))) });
}
async function reviewStart(ctx) {
  const { s } = await administer(ctx, "access_review.start");
  return send(ctx.res, 200, { requestId: ctx.requestId, ...(await startReview(s, { requestId: ctx.requestId })) });
}
async function reviewDecide(ctx) {
  const { s, b } = await administer(ctx, "access_review.decide");
  if (!["confirmed", "removed"].includes(b.decision)) throw new HttpError(400, "invalid_request", "decision must be confirmed or removed.");
  return send(ctx.res, 200, { requestId: ctx.requestId, ...(await decide(s, { reviewId: uuidFrom(b.reviewId), entryId: idFrom(b.entryId), decision: b.decision, note: noteFrom(b.note), requestId: ctx.requestId })) });
}
async function reviewUpdate(ctx) {
  const { s, b } = await administer(ctx, "access_review.update");
  return send(ctx.res, 200, { requestId: ctx.requestId, ...(await updateReview(s, { reviewId: uuidFrom(b.reviewId), requestId: ctx.requestId })) });
}
async function reviewComplete(ctx) {
  const { s, b } = await administer(ctx, "access_review.complete");
  const out = await completeReview(s, { reviewId: uuidFrom(b.reviewId), requestId: ctx.requestId });
  if (!s.isDemo) background(() => remindAccessReview(s.tenant)); // closes the overdue alert
  return send(ctx.res, 200, { requestId: ctx.requestId, ...out });
}
async function accessChange(ctx) {
  const { s, b } = await administer(ctx, "access.change");
  if (!["remove", "restore"].includes(b.action) || typeof b.user !== "string") throw new HttpError(400, "invalid_request", "Send { user, action: 'remove' | 'restore', note }.");
  return send(ctx.res, 200, { requestId: ctx.requestId, ...(await setAccess(s, { user: b.user, action: b.action === "remove" ? "removed" : "restored", note: noteFrom(b.note), requestId: ctx.requestId })) });
}

// ---------------------------------------------------------------- API keys (the same logic as /v1/keys)

const apiKeyOp = (action, { method = "POST", keyAction = null } = {}) => async ({ req, res, requestId }) => {
  const input = method === "GET" ? {} : await body(req); // first, as in administer()
  const s = await requireSession(req);
  await limit("auth-access:" + s.sessionId, 120);
  await requireAdminPermission(s, "manage_api_keys", { action, requestId });
  // Every visitor can be the demo administrator of the synthetic institutions, and a key works outside this site.
  if (s.isDemo && method === "GET") return send(res, 200, { requestId, demoScope: true, keys: [] });
  if (s.isDemo) throw new HttpError(403, "demo_restricted", "API keys give real access, so a demo session cannot create or change them.");
  const actor = { tenant: s.tenant, role: s.role, user: "session:" + s.user, record: (c, entry) => recordAdminAudit(c, s, { ...entry, requestId }) };
  const { keyId = null, ...rest } = input;
  if (keyAction && typeof keyId !== "string") throw new HttpError(400, "invalid_request", "Name the key.");
  try {
    const out = await handleKeyAdmin(actor, { method, keyId, action: keyAction, body: rest });
    return send(res, out.status, { requestId, ...out.body });
  } catch (e) {
    if (e instanceof HttpError && e.details) throw new HttpError(e.status, e.code, e.details.map((d) => (d.field ? `${d.field}: ${d.message}` : d.message)).join(". "));
    throw e;
  }
};

const OPS = {
  me: ["GET", me], start: ["GET", start], callback: ["GET", callback], sessions: ["GET", sessions], audit: ["GET", audit],
  demo: ["POST", demo], logout: ["POST", logout], revoke: ["POST", revoke], elevate: ["POST", elevate], "end-elevation": ["POST", endElevation],
  "signin-activity": ["GET", activity], "signin-reviewed": ["POST", signInReviewed], access: ["GET", access], "access-review": ["GET", accessReview],
  "access-review-start": ["POST", reviewStart], "access-review-decide": ["POST", reviewDecide], "access-review-complete": ["POST", reviewComplete], "access-review-update": ["POST", reviewUpdate], "access-change": ["POST", accessChange],
  "api-keys": ["GET", apiKeyOp("api_key.list", { method: "GET" })], "api-key-create": ["POST", apiKeyOp("api_key.create")],
  "api-key-rotate": ["POST", apiKeyOp("api_key.rotate", { keyAction: "rotate" })], "api-key-revoke": ["POST", apiKeyOp("api_key.revoke", { keyAction: "revoke" })],
  ...PASSKEY_OPS,
};

/** The query as URLSearchParams, keeping repeated parameters (Vercel gives an object, with arrays for repeats). */
function queryOf(req) {
  const q = new URLSearchParams();
  if (req.query && typeof req.query === "object") for (const [k, v] of Object.entries(req.query)) for (const x of [].concat(v)) q.append(k, String(x));
  else for (const [k, v] of new URL(req.url, "http://x").searchParams) q.append(k, v);
  return q;
}

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  let op = ""; const ctx = { req, res, q: null, requestId, attempt: {} };
  ctx.recordSignIn = (outcome, reason) => recordSignIn(ctx, "passkey", outcome, reason); // for server/passkeys.js
  try {
    const q = queryOf(req);
    const path = new URL(req.url || "/", "http://x").pathname;
    op = path === "/api/auth/callback" ? "callback" : path === "/api/auth/start" ? "start" : q.get("op") ?? "me";
    q.delete("op");
    const entry = Object.hasOwn(OPS, op) ? OPS[op] : null;
    if (!entry) return send(res, 404, { error: "unknown_op", requestId });
    if (req.method !== entry[0]) return send(res, 405, { error: "method_not_allowed", requestId }, { allow: entry[0] });
    requireSameOrigin(req);
    ctx.q = q;
    return await entry[1](ctx);
  } catch (e) {
    // The callback records its own refusals. A sign-in refused before it began (wrong site, too many) counts too.
    if ((op === "demo" && req.method === "POST") || op === "start") recordSignIn(ctx, op === "demo" ? "demo" : "oidc", "failure", e instanceof HttpError ? e.code : "error");
    if (PASSKEY_ATTEMPTS.has(op) && req.method === "POST" && !["passkeys_not_configured", "invitation_waiting"].includes(e?.code)) ctx.recordSignIn("failure", e instanceof HttpError ? e.reason ?? e.code : "error");
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message !== e.code ? e.message : undefined, requestId }, e.status === 429 ? { "retry-after": String(e.retryAfter ?? 60) } : {});
    log("error", "auth endpoint failed", { requestId, error: e });
    return send(res, e?.status === 503 ? 503 : 500, { error: e?.status === 503 ? "service_unavailable" : "internal_error", requestId });
  }
}
