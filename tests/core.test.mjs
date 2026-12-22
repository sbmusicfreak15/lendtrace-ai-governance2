// Sign-in and sessions. The first part needs no database: the real OIDC code runs against a local stand-in identity
// provider (tests/helpers/idp.mjs) with sign-in attempts kept in memory. The second part runs the whole flow over HTTP
// against Postgres and is skipped when DATABASE_URL is not set.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Browser, freePort, startApp } from "./helpers/app.mjs";
import { startIdp } from "./helpers/idp.mjs";

process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789";
process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
delete process.env.VERCEL; delete process.env.VERCEL_ENV;
const { publicOrigin } = await import("../server/config.js");
const S = await import("../server/session.js");
const O = await import("../server/oidc.js");

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.stack?.split("\n").slice(0, 3).join(" | ") ?? e.message]); } }

const GROUPS = { "lt-compliance": { tenant: "crfcu", role: "compliance_officer" }, "lt-admins": { tenant: "crfcu", role: "system_admin" }, "lt-hcb-admins": { tenant: "hcb", role: "system_admin" } };
const idp = await startIdp();
const envFor = (origin, over = {}) => ({ LT_OIDC_ISSUER: idp.issuer, LT_OIDC_CLIENT_ID: idp.clientId, LT_OIDC_CLIENT_SECRET: idp.clientSecret, LT_OIDC_GROUP_MAP: JSON.stringify(GROUPS), LT_PUBLIC_ORIGIN: origin, LT_OIDC_STRONG_ACR: "phr,phrh", LT_OIDC_STRONG_AMR: "mfa", ...over });

