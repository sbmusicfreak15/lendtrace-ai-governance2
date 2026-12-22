// Passkey (WebAuthn) sign-in for institutions without single sign-on. The protocol is verified by
// @simplewebauthn/server; this file decides who may enrol, keeps challenges single-use and stores public keys.
//
//   * A person exists only because an administrator of that institution invited them, with one tenant and one role.
//   * Sign-in asks for no name or email: the authenticator offers the passkey, so there is nothing to guess and
//     nothing to learn about who has an account. Every refusal reads the same.
//   * User verification (PIN, fingerprint or face on the device) is required every time, so a passkey is two factors.
//   * An invitation into a privileged role works only after a second person has confirmed it.
//   * There is no password, SMS or email code, and no self-service recovery: an administrator invites the person again.
//   * Every attempt goes to sign-in monitoring, and access removed in an access review stops passkeys and invitations too.
//   * The expected origin and RP ID come from LT_WEBAUTHN_ORIGIN and LT_WEBAUTHN_RP_ID, never from a request.
// See docs/MFA.md and db/migrations/009_mfa.sql.
import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { setTenant, withRole, withTenant } from "./db.js";
import { HttpError, clientIp, readRawBody, requireJsonContentType, send, strictJsonParse } from "./http.js";
import { deriveKey, safeEqualString, sha256Hex } from "./keys.js";
import { log } from "./log.js";
import { passkeySettings, passkeyTenantAllowed } from "./passkeySettings.js";
import {
  clearCookie, clientLabel, createSession, newToken, optionalSession, readCookie, recordAdminAudit, requireAdminPermission, requirePermission, requireSession, revokeSession, setCookie, setSessionCookie,
} from "./session.js";
import { asRefusal } from "./signin/reviews.js";
import { rateLimit } from "./store.js";
import * as domain from "./generated/domain.mjs";

export { passkeySettings, passkeyTenantAllowed };
export const CHALLENGE_COOKIE = "lt_pk";     // ties a challenge to the browser that asked for it
export const DEVICE_COOKIE = "lt_device";    // this browser has signed in with a passkey before (no identity in it)
export const INVITE_MINUTES = 60;
export const CONFIRM_HOURS = 24;              // a second person has this long to confirm a privileged invitation
export const FRESH_MINUTES = 10;             // adding or removing a passkey needs a sign-in this recent
export const MAX_PASSKEYS = 10;
const CEREMONY_MS = 5 * 60_000;
const ALGORITHMS = [-8, -7, -257];           // Ed25519, ES256, RS256
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const B64U = /^[A-Za-z0-9_-]+$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

// ---------------------------------------------------------------- settings (server/passkeySettings.js)

function settings() {
  const s = passkeySettings();
  if (!s.configured) throw new HttpError(404, "passkeys_not_configured", "Passkey sign-in is not set up on this site.");
  return s;
}

// ---------------------------------------------------------------- failed attempts

const mac = (purpose, value) => createHmac("sha256", deriveKey(purpose)).update(value);

/** The address, or the /64 network for IPv6, where one person controls every address in it. */
export function networkOf(ip) {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split("::");
  const h = head ? head.split(":") : []; const t = tail ? tail.split(":") : [];
  return [...h, ...(tail === undefined ? [] : Array(8 - h.length - t.length).fill("0")), ...t].slice(0, 4).join(":") + "::/64";
}
export function deviceCookieValue(nonce = randomBytes(18).toString("base64url")) { return `${nonce}.${mac("passkey-device-cookie", nonce).digest("base64url")}`; }
export function deviceOf(value) {
  const [nonce, sig, extra] = String(value ?? "").split(".");
  return nonce && sig && extra === undefined && B64U.test(nonce) && safeEqualString(`${nonce}.${sig}`, deviceCookieValue(nonce)) ? nonce : null;
}
/**
 * Whose failures count together: this browser if it has signed in here before, otherwise its network address. Not the
 * person or passkey, so nobody can lock out somebody else, and a busy office network does not lock out its regulars.
 */
function client(req) {
  const device = deviceOf(readCookie(req, DEVICE_COOKIE));
  return { device, bucket: mac("passkey-throttle", device ? "device|" + device : "network|" + networkOf(clientIp(req))).digest("hex") };
}
/** Seconds to wait after this many failures in a row: none for the first four, then 30 s doubling to 15 minutes. */
export const delayFor = (failures) => (failures < 5 ? 0 : Math.min(900, 30 * 2 ** (failures - 5)));

