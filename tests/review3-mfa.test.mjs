// Regression tests for the third independent review (passkeys and strong MFA). Each one failed against the code as
// reviewed. Checks over HTTP run only when DATABASE_URL is set.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { Browser, freePort, startApp } from "./helpers/app.mjs";
import { Authenticator } from "./helpers/authenticator.mjs";

for (const k of Object.keys(process.env)) if (/^LT_(OIDC|WEBAUTHN|PASSKEY)_/.test(k)) delete process.env[k];
process.env.LT_MASTER_KEY ||= "k".repeat(40); process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
delete process.env.VERCEL; delete process.env.VERCEL_ENV;
const M = await import("../server/mfa.js"); const P = await import("../server/passkeys.js"); const S = await import("../server/session.js");
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }

await t("Sessions: a passkey session ends when passkeys are switched off or the institution moves to SSO", () => {
  const s = { tenant: "real-bank", role: "underwriter", isDemo: false, authMethod: "passkey", strongMfa: true }; const cfg = { demoMode: false };
  assert.equal(S.sessionAllowed(s, cfg), false, "passkeys are not set up"); Object.assign(process.env, { LT_WEBAUTHN_RP_ID: "localhost", LT_WEBAUTHN_ORIGIN: "http://localhost:3000" });
  assert.equal(S.sessionAllowed(s, cfg), true); process.env.LT_OIDC_GROUP_MAP = JSON.stringify({ "00g1": { tenant: "real-bank", role: "underwriter" } });
  assert.equal(S.sessionAllowed(s, cfg), false, "the institution uses SSO"); process.env.LT_PASSKEY_TENANTS = "real-bank"; assert.equal(S.sessionAllowed(s, cfg), true);
  delete process.env.LT_OIDC_GROUP_MAP; delete process.env.LT_PASSKEY_TENANTS;
});
await t("SSO claims: hwk counts as phishing-resistant only next to a value that says how the key was used", () => {
  const ok = (LT_OIDC_STRONG_AMR, more = {}) => M.strongMfaSettings({ LT_OIDC_STRONG_AMR, ...more }).configured;
  for (const x of ["hwk", "hwk+mfa", "HWK+mfa", "hwk+swk+mfa", "fido+mfa,hwk+mfa"]) assert.equal(ok(x), false, x);
  for (const x of ["fido+mfa,hwk+ngcmfa+mfa", "hwk+rsa+mfa", "fido+mfa"]) assert.equal(ok(x), true, x); assert.equal(ok("hwk+mfa", { LT_OIDC_STRONG_ACR: "phr" }), true);
});
if (!process.env.DATABASE_URL) console.log("SKIP  checks over HTTP (DATABASE_URL is not set)");
else {
  const { ownerClient } = await import("../server/db.js"); const { setAccess } = await import("../server/signin/reviews.js");
  const port = await freePort(); const origin = `http://localhost:${port}`; Object.assign(process.env, { LT_WEBAUTHN_RP_ID: "localhost", LT_WEBAUTHN_ORIGIN: origin });
  const app = await startApp({}, port); const db = await ownerClient(); const T = "st_r3_" + randomUUID().slice(0, 8); await db.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'third review')", [T]);
  const calm = async () => { await db.query("DELETE FROM lt.rate_limits WHERE bucket LIKE 'auth-%'"); await db.query("TRUNCATE lt.passkey_throttle"); };
  const operator = { tenant: T, user: "operator", userName: "Operator", role: "operator", isDemo: false };
  const invite = async (what) => (await P.createInvitation(operator, what, { settings: P.passkeySettings() })).link.split("token=")[1];
  const enroll = async (token) => { const b = new Browser(app); const key = new Authenticator(origin); const o = await b.post("passkey-invitation", { token }); assert.equal(o.status, 200, o.text); const r = await b.post("passkey-enroll", { token, label: "k", response: key.create(o.body.options) }); assert.equal(r.status, 200, r.text); return key; };
  const signIn = async (key) => { await calm(); const b = new Browser(app); const o = await b.post("passkey-options"); b.last = await b.post("passkey-signin", { response: key.get(o.body.options) }); return b; };
  const person = async (name, role) => { const b = await signIn(await enroll(await invite({ name, role }))); assert.equal(b.last.status, 200, b.last.text); return b; };
  /** Sends the headers now and the body later. */
  const held = async (b, op) => {
    let answer; const done = new Promise((ok) => { answer = ok; });
    const q = request({ host: "localhost", port, method: "POST", path: "/api/auth?op=" + op, headers: { origin, "x-lt-request": "1", "content-type": "application/json", cookie: [...b.jar].map((x) => x.join("=")).join("; "), "transfer-encoding": "chunked" } },
      (r) => { let text = ""; r.on("data", (d) => { text += d; }); r.on("end", () => answer({ status: r.statusCode, body: JSON.parse(text) })); });
    q.flushHeaders(); await new Promise((ok) => setTimeout(ok, 500)); return (body) => { q.end(JSON.stringify(body)); return done; };
  };
  try {
    await calm(); const admin = await person("Admin One", "system_admin"); const officer = await person("Officer Two", "compliance_officer"); const user = await person("Person Three", "underwriter");
    const removeAccess = async (b) => setAccess({ ...(await officer.me()), familyId: null }, { user: (await b.me()).user, action: "removed", note: "left the company", requestId: "review3" });
    await t("Passkeys: a request held open across a recovery cannot add a passkey afterwards", async () => {
      const o = await user.post("passkey-add-options"); const thief = new Authenticator(origin); const finish = await held(user, "passkey-add");
      await enroll(await invite({ userId: (await user.me()).user })); assert.equal(await user.me(), null);
      const r = await finish({ label: "k", response: thief.create(o.body.options) }); assert.equal(r.status, 401, JSON.stringify(r.body)); assert.equal((await signIn(thief)).last.status, 401);
    });
    await t("Passkeys: an invitation held open by an administrator is refused once their access is removed", async () => {
      await admin.post("elevate", { reason: "Inviting people in the review tests" }); const { user: id } = await admin.me(); const finish = await held(admin, "passkey-invite");
      await removeAccess(admin); const r = await finish({ name: "Ghost Person", role: "underwriter" }); assert.equal(r.status, 401, JSON.stringify(r.body));
      // the database refuses it too
      await db.query("BEGIN"); await db.query("SELECT set_config('lt.tenant_id', $1, true)", [T]); const who = (await db.query("SELECT user_id FROM lt.passkey_users WHERE user_name = 'Person Three'")).rows[0].user_id;
      await assert.rejects(db.query("INSERT INTO lt.passkey_invitations (tenant_id, user_id, token_hash, kind, created_by) VALUES ($1, $2, $3, 'first', $4)", [T, who, "a".repeat(64), id]), (e) => e.code === "LT001"); await db.query("ROLLBACK");
    });
  } finally { await db.query("ROLLBACK").catch(() => {}); await db.end(); await app.stop(); }
}

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg.slice(0, 300)}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} third-review tests passed`);
process.exit(fail ? 1 : 0);