// ================================================================ part 1: no database
{
  const settings = O.oidcSettings(envFor("http://localhost:9"));
  idp.redirectUris.add(settings.redirectUri);
  const flows = new Map();
  const store = {
    save: async (f) => { flows.set(f.stateHash, f); },
    take: async (s, b) => { const f = flows.get(s); if (!f || f.browserHash !== b) return null; flows.delete(s); return f; },
    tenantExists: async (x) => ["crfcu", "hcb"].includes(x),
  };
  /** Runs one sign-in. next: how the provider misbehaves. change: edits the callback query or browser. */
  async function signIn({ next = {}, person, change, returnTo = "/#/app/loans" } = {}) {
    idp.next = next; const keep = idp.person; if (person) idp.person = { ...keep, ...person };
    try {
      const url = await O.startSignIn(settings, { returnTo, browserToken: "browser-1" }, store);
      const back = new URL((await fetch(url, { redirect: "manual" })).headers.get("location"));
      const cb = { params: back.searchParams, browserToken: "browser-1" };
      change?.(cb);
      const run = () => O.finishSignIn(settings, cb, store);
      return { result: await run(), again: run };
    } finally { idp.person = keep; }
  }
  const refused = (code, detail) => (e) => { assert.equal(e.name, "SignInError", e.stack); assert.equal(e.code, code); if (detail) assert.match(e.detail ?? "", detail); return true; };

  await t("OIDC: a mapped person signs in with the tenant, role, MFA method and return path from the flow", async () => {
    const { result } = await signIn();
    assert.equal(result.tenant, "crfcu"); assert.equal(result.role, "compliance_officer"); assert.equal(result.userName, "Test Person");
    assert.match(result.user, /^SSO-[0-9A-F]{20}$/); assert.deepEqual(result.amr, ["pwd", "mfa"]); assert.equal(result.returnTo, "/#/app/loans");
  });
  await t("OIDC: the authorization request uses PKCE S256, state, nonce and the configured redirect address", async () => {
    const u = await O.startSignIn(settings, { returnTo: "/", browserToken: "b" }, store); const q = u.searchParams;
    assert.equal(q.get("code_challenge_method"), "S256"); assert.ok(q.get("code_challenge").length >= 43 && q.get("state").length >= 32 && q.get("nonce").length >= 32);
    assert.equal(q.get("redirect_uri"), "http://localhost:9/api/auth/callback");
    assert.ok(![...flows.values()].some((f) => JSON.stringify(f).includes(q.get("state")) || JSON.stringify(f).includes(q.get("nonce"))), "state and nonce are not stored in clear");
  });
  await t("OIDC: a replayed callback is refused", async () => { const { again } = await signIn(); await assert.rejects(again(), refused("sign_in_expired")); });
  await t("OIDC: a wrong, missing or repeated state is refused before the provider is called", async () => {
    const before = idp.tokenCalls;
    await assert.rejects(signIn({ change: (cb) => cb.params.set("state", "x".repeat(43)) }), refused("sign_in_expired"));
    await assert.rejects(signIn({ change: (cb) => cb.params.delete("state") }), refused("sign_in_expired"));
    await assert.rejects(signIn({ change: (cb) => cb.params.append("state", "x") }), refused("sign_in_expired"));
    assert.equal(idp.tokenCalls, before);
  });
  await t("OIDC: a callback opened in another browser is refused", async () => {
    await assert.rejects(signIn({ change: (cb) => { cb.browserToken = "browser-2"; } }), refused("sign_in_expired"));
    await assert.rejects(signIn({ change: (cb) => { cb.browserToken = null; } }), refused("sign_in_expired"));
  });
  await t("OIDC: a wrong nonce is refused", () => assert.rejects(signIn({ next: { nonce: "attacker-nonce" } }), refused("verification_failed", /nonce/)));
  await t("OIDC: an ID token for another application is refused", () => assert.rejects(signIn({ next: { audience: "another-app" } }), refused("verification_failed", /aud/)));
  await t("OIDC: an ID token from another issuer is refused", () => assert.rejects(signIn({ next: { issuer: "https://evil.example" } }), refused("verification_failed", /iss/)));
  await t("OIDC: an expired ID token is refused", () => assert.rejects(signIn({ next: { expired: true } }), refused("verification_failed", /TIMESTAMP|exp/)));
  await t("OIDC: an ID token signed with an unknown key is refused", () => assert.rejects(signIn({ next: { wrongKey: true } }), refused("verification_failed")));
  await t("OIDC: a substituted authorization code is refused", () => assert.rejects(signIn({ change: (cb) => cb.params.set("code", "stolen") }), refused("verification_failed", /invalid_grant/)));
  await t("OIDC: no mapped group, no groups claim or conflicting groups: refused, never given a default role", async () => {
    await assert.rejects(signIn({ person: { groups: ["everyone"] } }), refused("not_assigned"));
    await assert.rejects(signIn({ person: { groups: [] } }), refused("not_assigned"));
    await assert.rejects(signIn({ person: { groups: undefined } }), refused("groups_missing"));
    await assert.rejects(signIn({ person: { groups: ["lt-compliance", "lt-admins"] } }), refused("ambiguous_groups"));
    await assert.rejects(signIn({ person: { groups: ["__proto__", "constructor", "toString"] } }), refused("not_assigned"));
  });
  await t("OIDC: a cancelled sign-in is reported as such", () => assert.rejects(signIn({ next: { deny: true } }), refused("provider_denied")));
  idp.next = {};

  await t("OIDC settings: off when unset; partial or unsafe settings stay off and name the variable, never the value", () => {
    assert.deepEqual(O.oidcSettings({}), { configured: false, problems: [] });
    const p = O.oidcSettings({ LT_OIDC_ISSUER: "http://idp.example", LT_OIDC_CLIENT_SECRET: "do-not-show", LT_OIDC_GROUP_MAP: '{"g":{"tenant":"crfcu","role":"root"}}' });
    assert.equal(p.configured, false); assert.equal(p.problems.length, 4); assert.ok(!JSON.stringify(p).includes("do-not-show"));
    assert.equal(O.oidcSettings({ ...envFor("https://a.example"), VERCEL: "1" }).configured, false, "http issuer refused on Vercel");
  });
  await t("Redirect address: from configuration or Vercel's production domain only, https only", () => {
    assert.equal(publicOrigin({ LT_PUBLIC_ORIGIN: "https://lt.example" }), "https://lt.example");
    assert.equal(publicOrigin({ VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "lt.vercel.app" }), "https://lt.vercel.app");
    for (const e of [{}, { VERCEL_ENV: "preview", VERCEL_PROJECT_PRODUCTION_URL: "lt.vercel.app" }, { LT_PUBLIC_ORIGIN: "http://lt.example" }, { LT_PUBLIC_ORIGIN: "https://lt.example/path" }, { LT_PUBLIC_ORIGIN: "http://localhost:1", VERCEL: "1" }, { LT_PUBLIC_ORIGIN: "https://u:p@lt.example" }]) assert.equal(publicOrigin(e), null);
  });
  await t("Return path: same-site paths only", () => {
    for (const ok of ["/", "/#/app/loans?final=declined", "/?x=1#/app"]) assert.equal(O.safeReturnPath(ok), ok);
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "javascript:alert(1)", "/\n/evil.example", "/\t/evil.example", "", null, 5, "/api/auth?op=start", "/x/../api/auth", "/" + "a".repeat(400)]) assert.equal(O.safeReturnPath(bad), "/#/app", String(bad));
  });

  const req = (headers, method = "POST") => ({ method, headers });
  await t("CSRF: state changes need our origin and the request header", () => {
    const good = { host: "lt.example", origin: "https://lt.example", "x-lt-request": "1" };
    S.requireSameOrigin(req(good)); S.requireSameOrigin(req({ ...good, "sec-fetch-site": "same-origin" })); S.requireSameOrigin(req({}, "GET"));
    for (const bad of [{ origin: undefined }, { origin: "null" }, { origin: "https://evil.example" }, { origin: "http://lt.example" }, { origin: "https://lt.example.evil.example" }, { "x-lt-request": undefined }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { host: undefined }]) {
      assert.throws(() => S.requireSameOrigin(req({ ...good, ...bad })), (e) => e.status === 403 && e.code === "cross_site_request", JSON.stringify(bad));
    }
  });
  await t("Session cookie: __Host-, Secure, HttpOnly, SameSite=Lax, Path=/; the unprefixed form only on localhost off Vercel", () => {
    const set = (headers) => { let v; S.setCookie({ headers }, { getHeader: () => undefined, setHeader: (_k, x) => { [v] = x; } }, S.SESSION_COOKIE, "T", 60); return v; };
    const c = set({ host: "lt.example" });
    assert.match(c, /^__Host-lt_session=T; Path=\/; HttpOnly; SameSite=Lax; Max-Age=60; Secure$/); assert.ok(!/domain/i.test(c));
    assert.match(set({ host: "localhost:4173" }), /^lt_session_dev=T;/); assert.match(set({ host: "localhost.evil.example" }), /^__Host-/);
    process.env.VERCEL = "1"; try { assert.match(set({ host: "localhost" }), /^__Host-/); } finally { delete process.env.VERCEL; }
    assert.equal(S.readCookie({ headers: { host: "a.example", cookie: "__Host-lt_session=a; __Host-lt_session=b" } }, S.SESSION_COOKIE), null, "duplicate cookies are not trusted");
    assert.equal(S.readCookie({ headers: { host: "a.example", cookie: "lt_session_dev=a" } }, S.SESSION_COOKIE), null, "the development cookie is ignored elsewhere");
  });
  await t("Demo sessions stop working when demo mode is off, and never reach another tenant", () => {
    const s = { role: "underwriter", isDemo: true, tenant: "crfcu" };
    assert.equal(S.sessionAllowed(s, { demoMode: true }), true); assert.equal(S.sessionAllowed(s, { demoMode: false }), false);
    assert.equal(S.sessionAllowed({ ...s, tenant: "real-bank" }, { demoMode: true }), false); assert.equal(S.sessionAllowed({ ...s, isDemo: false, tenant: "real-bank" }, { demoMode: false }, { configured: true, groupMap: new Map([["g", { tenant: "real-bank", role: s.role }]]) }), true);
    assert.equal(S.sessionAllowed({ ...s, role: "root" }, { demoMode: true }), false);
  });
}