const inBucket = (bucket, fn) => withRole("auth", async (c) => { await c.query("SELECT set_config('lt.throttle_bucket', $1, true)", [bucket]); return fn(c); });
async function requireNotBlocked(who) {
  const r = await inBucket(who.bucket, async (c) => (await c.query("SELECT ceil(extract(epoch FROM blocked_until - now()))::int AS wait FROM lt.passkey_throttle WHERE bucket = $1 AND blocked_until > now()", [who.bucket])).rows[0]);
  if (!r) return;
  const e = new HttpError(429, "too_many_failures", `Too many attempts did not work. Wait ${r.wait < 90 ? r.wait + " seconds" : Math.ceil(r.wait / 60) + " minutes"} and try again.`);
  e.retryAfter = r.wait; throw e;
}
async function countFailure(who) {
  await inBucket(who.bucket, async (c) => {
    const n = (await c.query(`INSERT INTO lt.passkey_throttle AS t (bucket, failures) VALUES ($1, 1) ON CONFLICT (bucket) DO UPDATE
      SET failures = CASE WHEN t.last_failed_at < now() - interval '1 hour' THEN 1 ELSE least(t.failures + 1, 1000) END, last_failed_at = now(), blocked_until = NULL RETURNING failures`, [who.bucket])).rows[0].failures;
    const wait = delayFor(n);
    if (wait) await c.query("UPDATE lt.passkey_throttle SET blocked_until = now() + make_interval(secs => $2) WHERE bucket = $1", [who.bucket, wait]);
  });
}
/** Rules the database enforces (008, 009), answered in words. */
const inTenant = (tenant, fn) => withTenant("auth", tenant, fn).catch((e) => { throw asRefusal(e); });
const clearFailures = (who) => inBucket(who.bucket, (c) => c.query("DELETE FROM lt.passkey_throttle WHERE bucket = $1", [who.bucket]));
async function limit(who, op, n) {
  if (!(await rateLimit(`auth-passkey-${op}:${who.bucket}`, n, 60))) throw new HttpError(429, "rate_limited", "Too many attempts. Wait a minute and try again.");
}

// ---------------------------------------------------------------- challenges

async function body(req) {
  requireJsonContentType(req);
  const b = strictJsonParse(await readRawBody(req, 16 * 1024));
  if (Array.isArray(b)) throw new HttpError(400, "invalid_request");
  return b;
}
function browserToken(req, res) {
  let t = readCookie(req, CHALLENGE_COOKIE);
  if (!TOKEN_RE.test(t ?? "")) t = newToken();
  setCookie(req, res, CHALLENGE_COOKIE, t, CEREMONY_MS / 1000);
  return t;
}
/** Random challenge bytes, stored as a hash with the browser and, for enrolment, the invitation or session. */
async function newChallenge(purpose, browser, subject = null) {
  const challenge = randomBytes(32);
  await withRole("auth", (c) => c.query("INSERT INTO lt.webauthn_challenges (challenge_hash, browser_hash, purpose, subject_hash) VALUES ($1,$2,$3,$4)",
    [sha256Hex(challenge.toString("base64url")), sha256Hex(browser), purpose, subject && sha256Hex(subject)]));
  return challenge;
}
/** Uses up the challenge named in the browser's answer. Returns it, or throws if it is unknown, used, old or not this browser's. */
async function takeChallenge(req, response, purpose, subject = null) {
  const expired = new HttpError(400, "passkey_expired", "That attempt was already used or took longer than 5 minutes. Start again.");
  const browser = readCookie(req, CHALLENGE_COOKIE);
  let challenge = null;
  try { challenge = JSON.parse(Buffer.from(String(response?.response?.clientDataJSON), "base64url").toString("utf8")).challenge; } catch { /* refused below */ }
  if (typeof challenge !== "string" || challenge.length > 200 || !browser) throw expired;
  const row = await withRole("auth", async (c) => {
    await c.query("SELECT set_config('lt.challenge_hash', $1, true)", [sha256Hex(challenge)]);
    return (await c.query("DELETE FROM lt.webauthn_challenges WHERE challenge_hash = $1 RETURNING browser_hash, purpose, subject_hash, expires_at > now() AS live", [sha256Hex(challenge)])).rows[0];
  });
  if (!row?.live || row.purpose !== purpose || row.browser_hash !== sha256Hex(browser) || row.subject_hash !== (subject && sha256Hex(subject))) throw expired;
  return challenge;
}
/** A short, safe name for why the library refused an answer. Its messages can quote the answer, so they are not logged. */
export function failureCode(e) {
  const m = String(e?.message ?? "");
  return /origin/i.test(m) ? "wrong_origin" : /RP ID/i.test(m) ? "wrong_rp_id" : /could not be verified|User verification/i.test(m) ? "user_not_verified" : /not present/i.test(m) ? "user_not_present" : /challenge/i.test(m) ? "wrong_challenge" : /type/i.test(m) ? "wrong_type" : "invalid_answer";
}

