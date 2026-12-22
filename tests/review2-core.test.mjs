// Regression tests for the second independent review (core). Each one failed against the code as reviewed.
// Database checks run only when DATABASE_URL is set.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789";
process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }
const O = await import("../server/oidc.js");
await t("Return path: a path that normalizes to another site is refused", () => {
  for (const v of ["/x/..//evil.example", "/.//evil.example", "/a/..\\\\evil.example", "/a/b/../..//evil.example/#/app"]) assert.equal(O.safeReturnPath(v), "/#/app", v);
  assert.equal(O.safeReturnPath("/x/../#/app/loans"), "/#/app/loans");
});

const S = await import("../server/session.js");
if (process.env.DATABASE_URL) {
  const { ownerClient } = await import("../server/db.js");
  await t("Sessions: parallel requests after a pause all succeed", async () => {
    const c = await ownerClient();
    try {
      for (let round = 0; round < 12; round++) {
        const { token, session } = await S.createSession({ tenant: "crfcu", role: "underwriter", user: "EMP-101", userName: "Test", isDemo: true });
        await c.query("BEGIN");
        await c.query("ALTER TABLE lt.auth_sessions DISABLE TRIGGER auth_session_guard");
        await c.query("UPDATE lt.auth_sessions SET last_seen_at = now() - interval '2 minutes' WHERE id = $1", [session.sessionId]);
        await c.query("ALTER TABLE lt.auth_sessions ENABLE TRIGGER auth_session_guard");
        await c.query("COMMIT");
        const found = await Promise.all(Array.from({ length: 8 }, () => S.findSession(token)));
        assert.ok(found.every((s) => s?.sessionId === session.sessionId));
      }
    } finally { await c.end(); }
  });
} else console.log("SKIP  database checks (no DATABASE_URL)");
await t("Sessions: an organization session ends when no group grants its role any more, or SSO is turned off", () => {
  const s = { tenant: "crfcu", role: "system_admin", isDemo: false, authMethod: "oidc", strongMfa: true }; const cfg = { demoMode: true };
  const sso = (...grants) => ({ configured: true, groupMap: new Map(grants.map((g, i) => ["g" + i, g])) });
  assert.equal(S.sessionAllowed(s, cfg, sso({ tenant: "crfcu", role: "underwriter" }, { tenant: "crfcu", role: "system_admin" })), true);
  assert.equal(S.sessionAllowed(s, cfg, sso({ tenant: "crfcu", role: "underwriter" })), false);
  assert.equal(S.sessionAllowed(s, cfg, sso({ tenant: "hcb", role: "system_admin" })), false);
  assert.equal(S.sessionAllowed(s, cfg, { configured: false, problems: [] }), false);
});

await t("Reports: a role limited to aggregates cannot narrow the fair lending report to one applicant", async () => {
  const domain = await import("../server/generated/domain.mjs");
  const base = domain.buildBase("hcb"); const s = domain.stateFromBase(base, true);
  const l = base.loans.find((x) => x.final === "declined"); const one = { id: "fair_lending", format: "csv", product: l.product, branch: l.branch, from: String(l.appAt), to: String(l.appAt) };
  const mon = domain.withMonitoring(s, new Map(base.loans.map((x) => [x.id, x.mon]))); const tables = (role, p) => domain.reportDoc(mon, "fair_lending", p, { name: "x", role }).steps.filter((x) => x.k === "table");
  assert.equal(tables("risk_manager", one).length, 0); assert.ok(domain.reportCsv(mon, "fair_lending", domain.rangeFrom(one), "risk_manager").trim().split(/\r?\n/).slice(1).every((row) => row.includes("not shown")));
  assert.ok(tables("compliance_officer", one).length > 0, "roles with loan-level access are unaffected"); 
  // The selection rule decides, not the role: at the larger institution every product is big enough for the unfiltered report.
  const big = domain.buildBase("crfcu"); const all = domain.withMonitoring(domain.stateFromBase(big, true), new Map(big.loans.map((x) => [x.id, x.mon])));
  assert.ok(domain.reportDoc(all, "fair_lending", {}, { name: "x", role: "executive" }).steps.some((x) => x.k === "table"));
});

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} second-review tests passed`);
process.exit(fail ? 1 : 0);
