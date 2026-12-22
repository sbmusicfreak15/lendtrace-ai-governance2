// Phishing-resistant MFA: the SSO claims policy (no database) and passkeys over HTTP against Postgres (skipped without
// DATABASE_URL). The same passkey flows in a real browser: tests/browser/mfa_browser.py.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { Browser, freePort, startApp } from "./helpers/app.mjs";
import { Authenticator } from "./helpers/authenticator.mjs";
import { startIdp } from "./helpers/idp.mjs";

process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789";
process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
delete process.env.VERCEL; delete process.env.VERCEL_ENV;
const M = await import("../server/mfa.js"); const O = await import("../server/oidc.js"); const P = await import("../server/passkeys.js"); const S = await import("../server/session.js");
const domain = await import("../server/generated/domain.mjs"); const { accountHash } = await import("../server/signin/monitor.js");
const R = await import("data:text/javascript;base64," + Buffer.from((await build({ entryPoints: ["src/data/accessReport.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" })).outputFiles[0].text).toString("base64"));

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.stack?.split("\n").slice(0, 4).join(" | ") ?? e.message]); } }
const now = () => Math.floor(Date.now() / 1000);
const OKTA = { LT_OIDC_STRONG_ACR: "phr,phrh", LT_OIDC_STRONG_AMR: "mfa" };
const ENTRA = { LT_OIDC_STRONG_AMR: "fido+mfa,hwk+ngcmfa+mfa" };

// ================================================================ part 1: no database
await t("Roles: every role that can approve, administer or read protected data is on the strong-MFA list, with a reason", () => {
  const sensitive = [...domain.ALL_PERMS.filter((p) => p.startsWith("approve_")), ...domain.ELEVATED_PERMS, "view_protected", "view_admin", "share_exam"];
  for (const r of domain.ROLES) {
    const needs = sensitive.filter((p) => domain.can(r.id, p));
    assert.equal(M.needsStrongMfa(r.id), needs.length > 0, `${r.id}: ${needs.join()}`);
    if (needs.length) assert.ok(domain.STRONG_MFA_ROLES[r.id].length > 20);
  }
  assert.equal(M.needsStrongMfa("constructor"), false);
});
await t("Roles: the database's list is the same as the application's", () => {
  const sql = /strong_mfa_roles\(\)[\s\S]*?ARRAY\[([^\]]+)\]/.exec(readFileSync("db/migrations/009_mfa.sql", "utf8"))[1];
  assert.deepEqual(sql.match(/[a-z_]+/g).sort(), Object.keys(domain.STRONG_MFA_ROLES).sort());
});
await t("Claims: what Okta sends for a passkey is accepted; a password, a push approval or a missing claim is refused", () => {
  const s = M.strongMfaSettings(OKTA); assert.equal(s.configured, true); const at = { auth_time: now() - 60 };
  assert.equal(M.strongMfaProblem({ acr: "phr", amr: ["mfa", "hwk"], ...at }, s), null);
  for (const c of [{ acr: "urn:okta:loa:2fa:any", amr: ["pwd", "mfa", "swk"] }, { acr: "phr", amr: ["pwd"] }, { amr: ["mfa", "hwk"] }, { acr: "phr" }, { acr: ["phr"], amr: ["mfa"] }, { acr: "phr", amr: "mfa" }, { acr: "PHR", amr: ["mfa"] }, {}])
    assert.equal(M.strongMfaProblem({ ...c, ...at }, s)?.code, "strong_mfa_required", JSON.stringify(c));
});
await t("Claims: every row of Microsoft's Entra ID table is judged correctly", () => {
  const s = M.strongMfaSettings(ENTRA); assert.equal(s.configured, true);
  const yes = { "FIDO2 key or passkey": ["fido", "mfa"], "Windows Hello for Business": ["hwk", "mfa", "ngcmfa"] };
  const no = { password: ["pwd"], push: ["rsa", "ngcmfa", "mfa"], totp: ["totp", "mfa"], oath: ["hotp", "mfa"], phone: ["swk", "rsa", "mfa"], sms: ["sms", "mfa"], call: ["tel", "mfa"], email: ["emailotp", "mfa"], pass: ["otp", "mfa"], kerberos: ["wia"], device: ["x509"], singleCba: ["x509", "mfa", "rsa"], "fido without mfa": ["fido"], "older tokens": ["pwd", "mfa"] };
  for (const [k, amr] of Object.entries(yes)) assert.equal(M.strongMfaProblem({ amr, auth_time: now() }, s), null, k);
  for (const [k, amr] of Object.entries(no)) assert.equal(M.strongMfaProblem({ amr, auth_time: now() }, s)?.code, "strong_mfa_required", k);
  // Smart cards (multifactor certificate sign-in) only when the institution adds them.
  assert.ok(M.strongMfaProblem({ amr: ["hwk", "mfa", "rsa"], auth_time: now() }, s)); assert.equal(M.strongMfaProblem({ amr: ["hwk", "mfa", "rsa"], auth_time: now() }, M.strongMfaSettings({ LT_OIDC_STRONG_AMR: "hwk+rsa+mfa" })), null);
});
await t("Claims: Auth0's amr of only mfa cannot be configured as proof", () => {
  const s = M.strongMfaSettings({ LT_OIDC_STRONG_AMR: "mfa" }); assert.equal(s.configured, false); assert.equal(s.problems.length, 1);
  assert.equal(M.strongMfaProblem({ amr: ["mfa"], auth_time: now() }, s).code, "strong_mfa_not_configured");
});
await t("Claims: the sign-in must be recent, by auth_time itself", () => {
  const s = M.strongMfaSettings(OKTA); const c = { acr: "phr", amr: ["mfa"] };
  assert.equal(M.strongMfaProblem({ ...c, auth_time: now() - 3500 }, s), null); assert.equal(M.strongMfaProblem({ ...c, auth_time: now() - 3700 }, s).code, "strong_mfa_stale"); assert.equal(M.strongMfaProblem({ ...c, auth_time: now() + 600 }, s).code, "strong_mfa_stale");
  for (const auth_time of [undefined, null, "now", String(now())]) assert.equal(M.strongMfaProblem({ ...c, auth_time, iat: now() }, s).code, "strong_mfa_no_time");
  assert.equal(M.strongMfaProblem({ ...c, auth_time: now() - 3500 }, M.strongMfaSettings({ ...OKTA, LT_OIDC_STRONG_MAX_AGE_SECONDS: "600" })).code, "strong_mfa_stale");
});
await t("Settings: unset or unsafe values mean refused, and never show the value", () => {
  assert.deepEqual([M.strongMfaSettings({}).configured, M.strongMfaSettings({}).problems], [false, []]);
  for (const e of [{ LT_OIDC_STRONG_AMR: "fido+mfa,sms+mfa" }, { LT_OIDC_STRONG_AMR: "fido+" }, { LT_OIDC_STRONG_AMR: "swk" }, { LT_OIDC_STRONG_ACR: "phr" }, { LT_OIDC_STRONG_ACR: "urn:okta:loa:2fa:any", LT_OIDC_STRONG_AMR: "fido" }, { LT_OIDC_STRONG_ACR: "http://schemas.openid.net/pape/policies/2007/06/multi-factor" }, { LT_OIDC_STRONG_ACR: "1" }, { LT_OIDC_STRONG_ACR: 'a"b' }, { ...OKTA, LT_OIDC_STRONG_MAX_AGE_SECONDS: "999999" }, { ...OKTA, LT_OIDC_STRONG_MAX_AGE_SECONDS: "1h" }]) {
    const s = M.strongMfaSettings(e); assert.equal(s.configured, false, JSON.stringify(e)); assert.ok(s.problems.length >= 1);
    assert.equal(M.strongMfaProblem({ amr: ["fido", "mfa", "sms", "swk"], acr: "phr", auth_time: now() }, s).code, "strong_mfa_not_configured");
  }
});