// ---------------------------------------------------------------- sign-in

async function signInOptions({ req, res, requestId }) {
  const s = settings(); const who = client(req);
  await limit(who, "options", 30); await requireNotBlocked(who); await body(req);
  const { generateAuthenticationOptions } = await import("@simplewebauthn/server");
  const options = await generateAuthenticationOptions({ rpID: s.rpId, challenge: await newChallenge("signin", browserToken(req, res)), userVerification: "required", timeout: CEREMONY_MS, allowCredentials: [] });
  return send(res, 200, { requestId, options });
}

const REFUSED = "This passkey was not accepted. If it was removed, or you lost access, ask your administrator for a new invitation.";

async function signIn({ req, res, requestId, attempt, recordSignIn }) {
  const s = settings(); const who = client(req);
  await limit(who, "signin", 30); await requireNotBlocked(who);
  const { response } = await body(req);
  const challenge = await takeChallenge(req, response, "signin");
  clearCookie(req, res, CHALLENGE_COOKIE);
  const refuse = async (reason) => { // the reason goes to the log only; the person always sees the same text
    await countFailure(who);
    log("warn", "passkey sign-in refused", { requestId, reason });
    throw Object.assign(new HttpError(401, "passkey_refused", REFUSED), { reason }); // api/auth.js records it with this reason
  };
  const id = response?.id;
  if (typeof id !== "string" || id.length > 1400 || !B64U.test(id)) return refuse("invalid_answer");
  const found = await withRole("auth", async (c) => {
    await c.query("SELECT set_config('lt.credential_id', $1, true)", [id]);
    const cred = (await c.query("SELECT id, tenant_id, user_id, credential_id, public_key, transports FROM lt.passkey_credentials WHERE credential_id = $1", [id])).rows[0];
    if (!cred) return null;
    await setTenant(c, cred.tenant_id);
    const person = (await c.query("SELECT user_id, user_name, role, user_handle FROM lt.passkey_users WHERE user_id = $1", [cred.user_id])).rows[0];
    return person ? { cred, person } : null;
  });
  if (!found) return refuse("unknown_or_removed");
  const { cred, person } = found; const tenant = cred.tenant_id;
  attempt.tenant = tenant; attempt.account = person.user_id; // kept as a keyed hash only: nothing is proved yet
  if (!passkeyTenantAllowed(tenant)) return refuse("institution_uses_sso");
  if (response.response?.userHandle !== person.user_handle) return refuse("wrong_person");
  const { verifyAuthenticationResponse } = await import("@simplewebauthn/server");
  let v;
  try {
    // counter: 0 here, because the library compares it before it checks the signature. The real comparison is below,
    // on a counter whose signature has been verified, and in one statement so two answers cannot both pass.
    v = await verifyAuthenticationResponse({ response, expectedChallenge: challenge, expectedOrigin: s.origin, expectedRPID: s.rpId, requireUserVerification: true,
      credential: { id: cred.credential_id, publicKey: new Uint8Array(cred.public_key), counter: 0, transports: cred.transports } });
  } catch (e) { return refuse(failureCode(e)); }
  if (!v.verified) return refuse("bad_signature");
  attempt.user = person.user_id;
  const { newCounter, credentialBackedUp } = v.authenticationInfo;
  const actor = { tenant, user: person.user_id, userName: person.user_name, role: person.role, isDemo: false };
  const advanced = await withTenant("auth", tenant, async (c) => {
    const n = (await c.query("UPDATE lt.passkey_credentials SET sign_count = $2, backed_up = $3, last_used_at = now() WHERE id = $1 AND removed_at IS NULL AND ($2 > sign_count OR (sign_count = 0 AND $2 = 0))", [cred.id, newCounter, credentialBackedUp])).rowCount;
    // A correct signature with a counter that went backwards can mean the key was copied: tell the administrators.
    if (!n) await recordAdminAudit(c, actor, { action: "passkey.sign_in", target: cred.id, outcome: "refused", detail: { code: "counter_went_back" }, requestId });
    return n === 1;
  });
  if (!advanced) return refuse("counter_went_back");
  const { token, session } = await createSession({ tenant, role: person.role, user: person.user_id, userName: person.user_name, isDemo: false, authMethod: "passkey", strongMfa: true, amr: ["webauthn", "user_verified"], label: clientLabel(req) },
    { replaces: await optionalSession(req) }).catch((e) => { throw asRefusal(e); }); // access_removed: the key was right, but their access is gone
  // A recovery may have replaced this passkey between the check and now. (Removed access is refused by the database.)
  const still = await withTenant("auth", tenant, async (c) => (await c.query("SELECT 1 FROM lt.passkey_credentials WHERE id = $1 AND removed_at IS NULL", [cred.id])).rowCount || (await revokeSession(c, session.sessionId, "revoked_by_admin"), 0));
  if (!still) return refuse("unknown_or_removed");
  setSessionCookie(req, res, token, session);
  if (who.device) await clearFailures(who); else setCookie(req, res, DEVICE_COOKIE, deviceCookieValue(), 180 * 86400);
  recordSignIn("success", "ok");
  log("info", "passkey sign-in", { requestId, tenant, role: person.role });
  const { familyId: _f, ...pub } = session;
  return send(res, 200, { requestId, session: pub });
}

