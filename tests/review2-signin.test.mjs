// Regression tests for the second independent review (signin). Each one failed against the code as reviewed.
// Database checks run only when DATABASE_URL is set.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789";
process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }

if (process.env.DATABASE_URL) {
  const { ownerClient } = await import("../server/db.js");
  const S = await import("../server/session.js");
  const c = await ownerClient();
  const tasks = [];
  globalThis[Symbol.for("@vercel/request-context")] = { get: () => ({ waitUntil: (p) => tasks.push(p) }) };
  const call = async (handler, { method = "GET", url, headers = {} }) => {
    let out = ""; const res = { statusCode: 200, setHeader() {}, getHeader() {}, end(x) { out = x ?? ""; } };
    await handler({ method, url, headers: { host: "lt.example", ...headers }, rawBody: Buffer.alloc(0) }, res);
    await Promise.all(tasks.splice(0));
    return { status: res.statusCode, body: JSON.parse(out) };
  };

  await t("Sign-in log: requests from another site cannot fill it", async () => {
    const auth = (await import("../api/auth.js")).default; const from = "review-" + randomUUID();
    const count = async () => Number((await c.query("SELECT count(*) AS n FROM lt.signin_attempts")).rows[0].n);
    const before = await count();
    for (let i = 0; i < 60; i++) assert.equal((await call(auth, { method: "POST", url: "/api/auth?op=demo", headers: { "x-real-ip": from, origin: "https://evil.example" } })).status, 403);
    const stored = await count() - before;
    assert.ok(stored > 0 && stored <= 20, `${stored} records from 60 refused requests`); // 20: the minute can turn over during the test
  });
  await t("Operations page: a demo visitor does not see alerts about real people's sign-ins", async () => {
    const ops = (await import("../api/ops.js")).default; const { raiseAlert, recoverAlert } = await import("../server/ops/alerts.js");
    const key = "signin-location-" + randomUUID().slice(0, 8);
    await raiseAlert({ tenant: "crfcu", kind: "signin_new_location", key, severity: "warning", title: "Sign-in from a new location", detail: "Test." });
    await raiseAlert({ tenant: "crfcu", kind: "dead_letters", key: "review-" + key, severity: "warning", title: "Dead letters waiting", detail: "Test." });
    try {
      const { token } = await S.createSession({ tenant: "crfcu", role: "compliance_officer", user: "EMP-301", userName: "Test", isDemo: true });
      const r = await call(ops, { url: "/api/ops?op=overview", headers: { cookie: "__Host-lt_session=" + token } });
      assert.equal(r.status, 200); const kinds = r.body.alerts.map((a) => a.kind);
      assert.ok(kinds.includes("dead_letters")); assert.ok(!kinds.includes("signin_new_location"));
      const { operationsView } = await import("../server/ops/status.js");
      assert.ok((await operationsView({ tenant: "crfcu", platform: false, access: "session" })).alerts.some((a) => a.kind === "signin_new_location"), "staff still see it");
    } finally { await recoverAlert({ tenant: "crfcu", key }); await recoverAlert({ tenant: "crfcu", key: "review-" + key }); }
  });
  await t("Removing access: never deadlocks with a sign-in by the same person", async () => {
    const { setAccess } = await import("../server/signin/reviews.js");
    const user = "SSO-" + randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase(); const person = { tenant: "crfcu", role: "underwriter", user, userName: "Test", isDemo: false };
    const admin = { tenant: "crfcu", role: "compliance_officer", user: "SSO-REVIEWER", userName: "Reviewer", isDemo: false, sessionId: randomUUID(), familyId: randomUUID() };
    const change = (action) => setAccess(admin, { user, action, note: "Regression test", requestId: "t" });
    for (let i = 0; i < 12; i++) {
      const { token, session } = await S.createSession(person);
      const [signIn, removal] = await Promise.allSettled([S.createSession(person, { replaces: session }), change("removed")]);
      assert.equal(removal.status, "fulfilled", String(removal.reason?.message));
      assert.ok(signIn.status === "fulfilled" || signIn.reason.code === "LT001", String(signIn.reason?.message));
      assert.equal(await S.findSession(token), null); if (signIn.value) assert.equal(await S.findSession(signIn.value.token), null, "a session survived the removal");
      await change("restored");
    }
  });
  await c.end();
} else console.log("SKIP  database checks (no DATABASE_URL)");

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} second-review tests passed`);
process.exit(fail ? 1 : 0);