const GROUPS = { "lt-admins": { tenant: "crfcu", role: "system_admin" }, "lt-uw": { tenant: "crfcu", role: "underwriter" }, "lt-exec": { tenant: "crfcu", role: "executive" } };
const idp = await startIdp();
const envFor = (origin, strong) => ({ LT_OIDC_ISSUER: idp.issuer, LT_OIDC_CLIENT_ID: idp.clientId, LT_OIDC_CLIENT_SECRET: idp.clientSecret, LT_OIDC_GROUP_MAP: JSON.stringify(GROUPS), LT_PUBLIC_ORIGIN: origin, ...strong });
{
  const flows = new Map();
  const store = { save: async (f) => { flows.set(f.stateHash, f); }, take: async (s) => { const f = flows.get(s); flows.delete(s); return f ?? null; }, tenantExists: async () => true };
  const signIn = async (strongEnv, groups, next = {}, { strong = false } = {}) => {
    const s = O.oidcSettings(envFor("http://localhost:9", strongEnv)); idp.redirectUris.add(s.redirectUri); idp.next = next; idp.person = { sub: "u-1", name: "Test Person", groups };
    const back = new URL((await fetch(await O.startSignIn(s, { returnTo: "/#/app/loans", browserToken: "b", strong }, store), { redirect: "manual" })).headers.get("location"));
    return O.finishSignIn(s, { params: back.searchParams, browserToken: "b" }, store);
  };
  const refused = (code, stepUp) => (e) => { assert.equal(e.code, code, e.stack); assert.equal(Boolean(e.stepUp), stepUp); return true; };
  await t("SSO: the first request asks for nothing special; the step-up asks for acr_values, a fresh sign-in and max_age", async () => {
    await signIn(OKTA, ["lt-admins"]); assert.equal(idp.lastRequest.get("acr_values"), null); assert.equal(idp.lastRequest.get("prompt"), null);
    await signIn(OKTA, ["lt-admins"], {}, { strong: true }); assert.equal(idp.lastRequest.get("acr_values"), "phr phrh"); assert.equal(idp.lastRequest.get("prompt"), "login"); assert.equal(idp.lastRequest.get("max_age"), "3600");
    await signIn(ENTRA, ["lt-admins"], { claims: { amr: ["fido", "mfa"], acr: null } }, { strong: true }); assert.equal(idp.lastRequest.get("acr_values"), null);
  });
  await t("SSO: every privileged role is refused without proof; one automatic step-up where asking can help, then a refusal", async () => {
    const weak = { claims: { acr: "urn:okta:loa:1fa:pwd", amr: ["pwd"] } };
    for (const g of ["lt-admins", "lt-exec"]) { await assert.rejects(signIn(OKTA, [g], weak), refused("strong_mfa_required", true)); await assert.rejects(signIn(OKTA, [g], weak, { strong: true }), refused("strong_mfa_required", false)); }
    await assert.rejects(signIn(ENTRA, ["lt-admins"], { claims: { amr: ["rsa", "ngcmfa", "mfa"], acr: null } }), refused("strong_mfa_required", false));
    await assert.rejects(signIn(OKTA, ["lt-admins"], { claims: { auth_time: now() - 9000 } }), refused("strong_mfa_stale", true));
    await assert.rejects(signIn(OKTA, ["lt-admins"], { claims: { auth_time: null } }), refused("strong_mfa_no_time", true));
    await assert.rejects(signIn({}, ["lt-admins"]), refused("strong_mfa_not_configured", false));
    await assert.rejects(signIn(OKTA, ["lt-admins"], { deny: "unmet_authentication_requirements" }), refused("strong_mfa_unmet", false));
  });
  await t("SSO: other roles sign in without it, and the session says whether it was proved", async () => {
    assert.equal((await signIn({}, ["lt-uw"], { claims: { amr: ["pwd"], acr: null } })).strongMfa, false); assert.equal((await signIn(OKTA, ["lt-uw"])).strongMfa, true); assert.equal((await signIn(OKTA, ["lt-admins"])).strongMfa, true);
  });
  idp.next = {};
}
await t("Sessions: a passkey session needs no SSO group, and ends when passkeys are turned off or no longer allowed at that institution", () => {
  const s = { role: "system_admin", isDemo: false, tenant: "real-bank", strongMfa: true, authMethod: "passkey" }; const off = { configured: false, problems: [] };
  assert.equal(S.sessionAllowed(s, { demoMode: false }, off, (t) => t === "real-bank"), true); assert.equal(S.sessionAllowed(s, { demoMode: false }, off, () => false), false); assert.equal(S.sessionAllowed({ ...s, strongMfa: false }, { demoMode: false }, off, () => true), false);
  assert.equal(S.sessionAllowed(s, { demoMode: false }, off), false, "with nothing configured");
});
await t("Sessions: a privileged session without proof is not accepted, however it was created; demo personas are exempt", () => {
  const s = { role: "system_admin", isDemo: false, tenant: "real-bank", strongMfa: false, authMethod: "oidc" }; const sso = { configured: true, groupMap: new Map(["system_admin", "underwriter"].map((role) => [role, { tenant: "real-bank", role }])) };
  assert.equal(S.sessionAllowed(s, { demoMode: true }), false); assert.equal(S.sessionAllowed(s, { demoMode: true }, sso), false); assert.equal(S.sessionAllowed({ ...s, strongMfa: true }, { demoMode: false }, sso), true); assert.equal(S.sessionAllowed({ ...s, role: "underwriter" }, { demoMode: false }, sso), true);
  assert.equal(S.sessionAllowed({ ...s, isDemo: true, tenant: "crfcu" }, { demoMode: true }), true); assert.equal(S.sessionAllowed({ ...s, isDemo: true }, { demoMode: true }), false);
});
await t("Passkey settings: off when unset; origin and RP ID must match and be https", () => {
  const get = (LT_WEBAUTHN_ORIGIN, LT_WEBAUTHN_RP_ID, more = {}) => P.passkeySettings({ LT_WEBAUTHN_ORIGIN, LT_WEBAUTHN_RP_ID, ...more });
  assert.deepEqual(P.passkeySettings({}), { configured: false, problems: [] });
  for (const [o, r] of [["https://lt.example.com", "lt.example.com"], ["https://lt.example.com", "example.com"], ["http://localhost:4173", "localhost"], ["https://x.vercel.app", "x.vercel.app"]]) assert.equal(get(o, r).configured, true, o + r);
  for (const [o, r, m] of [["https://lt.example.com", "evil.com"], ["https://lt.example.com", "com"], ["https://badexample.com", "example.com"], ["http://lt.example.com", "lt.example.com"], ["https://lt.example.com/path", "lt.example.com"], ["https://x.vercel.app", "vercel.app"], ["", "example.com"], ["https://lt.example.com", ""], ["http://localhost:1", "localhost", { VERCEL: "1" }]]) assert.equal(get(o, r, m).configured, false, o + " " + r);
});
await t("Passkey institutions: not where SSO is mapped, unless listed by name", () => {
  const e = { LT_OIDC_GROUP_MAP: JSON.stringify(GROUPS) };
  assert.equal(P.passkeyTenantAllowed("hcb", e), true); assert.equal(P.passkeyTenantAllowed("crfcu", e), false); assert.equal(P.passkeyTenantAllowed("crfcu", { ...e, LT_PASSKEY_TENANTS: "other, crfcu" }), true);
  assert.equal(P.passkeyTenantAllowed("hcb", { LT_OIDC_GROUP_MAP: "{broken" }), false); assert.equal(P.passkeyTenantAllowed("hcb", {}), true);
});
await t("Lockout: the delay grows and is capped; device cookies cannot be made up; IPv6 counts by network", () => {
  assert.deepEqual([1, 4, 5, 6, 7, 8, 9, 10, 500].map(P.delayFor), [0, 0, 30, 60, 120, 240, 480, 900, 900]);
  const v = P.deviceCookieValue(); assert.ok(P.deviceOf(v)); for (const bad of [null, "", "a.b", v + "x", v.split(".")[0], v + ".x", "x" + v]) assert.equal(P.deviceOf(bad), null);
  assert.equal(P.networkOf("2001:db8:1:2:3:4:5:6"), P.networkOf("2001:db8:1:2::9")); assert.notEqual(P.networkOf("2001:db8:1:2::9"), P.networkOf("2001:db8:1:3::9")); assert.equal(P.networkOf("203.0.113.9"), "203.0.113.9"); assert.equal(P.networkOf("unknown"), "unknown");
});