// ---------------------------------------------------------------- creating a passkey

const institution = (tenant) => domain.INSTITUTIONS.find((i) => i.id === tenant)?.name ?? tenant;
const cleanLabel = (v, req) => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) : "") || clientLabel(req);

async function creationOptions(s, { person, existing, challenge }) {
  const { generateRegistrationOptions } = await import("@simplewebauthn/server");
  return generateRegistrationOptions({
    rpName: "LendTrace", rpID: s.rpId, userName: `${person.user_name} (${institution(person.tenant_id)})`, userDisplayName: person.user_name, userID: new Uint8Array(Buffer.from(person.user_handle, "base64url")),
    challenge, timeout: CEREMONY_MS, attestationType: "none", supportedAlgorithmIDs: ALGORITHMS,
    excludeCredentials: existing.map((x) => ({ id: x.credential_id, transports: x.transports })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
}
async function verifyCreation(s, response, challenge, requestId) {
  const { verifyRegistrationResponse } = await import("@simplewebauthn/server");
  let v = null; let reason = "invalid_answer";
  try { v = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: s.origin, expectedRPID: s.rpId, requireUserVerification: true, supportedAlgorithmIDs: ALGORITHMS }); }
  catch (e) { reason = failureCode(e); }
  if (v?.verified) return v.registrationInfo;
  log("warn", "passkey not created", { requestId, reason });
  throw new HttpError(400, "passkey_not_created", reason === "user_not_verified" ? "Your device did not confirm it was you with a PIN, fingerprint or face, so the passkey was not saved. Set one up on the device and try again."
    : "The new passkey could not be verified, so it was not saved. Try again.");
}
async function saveCredential(c, tenant, userId, info, response, label) {
  const { credential, credentialDeviceType, credentialBackedUp } = info;
  const known = ["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"];
  const transports = Array.isArray(response.response?.transports) ? response.response.transports.filter((t) => known.includes(t)).slice(0, 7) : [];
  const r = await c.query(`INSERT INTO lt.passkey_credentials (tenant_id, user_id, credential_id, public_key, sign_count, transports, device_type, backed_up, label)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (credential_id) DO NOTHING RETURNING id`, [tenant, userId, credential.id, Buffer.from(credential.publicKey), credential.counter, transports, credentialDeviceType, credentialBackedUp, label]);
  if (!r.rowCount) throw new HttpError(409, "passkey_exists", "That passkey is already registered. Use another device or security key.");
  return r.rows[0].id;
}

/** The open invitation this token belongs to, with its person. Only its own hash can find it. */
async function findInvitation(token) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  return withRole("auth", async (c) => {
    await c.query("SELECT set_config('lt.invitation_hash', $1, true)", [sha256Hex(token)]);
    const inv = (await c.query("SELECT id, tenant_id, user_id, kind, created_by, expires_at, needs_confirmation AND confirmed_at IS NULL AS waiting FROM lt.passkey_invitations")).rows[0];
    if (!inv) return null;
    await setTenant(c, inv.tenant_id);
    const person = (await c.query("SELECT user_id, tenant_id, user_name, role, user_handle FROM lt.passkey_users WHERE user_id = $1", [inv.user_id])).rows[0];
    if (!person || !passkeyTenantAllowed(inv.tenant_id)) return null;
    const existing = (await c.query("SELECT credential_id, transports FROM lt.passkey_credentials WHERE user_id = $1 AND removed_at IS NULL", [inv.user_id])).rows;
    return { inv, person, existing };
  });
}
async function requireInvitation(who, token) {
  const f = await findInvitation(token);
  if (f?.inv.waiting) throw new HttpError(409, "invitation_waiting", "This invitation is waiting for a second person at your institution to confirm it. Open the link again after that.");
  if (f) return f;
  await countFailure(who);
  throw new HttpError(404, "invitation_invalid", `This invitation does not work. It may have been used already, cancelled, or be older than ${INVITE_MINUTES} minutes. Ask your administrator for a new one.`);
}