// ================================================================ part 2: over HTTP, against Postgres
if (!process.env.DATABASE_URL) console.log("SKIP  sign-in and session tests over HTTP (no DATABASE_URL)");
else {
  const { ownerClient } = await import("../server/db.js");
  const owner = await ownerClient();
  const cleanLimits = () => owner.query("DELETE FROM lt.rate_limits WHERE bucket LIKE 'auth-%'");
  const port = await freePort(); const origin = `http://localhost:${port}`;
  idp.redirectUris.add(origin + "/api/auth/callback");
  const app = await startApp({ ...envFor(origin), LT_DEMO_MODE: "on", LT_ENCOMPASS_MODE: "mock" }, port);
  const sso = async (groups, sub = "u-" + randomUUID(), { returnTo = "/#/app/ledger", b = new Browser(app) } = {}) => {
    await cleanLimits();
    idp.person = { sub, name: "Test " + sub.slice(0, 6), groups };
    const go = await b.fetch(`/api/auth/start?returnTo=${encodeURIComponent(returnTo)}`); assert.equal(go.status, 303, go.text);
    const back = (await fetch(go.location, { redirect: "manual" })).headers.get("location");
    const done = await b.fetch(back); return { b, back, done };
  };
  try {
    await cleanLimits();
    await t("HTTP: one request signs a visitor in to the demo; the database holds only the token's hash", async () => {
      const b = new Browser(app); assert.equal(await b.me(), null);
      const r = await b.demo("compliance_officer"); assert.equal(r.status, 200, r.text);
      const s = await b.me(); assert.equal(s.role, "compliance_officer"); assert.equal(s.tenant, "crfcu"); assert.equal(s.user, "EMP-302"); assert.equal(s.isDemo, true);
      assert.ok(!r.text.includes(b.token), "the token is never in a response body");
      const row = (await owner.query("SELECT to_jsonb(x) AS j FROM lt.auth_sessions x WHERE id = $1", [s.sessionId])).rows[0].j;
      assert.equal(row.token_hash, createHash("sha256").update(b.token).digest("hex")); assert.ok(!JSON.stringify(row).includes(b.token));
    });
    await t("HTTP: switching persona or institution rotates the session, keeps the 8-hour limit and ends the old token", async () => {
      const b = new Browser(app); await b.demo("underwriter"); const old = b.token; const s1 = await b.me();
      const r = await b.demo("risk_manager", "hcb"); assert.equal(r.status, 200); const s2 = await b.me();
      assert.notEqual(b.token, old); assert.notEqual(s2.sessionId, s1.sessionId); assert.equal(s2.expiresAt, s1.expiresAt); assert.equal(s2.tenant, "hcb"); assert.equal(s2.role, "risk_manager");
      const thief = new Browser(app); thief.jar.set("lt_session_dev", old); assert.equal(await thief.me(), null, "old token refused");
    });
    await t("HTTP: a token chosen before sign-in is never adopted (session fixation)", async () => {
      const b = new Browser(app); const planted = "A".repeat(43); b.jar.set("lt_session_dev", planted); await b.demo("underwriter"); assert.notEqual(b.token, planted);
    });
    await t("HTTP: demo sign-in accepts only the synthetic institutions, known roles and matching people", async () => {
      const b = new Browser(app);
      for (const bad of [{ tenant: "real-bank", role: "underwriter" }, { tenant: "crfcu", role: "root" }, { tenant: "crfcu", role: "underwriter", user: "EMP-701" }, { role: "underwriter" }, { tenant: ["crfcu"], role: "underwriter" }]) assert.equal((await b.post("demo", bad)).status, 400, JSON.stringify(bad));
      assert.equal((await b.demo("underwriter", "crfcu", "EMP-103")).body.session.user, "EMP-103");
    });
    await t("HTTP: cross-site sign-in, sign-out and switching are refused", async () => {
      const b = new Browser(app); await b.demo("underwriter");
      for (const headers of [{ origin: "https://evil.example" }, { origin: null }, { "x-lt-request": null }]) for (const op of ["demo", "logout", "revoke", "elevate"]) assert.equal((await b.post(op, { tenant: "crfcu", role: "system_admin" }, { headers })).status, 403);
      assert.equal((await b.me()).role, "underwriter");
      assert.equal((await b.get("logout")).status, 405, "no state change by GET");
    });
    await t("HTTP: sign-out ends the session on the server, not only the cookie", async () => {
      const b = new Browser(app); await b.demo("underwriter"); const token = b.token; assert.equal((await b.post("logout")).status, 200); assert.equal(b.token, undefined);
      b.jar.set("lt_session_dev", token); assert.equal(await b.me(), null);
    });
    await t("HTTP: idle for 15 minutes, past 8 hours, or a demo session for another tenant: refused", async () => {
      await owner.query("SELECT set_config('lt.tenant_id', 'crfcu', false)");
      const add = async (seen, started) => { const token = S.newToken(); await owner.query(`INSERT INTO lt.auth_sessions (token_hash, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, started_at, last_seen_at, expires_at)
        VALUES ($1, 'crfcu', gen_random_uuid(), 'EMP-101', 'Test', 'underwriter', true, 'demo', now(), now() - $3::interval, now() - $2::interval, now() - $3::interval + interval '8 hours')`, [createHash("sha256").update(token).digest("hex"), seen, started]); return token; };
      const live = async (token) => { const b = new Browser(app); b.jar.set("lt_session_dev", token); return Boolean(await b.me()); };
      assert.equal(await live(await add("14 minutes", "2 hours")), true); assert.equal(await live(await add("16 minutes", "2 hours")), false); assert.equal(await live(await add("1 minute", "8 hours 1 minute")), false);
      await assert.rejects(owner.query(`INSERT INTO lt.auth_sessions (token_hash, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, expires_at) VALUES (repeat('a', 64), 'crfcu', gen_random_uuid(), 'EMP-101', 'T', 'underwriter', true, 'demo', now(), now() + interval '9 hours')`), /absolute_maximum/);
    });
    await t("HTTP: activity extends the idle limit", async () => {
      const b = new Browser(app); await b.demo("underwriter"); const { sessionId } = await b.me();
      await owner.query("ALTER TABLE lt.auth_sessions DISABLE TRIGGER auth_session_guard");
      try { await owner.query("UPDATE lt.auth_sessions SET last_seen_at = now() - interval '10 minutes' WHERE id = $1", [sessionId]); } finally { await owner.query("ALTER TABLE lt.auth_sessions ENABLE TRIGGER auth_session_guard"); }
      assert.ok(await b.me()); assert.ok((await owner.query("SELECT last_seen_at > now() - interval '1 minute' AS ok FROM lt.auth_sessions WHERE id = $1", [sessionId])).rows[0].ok);
    });

    await t("HTTP SSO: full sign-in against the stand-in provider, then a replayed callback is refused", async () => {
      const { b, back, done } = await sso(["lt-compliance"]);
      assert.equal(done.status, 303); assert.equal(done.location, "/#/app/ledger");
      const s = await b.me(); assert.equal(s.isDemo, false); assert.equal(s.role, "compliance_officer"); assert.equal(s.authMethod, "oidc"); assert.deepEqual(s.amr, ["pwd", "mfa"]);
      const again = await b.fetch(back); assert.match(again.location, /^\/#\/signin\?error=sign_in_expired&ref=/); assert.equal((await b.me()).sessionId, s.sessionId);
    });
    await t("HTTP SSO: a person without a mapped group gets a clear refusal and no session", async () => {
      const { b, done } = await sso(["everyone"]); assert.match(done.location, /error=not_assigned/); assert.equal(await b.me(), null);
    });
    await t("HTTP SSO: bad state, nonce, audience, expiry and signature create no session", async () => {
      for (const next of [{ nonce: "x" }, { audience: "other" }, { expired: true }, { wrongKey: true }]) { idp.next = next; const { b, done } = await sso(["lt-compliance"]); assert.match(done.location, /error=verification_failed/, JSON.stringify(next)); assert.equal(await b.me(), null); }
      idp.next = {}; await cleanLimits();
      const b = new Browser(app); await b.fetch("/api/auth/start"); const r = await b.fetch("/api/auth/callback?code=x&state=forged"); assert.match(r.location, /error=sign_in_expired/); assert.equal(await b.me(), null);
    });
    await t("HTTP SSO: a return address on another site is ignored", async () => { const { done } = await sso(["lt-compliance"], undefined, { returnTo: "https://evil.example/" }); assert.equal(done.location, "/#/app"); });
    await t("HTTP SSO: a forged Host header cannot change where the provider sends the person", async () => {
      const { request } = await import("node:http"); await cleanLimits();
      const loc = await new Promise((resolve, reject) => { request(origin + "/api/auth/start", { headers: { host: "evil.example" } }, (r) => { r.resume(); resolve(r.headers.location); }).on("error", reject).end(); });
      assert.ok(loc.startsWith(origin + "/api/auth/start?"), loc);
    });
    await t("HTTP SSO: an SSO session cannot switch persona; signing in with SSO replaces a demo session", async () => {
      const b = new Browser(app); await b.demo("underwriter"); const demoToken = b.token;
      await sso(["lt-compliance"], undefined, { b }); const r = await b.demo("system_admin");
      assert.equal(r.status, 403); assert.equal(r.body.error, "sso_session"); assert.equal((await b.me()).role, "compliance_officer");
      const old = new Browser(app); old.jar.set("lt_session_dev", demoToken); assert.equal(await old.me(), null);
    });

    await t("Revocation: people can end their own other sessions, effective on the next request", async () => {
      const sub = "u-" + randomUUID(); const a = (await sso(["lt-compliance"], sub)).b; const c = (await sso(["lt-compliance"], sub)).b;
      const list = (await a.get("sessions")).body.sessions; assert.equal(list.filter((x) => x.live).length, 2);
      assert.equal((await a.post("revoke", { others: true })).body.revoked, 1); assert.equal(await c.me(), null); assert.ok(await a.me());
    });
    await t("Revocation: others only with the permission and active administrator access, only in the same tenant, and recorded", async () => {
      const victim = (await sso(["lt-compliance"])).b; const vid = (await victim.me()).sessionId;
      const peer = (await sso(["lt-compliance"])).b; assert.equal((await peer.post("revoke", { sessionId: vid })).body.error, "forbidden");
      const admin = (await sso(["lt-admins"])).b; assert.equal((await admin.post("revoke", { sessionId: vid })).body.error, "elevation_required");
      const other = (await sso(["lt-hcb-admins"])).b; await other.post("elevate", { reason: "Checking tenant isolation in tests" }); assert.equal((await other.post("revoke", { sessionId: vid })).status, 404);
      assert.ok(await victim.me());
      assert.equal((await admin.post("elevate", { reason: "too short" })).body.error, "reason_required");
      const reason = "Employee left, ending their access today"; assert.equal((await admin.post("elevate", { reason })).status, 200);
      const minutes = (Date.parse((await admin.me()).elevatedUntil) - Date.now()) / 60000; assert.ok(minutes > 58 && minutes <= 60.1, String(minutes));
      assert.equal((await admin.post("revoke", { sessionId: vid })).body.revoked, 1); assert.equal(await victim.me(), null);
      const log = (await admin.get("audit")).body.entries;
      assert.ok(log.some((e) => e.action === "session.revoke" && e.target === vid && e.outcome === "allowed")); assert.ok(log.some((e) => e.action === "session.revoke" && e.target === vid && e.outcome === "refused")); assert.ok(log.some((e) => e.action === "admin_access.start" && e.reason === reason));
      assert.ok(!(await owner.query("SELECT string_agg(reason_enc, '') AS x FROM lt.admin_audit")).rows[0].x.includes("Employee"), "reasons are stored encrypted");
      await admin.post("end-elevation"); assert.equal((await admin.me()).elevatedUntil, null); assert.equal((await admin.post("revoke", { sessionId: vid })).body.error, "elevation_required");
      assert.ok(!(await other.get("audit")).body.entries.some((e) => e.target === vid && e.outcome === "allowed"), "another tenant does not see it");
    });
    await t("Demo visitors see and end only their own visit's sessions and audit entries", async () => {
      const a = new Browser(app); await a.demo("system_admin"); const b = new Browser(app); await b.demo("system_admin"); await b.post("elevate", { reason: "A visitor's private typing here" });
      const bid = (await b.me()).sessionId; await a.post("elevate", { reason: "Trying to reach another visitor" });
      assert.ok(!(await a.get("sessions", "&scope=institution")).body.sessions.some((s) => s.sessionId === bid)); assert.equal((await a.post("revoke", { sessionId: bid })).status, 404); assert.ok(await b.me());
      assert.ok(!(await a.get("audit")).text.includes("private typing"));
      const staff = (await sso(["lt-admins"])).b; assert.ok(!(await staff.get("audit")).text.includes("private typing"), "nor do the institution's own administrators"); assert.ok((await staff.get("sessions", "&scope=institution")).body.sessions.every((s) => !s.isDemo));
    });
    await t("Administrator access is dropped when the persona changes, and only administrative roles can ask", async () => {
      const b = new Browser(app); await b.demo("system_admin"); await b.post("elevate", { reason: "Testing that switching drops this" }); await b.demo("system_admin", "hcb"); assert.equal((await b.me()).elevatedUntil, null);
      await b.demo("underwriter"); assert.equal((await b.post("elevate", { reason: "An underwriter asking for more" })).status, 403); assert.equal((await b.get("audit")).status, 403); assert.equal((await b.get("sessions", "&scope=institution")).status, 403);
    });
    await t("Sign-in attempts are rate limited", async () => {
      await cleanLimits(); const b = new Browser(app); let last; let tried = 0;
      // Thirty a minute, counted per clock minute. If the minute turns over on the way, counting starts again once: 61 tries always meet the limit.
      do { last = await b.post("demo", {}); tried++; } while (last.status !== 429 && tried < 61);
      assert.equal(last.status, 429); assert.ok(tried > 30, `refused after ${tried} tries`); await cleanLimits();
    });
    await t("Ended sessions are purged by the daily job; live and recent ones stay", async () => {
      const id = async (ago) => (await owner.query(`INSERT INTO lt.auth_sessions (token_hash, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, started_at, last_seen_at, expires_at)
        VALUES (encode(sha256(gen_random_uuid()::text::bytea), 'hex'), 'crfcu', gen_random_uuid(), 'EMP-101', 'Test', 'underwriter', true, 'demo', now(), now() - $1::interval, now() - $1::interval, now() - $1::interval + interval '8 hours') RETURNING id`, [ago])).rows[0].id;
      const old = await id("3 days"); const recent = await id("3 hours"); const out = await S.purgeSessions(["crfcu", "hcb"]); assert.ok(out.sessions >= 1);
      const left = (await owner.query("SELECT id FROM lt.auth_sessions WHERE id = ANY($1)", [[old, recent]])).rows.map((r) => r.id); assert.deepEqual(left, [recent]);
    });
    await t("No token, secret or reason reaches the logs", () => { const l = app.logs(); assert.ok(!l.includes(idp.clientSecret) && !/lt_session_dev=/.test(l) && !l.includes("Employee left") && !/eyJ[A-Za-z0-9_-]{10}/.test(l)); });
  } finally { await cleanLimits().catch(() => {}); await owner.end(); await app.stop(); }
}
await idp.close();

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} sign-in and session tests passed`);
process.exit(fail ? 1 : 0);