// ================================================================ part 2: over HTTP, against Postgres
if (!process.env.DATABASE_URL) console.log("SKIP  passkey tests over HTTP (no DATABASE_URL)");
else {
  const { ownerClient } = await import("../server/db.js");
  const owner = await ownerClient();
  const port = await freePort(); const origin = `http://localhost:${port}`; idp.redirectUris.add(origin + "/api/auth/callback");
  const env = { ...envFor(origin, OKTA), LT_DEMO_MODE: "on", LT_ENCOMPASS_MODE: "mock", LT_WEBAUTHN_RP_ID: "localhost", LT_WEBAUTHN_ORIGIN: origin };
  const app = await startApp(env, port);
  const calm = async () => { await owner.query("DELETE FROM lt.rate_limits WHERE bucket LIKE 'auth-%' OR bucket LIKE 'signin-%'"); await owner.query("TRUNCATE lt.passkey_throttle"); };
  const T = "st_pk_" + randomUUID().slice(0, 8); await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'passkey test')", [T]); // an institution of its own
  const as = (tenant) => owner.query("SELECT set_config('lt.tenant_id', $1, false)", [tenant]);
  const operatorInvite = (...args) => { const out = execFileSync(process.execPath, ["scripts/passkey-invite.mjs", ...args], { env: { ...process.env, ...env }, encoding: "utf8" }); return /token=(\S+)/.exec(out)[1]; };
  const tokenOf = (r) => { assert.equal(r.status, 200, r.text); return /#\/join\?token=(\S+)$/.exec(r.body.invitation.link)[1]; };
  /** Accepts an invitation. Returns the server's answer; key holds the passkey. */
  const enroll = async (token, { b = new Browser(app), key = new Authenticator(origin), change } = {}) => {
    const o = await b.post("passkey-invitation", { token }); if (o.status !== 200) return { r: o, b, key, o };
    return { r: await b.post("passkey-enroll", { token, label: "Test key", response: key.create(o.body.options, change) }), b, key, o };
  };
  const signIn = async (key, change, b = new Browser(app)) => { const o = await b.post("passkey-options"); if (o.status !== 200) return { r: o, b }; const response = key.get(o.body.options, change); return { r: await b.post("passkey-signin", { response }), b, response }; };
  const elevate = (b) => b.post("elevate", { reason: "Inviting people in the passkey tests" });
  /** Invites as the administrator and, for a privileged role, has the compliance officer confirm. */
  const invited = async (b) => { const r = await admin.post("passkey-invite", b); assert.equal(r.status, 200, r.text); if (r.body.invitation.needsConfirmation) { const ok = await second.post("passkey-confirm", { invitationId: r.body.invitation.invitationId }); assert.equal(ok.status, 200, ok.text); } return r; };
  /** Moves an invitation into the past, which the database does not let the application do. */
  const age = async (id, sql) => { await owner.query("ALTER TABLE lt.passkey_invitations DISABLE TRIGGER passkey_invitations_guard"); try { await owner.query(`UPDATE lt.passkey_invitations SET ${sql} WHERE id = $1`, [id]); } finally { await owner.query("ALTER TABLE lt.passkey_invitations ENABLE TRIGGER passkey_invitations_guard"); } };
  const until = async (fn, what) => { for (let i = 0; i < 60; i++) { const v = await fn(); if (v) return v; await new Promise((ok) => setTimeout(ok, 100)); } throw new Error("timed out waiting for " + what); };
  // crfcu uses SSO here, so it cannot have passkeys.
  let admin; let adminKey; let second; // second: a compliance officer, who confirms privileged invitations
  try {
    await calm(); await as(T);
    await t("Passkeys: the first administrator comes from the operator's command, enrols and signs in", async () => {
      const { r, key, o } = await enroll(operatorInvite("--tenant", T, "--name", "First Admin", "--role", "system_admin"));
      assert.equal(r.status, 200, r.text); assert.deepEqual(o.body.person, { name: "First Admin", role: "system_admin", tenant: T, institution: o.body.person.institution });
      assert.equal(o.body.options.authenticatorSelection.residentKey, "required"); assert.equal(o.body.options.authenticatorSelection.userVerification, "required"); assert.equal(o.body.options.rp.id, "localhost");
      const s = await signIn(key); assert.equal(s.r.status, 200, s.r.text); admin = s.b; adminKey = key;
      const me = await admin.me(); assert.equal(me.tenant, T); assert.equal(me.role, "system_admin"); assert.equal(me.authMethod, "passkey"); assert.equal(me.strongMfa, true); assert.equal(me.isDemo, false); assert.match(me.user, /^PK-/);
      second = (await signIn((await enroll(operatorInvite("--tenant", T, "--name", "Second Person", "--role", "compliance_officer"))).key)).b; assert.equal((await second.me()).role, "compliance_officer"); await second.post("elevate", { reason: "Confirming invitations in tests" });
    });
    await t("Passkeys: the sign-in request names no person, no passkey and no institution", async () => {
      const o = (await new Browser(app).post("passkey-options")).body.options; assert.ok(!o.allowCredentials?.length); assert.equal(o.userVerification, "required"); assert.equal(o.rpId, "localhost");
    });
    await t("Passkeys: refused for a wrong origin, wrong site, changed answer, another challenge, missing user verification or presence", async () => {
      const texts = new Set();
      for (const change of [{ origin: "https://lendtrace.evil.example" }, { origin: origin + "0" }, { rpId: "evil.example" }, { tamper: true }, { uv: false }, { up: false, uv: false }, { type: "webauthn.create" }, { userHandle: "A".repeat(43) }, { id: "B".repeat(43) }]) {
        await calm(); const { r, b } = await signIn(adminKey, change); assert.equal(r.status, 401, JSON.stringify(change) + r.text); assert.equal(r.body.error, "passkey_refused"); assert.equal(await b.me(), null); texts.add(r.body.message);
      }
      assert.equal(texts.size, 1, "every refusal reads the same");
      await calm(); const { r } = await signIn(adminKey, { challenge: "C".repeat(43) }); assert.equal(r.body.error, "passkey_expired");
    });
    await t("Passkeys: a challenge works once, in the browser that asked for it, for 5 minutes", async () => {
      await calm(); const { r, b, response } = await signIn(adminKey); assert.equal(r.status, 200); assert.equal((await b.post("passkey-signin", { response })).body.error, "passkey_expired", "replayed in the same browser"); assert.equal((await new Browser(app).post("passkey-signin", { response })).body.error, "passkey_expired");
      const x = new Browser(app); const o = await x.post("passkey-options"); const y = new Browser(app); await y.post("passkey-options"); assert.equal((await y.post("passkey-signin", { response: adminKey.get(o.body.options) })).body.error, "passkey_expired", "another browser");
      const z = new Browser(app); const late = await z.post("passkey-options"); await owner.query("UPDATE lt.webauthn_challenges SET created_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute'"); assert.equal((await z.post("passkey-signin", { response: adminKey.get(late.body.options) })).body.error, "passkey_expired", "too late");
      const w = new Browser(app); const wo = await w.post("passkey-options"); await w.post("passkey-signin", { response: adminKey.get(wo.body.options, { uv: false }) }); assert.equal((await w.post("passkey-signin", { response: adminKey.get(wo.body.options) })).body.error, "passkey_expired", "used up by a failed attempt");
    });
    await t("Passkeys: cross-site requests and GET are refused", async () => {
      for (const op of ["passkey-options", "passkey-signin", "passkey-enroll", "passkey-invite", "passkey-remove"]) { assert.equal((await admin.post(op, {}, { headers: { origin: "https://evil.example" } })).status, 403); assert.equal((await admin.get(op)).status, 405); }
    });
    await t("Counter: it must go up; a copied key that lags behind is refused and reported to administrators", async () => {
      await calm(); await elevate(admin); const token = tokenOf(await admin.post("passkey-invite", { name: "Counter Person", role: "underwriter" }));
      const { key } = await enroll(token, { key: new Authenticator(origin, { counter: 5 }) });
      assert.equal((await signIn(key)).r.status, 200); assert.equal((await signIn(key, { counter: 40 })).r.status, 200);
      for (const counter of [39, 40, 0]) { const { r } = await signIn(key, { counter }); assert.equal(r.body.error, "passkey_refused", String(counter)); }
      assert.equal((await signIn(key, { counter: 41 })).r.status, 200);
      assert.equal((await admin.get("audit")).body.entries.filter((e) => e.action === "passkey.sign_in" && e.detail.code === "counter_went_back").length >= 3, true);
      const [a, c] = [new Browser(app), new Browser(app)]; const [oa, oc] = [await a.post("passkey-options"), await c.post("passkey-options")];
      const both = await Promise.all([a.post("passkey-signin", { response: key.get(oa.body.options, { counter: 50 }) }), c.post("passkey-signin", { response: key.get(oc.body.options, { counter: 50 }) })]); assert.deepEqual(both.map((x) => x.status).sort(), [200, 401], "two answers with one counter value");
    });

    await t("Invitations: only a real administrator with administrator access on; refusals are recorded", async () => {
      await calm(); const demo = new Browser(app); await demo.demo("system_admin", "hcb"); await elevate(demo);
      for (const [op, b] of [["passkey-invite", { name: "Sneaky", role: "system_admin" }], ["passkey-confirm", { invitationId: randomUUID() }], ["passkey-invite-cancel", { invitationId: randomUUID() }]]) assert.equal((await demo.post(op, b)).body.error, "demo_not_allowed", op);
      assert.equal((await demo.get("passkey-people")).body.error, "demo_not_allowed"); assert.equal((await demo.get("passkeys")).body.error, "not_a_passkey_account");
      const token = tokenOf(await admin.post("passkey-invite", { name: "Under Writer", role: "underwriter" })); const uw = (await signIn((await enroll(token)).key)).b;
      assert.equal((await uw.post("passkey-invite", { name: "Friend", role: "system_admin" })).body.error, "forbidden"); assert.equal((await uw.get("passkey-people")).status, 403);
      await admin.post("end-elevation"); assert.equal((await admin.post("passkey-invite", { name: "Late Person", role: "underwriter" })).body.error, "elevation_required"); await elevate(admin);
      assert.equal((await new Browser(app).post("passkey-invite", { name: "Nobody", role: "underwriter" })).status, 401);
      assert.ok((await admin.get("audit")).body.entries.some((e) => e.action === "passkey.invite" && e.outcome === "refused"));
      for (const bad of [{ name: "x", role: "underwriter" }, { name: "Good Name", role: "root" }, { name: "Good Name" }, { role: "underwriter" }, { userId: "PK-1" }, { userId: { a: 1 } }]) assert.equal((await admin.post("passkey-invite", bad)).status, 400, JSON.stringify(bad));
      assert.equal((await admin.post("passkey-invite", { userId: (await admin.me()).user })).body.error, "own_account");
    });
    await t("Invitations: the link is hashed in the database, works once and not after an hour or a cancellation", async () => {
      await calm(); const r = await admin.post("passkey-invite", { name: "One Time", role: "underwriter" }); const token = tokenOf(r);
      assert.ok(!(await owner.query("SELECT string_agg(to_jsonb(i)::text, '') AS x FROM lt.passkey_invitations i")).rows[0].x.includes(token));
      assert.ok((Date.parse(r.body.invitation.expiresAt) - Date.now()) / 60000 <= 60.1);
      assert.equal((await enroll(token)).r.status, 200); const again = await enroll(token); assert.equal(again.r.status, 404); assert.equal(again.r.body.error, "invitation_invalid");
      const r2 = await admin.post("passkey-invite", { name: "Too Late", role: "underwriter" }); const t2 = tokenOf(r2); await age(r2.body.invitation.invitationId, "created_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute'");
      const late = await enroll(t2); assert.equal(late.r.body.error, "invitation_invalid"); assert.equal(late.r.body.message, again.r.body.message, "used and expired read the same");
      const c = await admin.post("passkey-invite", { name: "Never Mind", role: "underwriter" }); const t3 = tokenOf(c); const x = new Browser(app); const key = new Authenticator(origin); const o = await x.post("passkey-invitation", { token: t3 });
      assert.equal((await admin.post("passkey-invite-cancel", { invitationId: c.body.invitation.invitationId })).status, 200); assert.equal((await x.post("passkey-enroll", { token: t3, response: key.create(o.body.options) })).status, 404, "cancelled between opening and finishing");
      assert.equal((await enroll("D".repeat(43))).r.body.error, "invitation_invalid");
    });
    await t("Second person: a privileged invitation does nothing until somebody else who reviews access confirms it", async () => {
      await calm(); const r = await admin.post("passkey-invite", { name: "New Executive", role: "executive" }); const token = tokenOf(r); const { invitationId, needsConfirmation } = r.body.invitation; assert.equal(needsConfirmation, true);
      const early = await enroll(token); assert.equal(early.r.status, 409); assert.equal(early.r.body.error, "invitation_waiting"); assert.ok(!early.r.text.includes("New Executive"));
      assert.equal((await admin.post("passkey-confirm", { invitationId })).body.error, "second_person_needed", "not by whoever made it");
      assert.ok((await admin.get("audit")).body.entries.some((e) => e.action === "passkey.confirm" && e.outcome === "refused" && e.target === invitationId));
      for (const [sql, code] of [["UPDATE lt.passkey_invitations SET used_at = now() WHERE id = $1", /confirmed_before_use/], ["UPDATE lt.passkey_invitations SET confirmed_at = now(), confirmed_by = created_by, expires_at = now() + interval '1 hour' WHERE id = $1", /confirmed_by_another/], ["UPDATE lt.passkey_invitations SET confirmed_at = now(), confirmed_by = user_id, expires_at = now() + interval '1 hour' WHERE id = $1", /confirmed_by_another/], ["UPDATE lt.passkey_invitations SET confirmed_at = now(), confirmed_by = 'x' WHERE id = $1", /short_lived/], ["UPDATE lt.passkey_invitations SET expires_at = now() + interval '2 hours' WHERE id = $1", /extended/]]) await assert.rejects(owner.query(sql, [invitationId]), code, sql);
      await assert.rejects(owner.query("INSERT INTO lt.passkey_invitations (tenant_id, user_id, token_hash, kind, created_by, needs_confirmation, confirmed_at, confirmed_by) SELECT tenant_id, user_id, repeat('e',64), 'first', 'x', false, now(), 'y' FROM lt.passkey_invitations WHERE id = $1", [invitationId]), /passkey_invitations_open/);
      const list = (await second.get("passkey-people")).body.people.find((p) => p.name === "New Executive"); assert.equal(list.invitation.waiting, true); assert.equal(list.invitation.by, "First Admin");
      const ok = await second.post("passkey-confirm", { invitationId }); assert.equal(ok.status, 200, ok.text); const left = (Date.parse(ok.body.expiresAt) - Date.now()) / 60000; assert.ok(left > 58 && left <= 60.1, String(left)); assert.equal((await second.post("passkey-confirm", { invitationId })).status, 404, "once");
      const done = await enroll(token); assert.equal(done.r.status, 200, done.r.text); assert.equal((await (await signIn(done.key)).b.me()).role, "executive");
      const no = await admin.post("passkey-invite", { name: "Not Known", role: "system_admin" }); assert.equal((await second.post("passkey-invite-cancel", { invitationId: no.body.invitation.invitationId })).status, 200, "the second person can decline"); assert.equal((await enroll(tokenOf(no))).r.body.error, "invitation_invalid");
      const slow = await admin.post("passkey-invite", { name: "Too Slow", role: "executive" }); await age(slow.body.invitation.invitationId, "created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour'"); assert.equal((await second.post("passkey-confirm", { invitationId: slow.body.invitation.invitationId })).status, 404, "a day later it is gone");
      const plain = await admin.post("passkey-invite", { name: "Plain Underwriter", role: "underwriter" }); assert.equal(plain.body.invitation.needsConfirmation, false);
      const again = await admin.post("passkey-invite", { userId: list.userId }); assert.equal(again.body.invitation.needsConfirmation, true, "replacing a privileged person's passkeys needs the second person too"); assert.equal((await done.b.post("passkey-invitation", { token: tokenOf(again) })).body.error, "invitation_waiting");
    });
    await t("Invitations: of two simultaneous acceptances, one wins", async () => {
      await calm(); const token = tokenOf(await admin.post("passkey-invite", { name: "Race Person", role: "underwriter" })); const two = [0, 1].map(() => ({ b: new Browser(app), key: new Authenticator(origin) }));
      for (const x of two) x.o = await x.b.post("passkey-invitation", { token }); const rs = await Promise.all(two.map((x) => x.b.post("passkey-enroll", { token, response: x.key.create(x.o.body.options) }))); assert.deepEqual(rs.map((r) => r.status).sort(), [200, 404]);
    });
    await t("Enrolment: wrong origin, missing user verification or another invitation's challenge saves nothing, and the link still works", async () => {
      await calm(); const token = tokenOf(await admin.post("passkey-invite", { name: "Careful Person", role: "underwriter" }));
      for (const [change, code] of [[{ origin: "https://evil.example" }, "passkey_not_created"], [{ uv: false }, "passkey_not_created"], [{ rpId: "evil.example" }, "passkey_not_created"], [{ challenge: "E".repeat(43) }, "passkey_expired"]]) assert.equal((await enroll(token, { change })).r.body.error, code, JSON.stringify(change));
      const other = tokenOf(await invited({ name: "Other Person", role: "system_admin" })); const b = new Browser(app); const o = await b.post("passkey-invitation", { token });
      assert.equal((await b.post("passkey-enroll", { token: other, response: new Authenticator(origin).create(o.body.options) })).body.error, "passkey_expired");
      assert.equal((await enroll(token)).r.status, 200);
    });

    await t("My passkeys: add a second, remove one and end its sessions; never the last; only soon after signing in", async () => {
      await calm(); const token = tokenOf(await invited({ name: "Two Keys", role: "compliance_officer" })); const { key: k1 } = await enroll(token); const a = (await signIn(k1)).b; const lost = (await signIn(k1)).b;
      let list = (await a.get("passkeys")).body.passkeys; assert.equal(list.length, 1); assert.equal((await a.post("passkey-remove", { id: list[0].id })).body.error, "last_passkey");
      const k2 = new Authenticator(origin); const o = await a.post("passkey-add-options"); assert.equal(o.body.options.excludeCredentials.length, 1); assert.equal((await a.post("passkey-add", { label: "Second", response: k2.create(o.body.options) })).status, 200);
      list = (await a.get("passkeys")).body.passkeys; assert.equal(list.length, 2); assert.equal((await signIn(k2)).r.status, 200);
      const stranger = (await admin.get("passkeys")).body.passkeys[0].id; assert.equal((await a.post("passkey-remove", { id: stranger })).status, 404, "not somebody else's");
      assert.equal((await a.post("passkey-remove", { id: list.find((p) => p.label === "Test key").id })).status, 200); assert.equal(await lost.me(), null); assert.ok(await a.me());
      assert.equal((await signIn(k1)).r.body.error, "passkey_refused", "removed passkey"); assert.equal((await signIn(k2)).r.status, 200);
      const old = (await a.me()).sessionId; await owner.query("ALTER TABLE lt.auth_sessions DISABLE TRIGGER auth_session_guard");
      try { await owner.query("UPDATE lt.auth_sessions SET auth_time = now() - interval '11 minutes' WHERE id = $1", [old]); } finally { await owner.query("ALTER TABLE lt.auth_sessions ENABLE TRIGGER auth_session_guard"); }
      assert.equal((await a.post("passkey-add-options")).body.error, "sign_in_again"); assert.equal((await a.post("passkey-remove", { id: list[1].id })).body.error, "sign_in_again");
    });
    await t("Recovery: only through an administrator; the new passkey replaces the old ones and ends their sessions", async () => {
      await calm(); const r = await invited({ name: "Lost Phone", role: "risk_manager" }); const { userId } = r.body.invitation; const { key: k1 } = await enroll(tokenOf(r)); const before = (await signIn(k1)).b;
      const again = await invited({ userId }); assert.equal(again.body.invitation.kind, "recovery"); assert.equal(again.body.invitation.role, "risk_manager"); assert.ok(await before.me(), "nothing changes until it is accepted");
      const third = await invited({ userId }); assert.equal((await enroll(tokenOf(again))).r.status, 404, "a newer invitation replaces the older one");
      const { key: k2, r: done } = await enroll(tokenOf(third)); assert.equal(done.status, 200, done.text); assert.equal(await before.me(), null); assert.equal((await signIn(k1)).r.body.error, "passkey_refused"); const s = (await signIn(k2)).b; assert.equal((await s.me()).user, userId);
    });
    await t("Tenants: an administrator sees and changes only their own institution; passkeys are off where SSO is mapped", async () => {
      await calm(); idp.person = { sub: "u-admin", name: "SSO Admin", groups: ["lt-admins"] }; const b = new Browser(app); const go = await b.fetch("/api/auth/start"); await b.fetch((await fetch(go.location, { redirect: "manual" })).headers.get("location")); assert.equal((await b.me()).tenant, "crfcu"); await elevate(b);
      const people = await b.get("passkey-people"); assert.equal(people.body.people.length, 0); assert.equal(people.body.allowed, false); assert.ok((await admin.get("passkey-people")).body.people.length > 3);
      assert.equal((await b.post("passkey-invite", { name: "Side Door", role: "system_admin" })).body.error, "institution_uses_sso"); assert.equal((await b.post("passkey-confirm", { invitationId: randomUUID() })).body.error, "institution_uses_sso");
      assert.throws(() => operatorInvite("--tenant", "crfcu", "--name", "Side Door", "--role", "system_admin"), /identity provider/);
    });

    // ---------------------------------------------------------------- monitoring and access reviews
    const attempts = async (user) => (await owner.query("SELECT to_jsonb(a) AS j FROM lt.signin_attempts a WHERE account_hash = $1 ORDER BY id", [accountHash(user)])).rows.map((x) => x.j);
    const alertsOf = async (kind) => (await owner.query("SELECT * FROM lt.ops_alerts WHERE tenant_id = $1 AND kind = $2 ORDER BY id", [T, kind])).rows;
    const from = (country, region) => ({ "x-vercel-ip-country": country, "x-vercel-ip-country-region": region });
    const signInFrom = async (key, headers, change) => { const b = new Browser(app); const o = await b.post("passkey-options"); return { b, r: await b.post("passkey-signin", { response: key.get(o.body.options, change) }, { headers }) }; };
    const person = async (name, role) => { const r = await invited({ name, role }); const e = await enroll(tokenOf(r)); assert.equal(e.r.status, 200, e.r.text); return { key: e.key, id: r.body.invitation.userId }; };
    await t("Monitoring: passkey sign-ins and refusals are recorded with the real reason, codes and hashes only", async () => {
      await calm(); const p = await person("Rowan Recorded", "underwriter"); assert.equal((await signInFrom(p.key, from("US", "OR"))).r.status, 200);
      const [ok] = await until(async () => { const a = await attempts(p.id); return a.length && a; }, "the sign-in"); assert.equal(ok.method, "passkey"); assert.equal(ok.outcome, "success"); assert.equal(ok.user_id, p.id); assert.equal(ok.tenant_id, T); assert.equal(ok.country, "US");
      await signInFrom(p.key, {}, { origin: "https://other.example" }); const bad = (await until(async () => { const a = await attempts(p.id); return a.length === 2 && a; }, "the refusal"))[1]; assert.equal(bad.reason, "wrong_origin"); assert.equal(bad.user_id, null, "nothing was proved"); assert.equal(bad.tenant_id, T);
      assert.ok(!JSON.stringify([ok, bad]).includes("Rowan") && !JSON.stringify([ok, bad]).includes(p.key.keys[0].id));
      const n = async () => Number((await owner.query("SELECT count(*) AS n FROM lt.signin_attempts WHERE tenant_id IS NULL AND method = 'passkey' AND reason = ANY ('{unknown_or_removed,invitation_invalid}')")).rows[0].n); const before = await n();
      await signInFrom(p.key, {}, { id: "H".repeat(43) }); await enroll("J".repeat(43)); await until(async () => (await n()) === before + 2, "unknown passkeys and invitations");
      const page = (await admin.get("signin-activity")).body; assert.ok(page.attempts.some((a) => a.method === "passkey" && a.userName === "Rowan Recorded")); assert.ok(page.attempts.some((a) => a.reason === "wrong_origin"));
    });
    await t("Monitoring: repeated refusals of one passkey raise one alert; a new location raises one", async () => {
      await calm(); const p = await person("Terry Traveller", "underwriter");
      for (let i = 0; i < 3; i++) { assert.equal((await signInFrom(p.key, from("US", "OR"))).r.status, 200); await until(async () => (await attempts(p.id)).length === i + 1, "sign-in " + i); } assert.equal((await alertsOf("signin_new_location")).length, 0);
      assert.equal((await signInFrom(p.key, from("BR", "SP"))).r.status, 200, "the sign-in itself is not blocked"); const [a] = await until(async () => { const x = await alertsOf("signin_new_location"); return x.length && x; }, "the location alert"); assert.ok(!/Terry|BR/.test(a.title + a.detail));
      for (let i = 0; i < 5; i++) { await calm(); assert.equal((await signInFrom(p.key, {}, { tamper: true })).r.status, 401); } const burst = `signin-account-${accountHash(p.id).slice(0, 16)}`; // earlier tests leave alerts about other accounts
      await until(async () => (await alertsOf("signin_failures")).some((x) => x.dedupe_key === burst), "the burst alert"); assert.equal((await alertsOf("signin_failures")).filter((x) => x.dedupe_key === burst).length, 1); assert.equal((await admin.get("signin-activity")).body.alerts.filter((x) => x.person === "Terry Traveller").length, 2);
    });
    await t("Review: lists passkeys and open invitations; a person removed in it cannot get in with a passkey or an invitation", async () => {
      await calm(); await elevate(admin); const p = await person("Lee Leaver", "compliance_officer"); const live = (await signIn(p.key)).b; await live.post("elevate", { reason: "Inviting a friend before leaving" });
      const back = await invited({ userId: p.id }); // an open recovery link for the same person
      const other = await admin.post("passkey-invite", { name: "Never Came", role: "underwriter" }); const waiting = await admin.post("passkey-invite", { name: "Still Waiting", role: "executive" });
      const started = await admin.post("access-review-start"); assert.equal(started.status, 200, started.text); const reviewId = started.body.id; const read = async () => (await admin.get("access-review", "&id=" + reviewId)).body.review; const { entries } = await read(); const of = (id) => entries.find((e) => e.user === id);
      assert.deepEqual(of(p.id).passkeys.passkeys.map((k) => [k.label, k.synced]), [["Test key", false]]); assert.equal(of(p.id).passkeys.invitation.kind, "recovery"); assert.equal(of(p.id).passkeys.invitation.waiting, false);
      assert.deepEqual(of(other.body.invitation.userId).passkeys.passkeys, []); assert.equal(of(other.body.invitation.userId).lastSignInAt, null); assert.equal(of(waiting.body.invitation.userId).passkeys.invitation.waiting, true);
      const half = new Browser(app); const halfKey = new Authenticator(origin); const o = await half.post("passkey-invitation", { token: tokenOf(back) }); assert.equal(o.status, 200); // opened, not finished
      const r = await admin.post("access-review-decide", { reviewId, entryId: of(p.id).entryId, decision: "removed", note: "Left the bank on Friday" }); assert.equal(r.status, 200, r.text); assert.ok(r.body.sessionsEnded >= 1); assert.equal(await live.me(), null, "the open session stopped");
      const no = await signIn(p.key); assert.equal(no.r.status, 403); assert.equal(no.r.body.error, "access_removed"); assert.equal(await no.b.me(), null); await until(async () => (await attempts(p.id)).some((a) => a.reason === "access_removed" && a.user_id === p.id), "the refused attempt");
      assert.equal((await half.post("passkey-enroll", { token: tokenOf(back), response: halfKey.create(o.body.options) })).body.error, "invitation_invalid", "a half-finished enrolment"); assert.equal((await enroll(tokenOf(back))).r.body.error, "invitation_invalid"); assert.equal((await admin.post("passkey-invite", { userId: p.id })).body.error, "access_removed", "no new invitation either");
      await owner.query("BEGIN"); await owner.query("SET LOCAL ROLE lt_auth"); await owner.query("SELECT set_config('lt.tenant_id', $1, true)", [T]); await assert.rejects(owner.query("INSERT INTO lt.passkey_credentials (tenant_id, user_id, credential_id, public_key, device_type, backed_up, label) VALUES ($1,$2,$3,'\\x00','singleDevice',false,'x')", [T, p.id, "K".repeat(43)]), (e) => e.code === "LT001"); await owner.query("ROLLBACK");
      const [me, them] = [(await admin.me()).user, (await second.me()).user]; for (const e of entries) if (e.user !== p.id) { const who = e.user === me ? second : admin; assert.equal((await who.post("access-review-decide", { reviewId, entryId: e.entryId, decision: "confirmed", note: "Still needed here" })).status, 200, e.name); } assert.notEqual(me, them);
      // Using a passkey is not a change; adding one, and a new invitation, are. The new entries need their own decisions.
      const mate = await person("Mid Review", "underwriter"); assert.equal((await signIn(mate.key)).r.status, 200); await admin.post("passkey-invite", { userId: mate.id });
      assert.deepEqual((await read()).pending.map((x) => [x.name, x.change]), [["Mid Review", "new_person"]]); assert.equal((await admin.post("access-review-complete", { reviewId })).body.error, "access_changed");
      const added = (await read()).entries.find((e) => e.user === mate.id); assert.equal(added.passkeys.passkeys.length, 1); assert.equal(added.passkeys.invitation.kind, "recovery"); assert.equal((await admin.post("access-review-decide", { reviewId, entryId: added.entryId, decision: "confirmed", note: "Started this week" })).status, 200);
      await owner.query("UPDATE lt.passkey_invitations SET cancelled_at = now() WHERE user_id = $1 AND used_at IS NULL AND cancelled_at IS NULL", [mate.id]); await signIn(mate.key); assert.deepEqual((await read()).pending.map((x) => x.change), ["passkeys_changed"]);
      assert.equal((await admin.post("access-review-update", { reviewId })).body.added, 1); assert.equal((await admin.post("access-review-decide", { reviewId, entryId: (await read()).entries.findLast((e) => e.user === mate.id).entryId, decision: "confirmed", note: "One passkey, no invitation" })).status, 200);
      assert.equal((await admin.post("access-review-complete", { reviewId })).status, 200); const done = await read(); assert.equal(done.completed.compared, true); assert.equal(done.completed.matches, true); const csv = R.accessReviewCsv(done); assert.ok(csv.includes("Test key; open invitation to replace all passkeys") && csv.includes("No passkey; open invitation, waiting for a second person"), csv);
      assert.equal((await admin.post("access-change", { user: p.id, action: "restore", note: "Removed by mistake" })).status, 200); assert.equal((await signIn(p.key)).r.status, 200, "restored: the same passkey works again"); assert.equal((await enroll(tokenOf(back))).r.body.error, "invitation_invalid", "but not the old link");
    });
    await t("Removal also cancels the invitations that person made", async () => {
      await calm(); await elevate(admin); const p = await person("Admin Two", "system_admin"); const two = (await signIn(p.key)).b; await elevate(two); const r = await two.post("passkey-invite", { name: "Friend", role: "underwriter" }); assert.equal(r.status, 200, r.text);
      assert.equal((await admin.post("access-change", { user: p.id, action: "remove", note: "Left without notice" })).status, 200); assert.equal((await enroll(tokenOf(r))).r.body.error, "invitation_invalid");
    });

    await t("Lockout: five failures block for a growing time, say nothing about accounts and end by themselves", async () => {
      await calm(); const wait = []; const who = new Browser(app);
      for (let i = 0; i < 5; i++) assert.equal((await signIn(adminKey, { tamper: true }, who)).r.status, 401);
      const blocked = await who.post("passkey-options"); assert.equal(blocked.status, 429); assert.equal(blocked.body.error, "too_many_failures"); wait.push(Number(blocked.headers.get("retry-after")));
      const good = await signIn(adminKey, {}, new Browser(app)); assert.equal(good.r.status, 429, "the same network waits, whichever passkey"); assert.equal((await enroll("F".repeat(43))).r.status, 429, "invitations share the limit");
      for (let i = 0; i < 2; i++) { await owner.query("UPDATE lt.passkey_throttle SET blocked_until = now() - interval '1 second'"); assert.equal((await signIn(adminKey, { id: "G".repeat(43) }, who)).r.status, 401, "unknown passkeys count the same"); wait.push(Number((await who.post("passkey-options")).headers.get("retry-after"))); }
      assert.ok(wait[0] > 25 && wait[0] <= 30 && wait[1] > 55 && wait[1] <= 60 && wait[2] > 115 && wait[2] <= 120, wait.join());
      await owner.query("UPDATE lt.passkey_throttle SET blocked_until = now() - interval '1 second'"); assert.equal((await signIn(adminKey, {}, who)).r.status, 200);
    });
    await t("Lockout: somebody failing on purpose does not lock out a person whose browser has signed in before", async () => {
      await calm(); const regular = (await signIn(adminKey)).b; await regular.post("logout"); const attacker = new Browser(app);
      for (let i = 0; i < 5; i++) await signIn(adminKey, { tamper: true }, attacker); assert.equal((await attacker.post("passkey-options")).status, 429);
      assert.equal((await signIn(adminKey, {}, regular)).r.status, 200, "same network address, own device cookie"); assert.equal((await new Browser(app).post("passkey-options", {}, { headers: { "x-real-ip": "203.0.113.7" } })).status, 200, "another network");
      const forged = new Browser(app); forged.jar.set("lt_device_dev", "made-up.value"); assert.equal((await forged.post("passkey-options")).status, 429, "a made-up device cookie does not help");
      const n = (await owner.query("SELECT string_agg(to_jsonb(x)::text, '') AS x FROM lt.passkey_throttle x")).rows[0].x; assert.ok(!n.includes("unknown") && !n.includes("PK-"), "no address or person is stored"); await calm();
    });

    await t("HTTP SSO: an administrator without a passkey is sent back once to use one, then told what to do", async () => {
      await calm(); idp.person = { sub: "u-step", name: "Step Up", groups: ["lt-admins"] };
      const hop = async (b, url) => { const go = await b.fetch(url); assert.equal(go.status, 303); return b.fetch((await fetch(go.location, { redirect: "manual" })).headers.get("location")); };
      idp.next = { claims: (q) => (q.get("acr_values") ? { acr: "phr", amr: ["mfa", "hwk"] } : { acr: "urn:okta:loa:1fa:any", amr: ["pwd"] }) };
      const b = new Browser(app); const first = await hop(b, "/api/auth/start?returnTo=" + encodeURIComponent("/#/app/ledger")); assert.equal(first.location, "/api/auth/start?strong=1&returnTo=" + encodeURIComponent("/#/app/ledger")); assert.equal(await b.me(), null, "no session yet");
      const second = await hop(b, first.location); assert.equal(second.location, "/#/app/ledger"); assert.equal((await b.me()).role, "system_admin"); assert.equal((await b.me()).strongMfa, true);
      idp.next = { claims: { acr: "urn:okta:loa:2fa:any", amr: ["pwd", "mfa", "sms"] } }; const c = new Browser(app); const x = await hop(c, (await hop(c, "/api/auth/start")).location); assert.match(x.location, /^\/#\/signin\?error=strong_mfa_required&ref=/); assert.equal(await c.me(), null);
      idp.next = { claims: { acr: null, amr: ["pwd"] } }; idp.person = { sub: "u-uw", name: "Under Writer", groups: ["lt-uw"] }; const u = new Browser(app); await hop(u, "/api/auth/start"); assert.equal((await u.me()).role, "underwriter"); assert.equal((await u.me()).strongMfa, false); idp.next = {};
    });
    await t("Database: refuses a privileged session without proof, whatever the application does", async () => {
      const ins = (role, strong, method = "oidc") => S.createSession({ tenant: T, role, user: "SSO-TEST", userName: "T", isDemo: false, authMethod: method, strongMfa: strong });
      for (const role of Object.keys(domain.STRONG_MFA_ROLES)) await assert.rejects(ins(role, false), /phishing-resistant/); await assert.rejects(ins("underwriter", false, "passkey"), /strong_mfa_matches_method/); assert.ok((await ins("system_admin", true)).session);
      await assert.rejects(S.createSession({ tenant: "crfcu", role: "underwriter", user: "EMP-101", userName: "T", isDemo: true, strongMfa: true }), /strong_mfa_matches_method/);
      await assert.rejects(S.createSession({ tenant: "crfcu", role: "underwriter", user: "EMP-101", userName: "T", isDemo: true, authMethod: "passkey", strongMfa: true }), /demo_matches_method|strong_mfa_matches_method/);
    });
    await t("Daily job: old challenges and delays are deleted", async () => {
      await owner.query("INSERT INTO lt.webauthn_challenges (challenge_hash, browser_hash, purpose, created_at, expires_at) VALUES (repeat('a',64), repeat('b',64), 'signin', now() - interval '1 hour', now() - interval '55 minutes')"); await owner.query("INSERT INTO lt.passkey_throttle (bucket, failures, last_failed_at) VALUES (repeat('c',64), 3, now() - interval '2 days')");
      await S.purgeSessions([]); const n = (await owner.query("SELECT (SELECT count(*) FROM lt.webauthn_challenges WHERE challenge_hash = repeat('a',64)) + (SELECT count(*) FROM lt.passkey_throttle WHERE bucket = repeat('c',64)) AS n")).rows[0].n; assert.equal(Number(n), 0);
    });
    await t("Logs: reasons are short codes; no invitation token, passkey or challenge", () => { const l = app.logs(); assert.match(l, /wrong_origin/); assert.match(l, /user_not_verified/); assert.ok(!l.includes("token=") && !l.includes(adminKey.keys[0].id) && !/evil/.test(l) && !/Leaver|Traveller/.test(l) && !/PK-[0-9A-F]{20}/.test(l)); });
    await t("Off when not configured: nothing to sign in with and no endpoints", async () => {
      await calm(); const bare = await startApp({ LT_DEMO_MODE: "on", LT_WEBAUTHN_RP_ID: "", LT_WEBAUTHN_ORIGIN: "" }); try { const b = new Browser(bare); assert.equal((await b.get("me")).body.passkeys.configured, false); for (const op of ["passkey-options", "passkey-signin", "passkey-invitation", "passkey-enroll"]) assert.equal((await b.post(op)).body.error, "passkeys_not_configured"); assert.equal((await b.demo("system_admin")).status, 200, "the demo still works"); } finally { await bare.stop(); }
    });
  } finally {
    await calm().catch(() => {});
    await owner.end(); await app.stop();
  }
}
await idp.close();

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} strong MFA and passkey tests passed`);
process.exit(fail ? 1 : 0);