async function invitation({ req, res, requestId }) {
  const s = settings(); const who = client(req);
  await limit(who, "invitation", 20); await requireNotBlocked(who);
  const { inv, person, existing } = await requireInvitation(who, (await body(req)).token);
  // A recovery replaces every passkey, so the person may enrol a device that is already registered to them.
  const options = await creationOptions(s, { person, existing: inv.kind === "recovery" ? [] : existing, challenge: await newChallenge("enroll", browserToken(req, res), "invitation|" + inv.id) });
  return send(res, 200, { requestId, person: { name: person.user_name, role: person.role, tenant: person.tenant_id, institution: institution(person.tenant_id) }, kind: inv.kind, expiresAt: inv.expires_at, options });
}

async function enroll({ req, res, requestId }) {
  const s = settings(); const who = client(req);
  await limit(who, "enroll", 20); await requireNotBlocked(who);
  const b = await body(req);
  const { inv, person } = await requireInvitation(who, b.token);
  const challenge = await takeChallenge(req, b.response, "enroll", "invitation|" + inv.id);
  const info = await verifyCreation(s, b.response, challenge, requestId);
  const actor = { tenant: inv.tenant_id, user: person.user_id, userName: person.user_name, role: person.role, isDemo: false };
  await inTenant(inv.tenant_id, async (c) => {
    await c.query("SELECT lt.lock_person($1)", [person.user_id]); // the same lock as removing someone's access
    // Uses the invitation first: of two simultaneous attempts, one waits here and then finds it used.
    const used = await c.query("UPDATE lt.passkey_invitations SET used_at = now() WHERE id = $1 AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > now()", [inv.id]);
    if (!used.rowCount) throw new HttpError(404, "invitation_invalid", "This invitation was used or cancelled in the meantime. Ask your administrator for a new one.");
    let replaced = 0;
    if (inv.kind === "recovery") {
      replaced = (await c.query("UPDATE lt.passkey_credentials SET removed_at = now(), removed_reason = 'recovery' WHERE user_id = $1 AND removed_at IS NULL", [person.user_id])).rowCount;
      await c.query("UPDATE lt.auth_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_admin' WHERE user_id = $1 AND revoked_at IS NULL", [person.user_id]);
    }
    const id = await saveCredential(c, inv.tenant_id, person.user_id, info, b.response, cleanLabel(b.label, req));
    await recordAdminAudit(c, actor, { action: "passkey.enrolled", target: id, detail: { kind: inv.kind, invitation: inv.id, replaced, device: info.credentialDeviceType }, requestId });
  });
  clearCookie(req, res, CHALLENGE_COOKIE);
  return send(res, 200, { requestId, enrolled: true });
}

// ---------------------------------------------------------------- my passkeys

/**
 * Inside a transaction, before changing passkeys or invitations: is the caller's session still live? A request can wait
 * for its body while access is removed or a recovery runs. Takes the same lock as those, so one of the two sees the other.
 */
async function requireStillLive(c, s, ...others) {
  if (!s.sessionId) return; // the operator's command
  for (const u of [...new Set([s.user, ...others])].sort()) await c.query("SELECT lt.lock_person($1)", [u]); // sorted: no deadlock
  if (!(await c.query("SELECT 1 FROM lt.auth_sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()", [s.sessionId])).rowCount) throw new HttpError(401, "authentication_required", "This session has ended. Sign in again.");
}
async function passkeySession(req) {
  const s = await requireSession(req);
  if (s.authMethod !== "passkey") throw new HttpError(403, "not_a_passkey_account", s.isDemo ? "Demo people have no passkeys." : "You sign in with your organization's account, so passkeys are managed there.");
  return s;
}
const freshUntil = (s) => Date.parse(s.authTime) + FRESH_MINUTES * 60_000;
function requireFresh(s) {
  if (freshUntil(s) < Date.now()) throw new HttpError(403, "sign_in_again", `To add or remove a passkey, sign in again first. It is allowed for ${FRESH_MINUTES} minutes after you sign in.`);
}
const myPasskeys = (c, user) => c.query("SELECT id, credential_id, transports, device_type, backed_up, label, created_at, last_used_at FROM lt.passkey_credentials WHERE user_id = $1 AND removed_at IS NULL ORDER BY created_at", [user]).then((r) => r.rows);

async function mine({ req, res, requestId }) {
  const s = await passkeySession(req);
  const rows = await withTenant("auth", s.tenant, (c) => myPasskeys(c, s.user));
  return send(res, 200, { requestId, changesUntil: new Date(freshUntil(s)).toISOString(), max: MAX_PASSKEYS,
    passkeys: rows.map((r) => ({ id: r.id, label: r.label, synced: r.device_type === "multiDevice", createdAt: r.created_at, lastUsedAt: r.last_used_at })) });
}
async function addOptions({ req, res, requestId }) {
  const st = settings(); const s = await passkeySession(req); requireFresh(s); await limit(client(req), "add", 20); await body(req);
  const { person, existing } = await withTenant("auth", s.tenant, async (c) => ({
    person: (await c.query("SELECT user_id, tenant_id, user_name, role, user_handle FROM lt.passkey_users WHERE user_id = $1", [s.user])).rows[0], existing: await myPasskeys(c, s.user) }));
  if (!person) throw new HttpError(401, "authentication_required", "Sign in again.");
  if (existing.length >= MAX_PASSKEYS) throw new HttpError(409, "too_many_passkeys", `You can have ${MAX_PASSKEYS} passkeys. Remove one first.`);
  return send(res, 200, { requestId, options: await creationOptions(st, { person, existing, challenge: await newChallenge("add", browserToken(req, res), "session|" + s.sessionId) }) });
}
async function add({ req, res, requestId }) {
  const st = settings(); const s = await passkeySession(req); requireFresh(s); await limit(client(req), "add", 20);
  const b = await body(req);
  const info = await verifyCreation(st, b.response, await takeChallenge(req, b.response, "add", "session|" + s.sessionId), requestId);
  await inTenant(s.tenant, async (c) => {
    await requireStillLive(c, s);
    if ((await myPasskeys(c, s.user)).length >= MAX_PASSKEYS) throw new HttpError(409, "too_many_passkeys", `You can have ${MAX_PASSKEYS} passkeys. Remove one first.`);
    const id = await saveCredential(c, s.tenant, s.user, info, b.response, cleanLabel(b.label, req));
    await recordAdminAudit(c, s, { action: "passkey.added", target: id, detail: { device: info.credentialDeviceType }, requestId });
  });
  clearCookie(req, res, CHALLENGE_COOKIE);
  return send(res, 200, { requestId, added: true });
}
async function remove({ req, res, requestId }) {
  const s = await passkeySession(req); requireFresh(s); await limit(client(req), "remove", 20);
  const { id } = await body(req);
  if (typeof id !== "string" || !UUID.test(id)) throw new HttpError(400, "invalid_request");
  const ended = await withTenant("auth", s.tenant, async (c) => {
    await requireStillLive(c, s);
    await c.query("SELECT 1 FROM lt.passkey_credentials WHERE user_id = $1 AND removed_at IS NULL FOR UPDATE", [s.user]); // two removals at once must not leave none
    const rows = await myPasskeys(c, s.user);
    if (!rows.some((r) => r.id === id)) throw new HttpError(404, "not_found", "You have no such passkey.");
    if (rows.length < 2) throw new HttpError(409, "last_passkey", "This is your only passkey. Add another before you remove it, or ask an administrator to invite you again.");
    await c.query("UPDATE lt.passkey_credentials SET removed_at = now(), removed_reason = 'removed_by_user' WHERE id = $1", [id]);
    await recordAdminAudit(c, s, { action: "passkey.removed", target: id, requestId });
    // The device may be lost with a session still open on it.
    return (await c.query("UPDATE lt.auth_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_user' WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL", [s.user, s.sessionId])).rowCount;
  });
  return send(res, 200, { requestId, removed: true, otherSessionsEnded: ended });
}

// ---------------------------------------------------------------- administrators

/** The caller holds perm with administrator access on, is a real person, and their institution may use passkeys. */
async function requireManager(req, perm, action, target, requestId) {
  const s = await requireSession(req);
  await requireAdminPermission(s, perm, { action, target, requestId });
  const p = s.isDemo ? ["demo_not_allowed", "Demo people cannot invite or manage real people. This works for people who signed in with a passkey or their organization's account."]
    : passkeyTenantAllowed(s.tenant) ? null : ["institution_uses_sso", "This institution signs in through its identity provider, so people are managed there."];
  if (!p) return s;
  await withTenant("auth", s.tenant, (c) => recordAdminAudit(c, s, { action, target, outcome: "refused", detail: { code: p[0] }, requestId }));
  throw new HttpError(403, ...p);
}

/**
 * Creates (or, with userId, repeats) an invitation and returns the link once. Also used by scripts/passkey-invite.mjs
 * for an institution's first administrator. actor: a session, or the operator.
 */
export async function createInvitation(actor, { name, role, userId }, { settings: s = settings(), requestId = null } = {}) {
  const token = newToken();
  const out = await inTenant(actor.tenant, async (c) => {
    let person; let kind = "first";
    if (userId !== undefined) {
      if (typeof userId !== "string" || !/^PK-[0-9A-F]{20}$/.test(userId)) throw new HttpError(400, "invalid_request", "Choose a person from the list.");
      if (userId === actor.user) throw new HttpError(403, "own_account", "You cannot invite yourself again. Ask another administrator.");
      await requireStillLive(c, actor, userId);
      person = (await c.query("SELECT user_id, user_name, role FROM lt.passkey_users WHERE user_id = $1", [userId])).rows[0];
      if (!person) throw new HttpError(404, "not_found", "No such person at this institution.");
      await c.query("SELECT lt.lock_person($1)", [userId]);
      if ((await c.query("SELECT 1 FROM lt.passkey_credentials WHERE user_id = $1 LIMIT 1", [userId])).rowCount) kind = "recovery";
      await c.query("UPDATE lt.passkey_invitations SET cancelled_at = now() WHERE user_id = $1 AND used_at IS NULL AND cancelled_at IS NULL", [userId]);
    } else {
      const clean = typeof name === "string" ? name.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim() : "";
      if (clean.length < 2 || clean.length > 80) throw new HttpError(400, "invalid_name", "Give the person's name, 2 to 80 characters.");
      if (!domain.isRole(role)) throw new HttpError(400, "invalid_role", "Choose a role.");
      await requireStillLive(c, actor);
      person = (await c.query("INSERT INTO lt.passkey_users (user_id, tenant_id, user_name, role, user_handle, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING user_id, user_name, role",
        ["PK-" + randomBytes(10).toString("hex").toUpperCase(), actor.tenant, clean, role, newToken(), actor.user])).rows[0];
    }
    const inv = (await c.query("INSERT INTO lt.passkey_invitations (tenant_id, user_id, token_hash, kind, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, expires_at, needs_confirmation", [actor.tenant, person.user_id, sha256Hex(token), kind, actor.user])).rows[0];
    await recordAdminAudit(c, actor, { action: "passkey.invite", target: person.user_id, detail: { role: person.role, kind, invitation: inv.id, needsConfirmation: inv.needs_confirmation }, requestId });
    return { invitationId: inv.id, userId: person.user_id, name: person.user_name, role: person.role, kind, expiresAt: inv.expires_at, needsConfirmation: inv.needs_confirmation };
  });
  // After the #, so the token is never sent to a server in an address, a log or a Referer header.
  return { ...out, link: `${s.origin}/#/join?token=${token}` };
}

async function invite({ req, res, requestId }) {
  const s = settings(); const b = await body(req); // first, so the checks below are current when it is used
  const a = await requireManager(req, "manage_passkeys", "passkey.invite", null, requestId);
  await limit(client(req), "invite", 20);
  return send(res, 200, { requestId, invitation: await createInvitation(a, b.userId !== undefined ? { userId: b.userId } : { name: b.name, role: b.role }, { settings: s, requestId }) });
}
/** The second person's part: the link given to the inviter starts to work now, for an hour. */
async function confirmInvite({ req, res, requestId }) {
  const { invitationId } = await body(req); const target = typeof invitationId === "string" && UUID.test(invitationId) ? invitationId : null;
  const a = await requireManager(req, "review_access", "passkey.confirm", target, requestId);
  if (!target) throw new HttpError(400, "invalid_request");
  const expiresAt = await inTenant(a.tenant, async (c) => {
    await requireStillLive(c, a);
    const i = (await c.query("SELECT i.user_id, i.created_by, i.kind, u.role FROM lt.passkey_invitations i JOIN lt.passkey_users u USING (tenant_id, user_id) WHERE i.id = $1 AND i.needs_confirmation AND i.confirmed_at IS NULL AND i.used_at IS NULL AND i.cancelled_at IS NULL AND i.expires_at > now()", [target])).rows[0];
    if (!i) throw new HttpError(404, "not_found", "That invitation is not waiting for confirmation.");
    if ([i.created_by, i.user_id].includes(a.user)) { // also a constraint in the database
      await recordAdminAudit(c, a, { action: "passkey.confirm", target, outcome: "refused", detail: { code: "second_person_needed" }, requestId });
      return null;
    }
    const r = (await c.query(`UPDATE lt.passkey_invitations SET confirmed_at = now(), confirmed_by = $2, expires_at = now() + interval '${INVITE_MINUTES} minutes' WHERE id = $1 AND confirmed_at IS NULL AND used_at IS NULL AND cancelled_at IS NULL RETURNING expires_at`, [target, a.user])).rows[0];
    if (!r) throw new HttpError(404, "not_found", "That invitation is not waiting for confirmation.");
    await recordAdminAudit(c, a, { action: "passkey.confirm", target, detail: { person: i.user_id, role: i.role, kind: i.kind, invitedBy: i.created_by }, requestId });
    return r.expires_at;
  });
  if (!expiresAt) throw new HttpError(403, "second_person_needed", "You cannot confirm an invitation that you made or that is for you. Another person has to.");
  return send(res, 200, { requestId, confirmed: true, expiresAt });
}
async function people({ req, res, requestId }) {
  const s = await requireSession(req);
  requirePermission(s, "view_admin");
  if (s.isDemo) throw new HttpError(403, "demo_not_allowed", "Demo people cannot see or manage real people.");
  const rows = await withTenant("auth", s.tenant, async (c) => (await c.query(`SELECT u.user_id, u.user_name, u.role, u.created_at, lt.access_removed(u.user_id, false, NULL) AS removed, k.n AS passkeys, k.last_used_at,
      i.id AS invitation_id, i.expires_at, i.created_by, coalesce(p.user_name, CASE i.created_by WHEN 'operator' THEN 'The operator' ELSE i.created_by END) AS invited_by, i.needs_confirmation AND i.confirmed_at IS NULL AS waiting
    FROM lt.passkey_users u
    CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE removed_at IS NULL)::int AS n, max(last_used_at) AS last_used_at FROM lt.passkey_credentials WHERE user_id = u.user_id) k
    LEFT JOIN lt.passkey_invitations i ON i.user_id = u.user_id AND i.used_at IS NULL AND i.cancelled_at IS NULL AND i.expires_at > now()
    LEFT JOIN lt.signin_people p ON p.user_id = i.created_by
    ORDER BY removed, u.created_at DESC LIMIT 500`)).rows);
  return send(res, 200, { requestId, allowed: passkeyTenantAllowed(s.tenant), people: rows.map((r) => ({ userId: r.user_id, name: r.user_name, role: r.role, createdAt: r.created_at, removed: r.removed, passkeys: r.passkeys, lastUsedAt: r.last_used_at,
    invitation: r.invitation_id && { id: r.invitation_id, until: r.expires_at, by: r.invited_by, waiting: r.waiting, mine: r.created_by === s.user } })) });
}
/** By whoever may invite, or by the second person, who can say no instead of confirming. */
async function cancelInvite({ req, res, requestId }) {
  const { invitationId } = await body(req); const target = typeof invitationId === "string" && UUID.test(invitationId) ? invitationId : null;
  const { role } = await requireSession(req);
  const a = await requireManager(req, domain.can(role, "manage_passkeys") ? "manage_passkeys" : "review_access", "passkey.invite_cancel", target, requestId);
  if (!target) throw new HttpError(400, "invalid_request");
  await inTenant(a.tenant, async (c) => {
    await requireStillLive(c, a);
    if (!(await c.query("UPDATE lt.passkey_invitations SET cancelled_at = now() WHERE id = $1 AND used_at IS NULL AND cancelled_at IS NULL", [target])).rowCount) throw new HttpError(404, "not_found", "That invitation is no longer open.");
    await recordAdminAudit(c, a, { action: "passkey.invite_cancel", target, requestId });
  });
  return send(res, 200, { requestId, cancelled: true });
}

/** Added to the operations of /api/auth, which checks the method and the origin first. */
export const PASSKEY_OPS = {
  "passkey-options": ["POST", signInOptions], "passkey-signin": ["POST", signIn],
  "passkey-invitation": ["POST", invitation], "passkey-enroll": ["POST", enroll],
  passkeys: ["GET", mine], "passkey-add-options": ["POST", addOptions], "passkey-add": ["POST", add], "passkey-remove": ["POST", remove],
  "passkey-people": ["GET", people], "passkey-invite": ["POST", invite], "passkey-confirm": ["POST", confirmInvite], "passkey-invite-cancel": ["POST", cancelInvite],
};

/** Operations whose refusals count as sign-in attempts in monitoring. */
export const PASSKEY_ATTEMPTS = new Set(["passkey-options", "passkey-signin", "passkey-invitation", "passkey-enroll"]);

/** What the sign-in page needs to know. */
export function passkeyStatus() {
  const s = passkeySettings();
  return { configured: s.configured, problems: s.problems, origin: s.origin ?? null };
}
