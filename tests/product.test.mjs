// The merged product over HTTP with real sessions: recorded actions against saved analyses and against what
// aggregate-only roles may read. Needs a local, migrated and seeded database (never a shared one); skipped otherwise.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Browser, startApp } from "./helpers/app.mjs";

process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789";
process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
const D = await import("../server/generated/domain.mjs");
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.stack?.split("\n").slice(0, 3).join(" | ") ?? e.message]); } }

await t("As loaded: decisions recorded since the load are left out of the figures for aggregate-only roles, thresholds are not", () => {
  const base = D.stateFromBase(D.buildBase("hcb"), true); const pending = base.loans.find((l) => l.final === "pending");
  const loans = base.loans.map((l) => (l === pending ? { ...l, final: "declined" } : l)); const now = { ...base, loans, loanById: new Map(loans.map((l) => [l.id, l])), thresholds: { ...base.thresholds, changed: true } };
  const seen = D.asLoaded(now, base);
  assert.equal(seen.loanById.get(pending.id).final, "pending"); assert.equal(seen.thresholds.changed, true);
  const q = { attr: pending.mon.cohort === "Not provided" ? "sex" : "cohort", metric: "denial" };
  const view = (s, role) => JSON.stringify(D.fairnessView(s, q, D.accessFor(role)));
  assert.equal(view({ ...seen, thresholds: base.thresholds }, "executive"), view(base, "executive")); assert.notEqual(view(now, "compliance_officer"), view(base, "compliance_officer"));
});

const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
if (!url || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) console.log("SKIP  product tests over HTTP (no local DATABASE_URL)");
else {
  const { ownerClient, pool } = await import("../server/db.js"); const { resetDemoWorkspaces } = await import("../server/actions.js");
  const owner = await ownerClient(); const T = "hcb";
  const clean = () => owner.query("DELETE FROM lt.rate_limits WHERE bucket ~ '^(auth-|data:|act:|analysis:|analysis-save:)'");
  const reset = () => resetDemoWorkspaces({ tenants: [T], actor: "test", reason: "product test" });
  await clean(); await reset(); const app = await startApp();
  const as = {}; for (const r of ["compliance_officer", "executive", "risk_manager", "underwriter", "internal_auditor", "external_examiner"]) { as[r] = new Browser(app); assert.equal((await as[r].demo(r, T)).status, 200, r); }
  const data = (role, q) => as[role].fetch("/api/data?" + new URLSearchParams(q));
  const view = async (role, name, q = {}) => { const r = await data(role, { op: "view", name, ...q }); assert.equal(r.status, 200, `${role} ${name}: ${r.text.slice(0, 200)}`); return r.body; };
  const save = (role, params, opts) => as[role].fetch("/api/data?op=analysis", { method: "POST", body: { params }, ...opts });
  const run = async (role, id) => (await data(role, { op: "analysis", part: "run", id })).body.run;
  const reproduce = async (id, role = "compliance_officer") => { const r = await data(role, { op: "analysis", part: "reproduce", id }); assert.equal(r.status, 200, r.text.slice(0, 200)); return r.body; };
  const decide = async (loanId) => { const r = await as.underwriter.fetch("/api/actions", { method: "POST", body: { type: "decision.review", key: randomUUID(), payload: { loanId, decision: "decline", reasons: ["R01"], justification: "Verified two undisclosed tradelines; recalculated DTI exceeds policy maximum.", evidence: ["Credit supplement"] } } }); assert.ok([200, 201].includes(r.status), r.text.slice(0, 300)); return r.body; };
  // A figure that names a group must not move for these roles when one decision is recorded.
  const groupFigures = async (role) => { const out = {}; for (const attr of ["cohort", "ageBand", "sex"]) for (const metric of ["approval", "denial", "apr"]) { const r = await data(role, { op: "view", name: "fairness", attr, metric }); const { timeMs: _t, requestId: _r, ...b } = r.body; out[`${attr} ${metric}`] = { status: r.status, ...b }; }
    const { requestId: _q, ...csv } = (await data(role, { op: "view", name: "report", id: "fair_lending", format: "csv" })).body; assert.ok(!csv.error, JSON.stringify(csv).slice(0, 200)); assert.match(csv.csv, /^product,stage,group/); out.report = csv; return out;
  };
  const pending = (await owner.query("SELECT loan_id FROM lt.ds_decisions WHERE tenant_id = $1 AND final_outcome = 'pending' ORDER BY loan_id", [T])).rows.map((r) => r.loan_id); assert.ok(pending.length >= 2);
  let before, after, aggregate, full;
  try {
    await t("A saved run states the workspace position it used, before and after a recorded decision", async () => {
      aggregate = { executive: await groupFigures("executive"), risk_manager: await groupFigures("risk_manager") }; full = await groupFigures("compliance_officer");
      const a = await save("compliance_officer", {}); assert.equal(a.status, 201, a.text.slice(0, 300)); before = a.body.run;
      assert.deepEqual([before.workspace.seq, before.workspace.action, before.workspace.decisions, before.design], [0, null, 0, D.STANDARD_ID]);
      await decide(pending[0]);
      const b = await save("compliance_officer", {}); assert.equal(b.status, 201); after = b.body.run;
      assert.equal(after.workspace.epoch, before.workspace.epoch); assert.equal(after.workspace.seq, 1); assert.equal(after.workspace.decisions, 1); assert.ok(after.workspace.action);
      const [stored] = (await owner.query("SELECT action_id FROM lt.actions WHERE tenant_id = $1 AND epoch = $2 AND seq = 1", [T, after.workspace.epoch])).rows; assert.equal(after.workspace.action, stored.action_id);
      assert.notEqual(after.snapshotHash, before.snapshotHash); assert.equal(before.createdRole, "compliance_officer"); assert.equal(before.identitySource, "demo");
    });
    await t("Before and after one recorded decision, aggregate-only roles read the same group figures; the compliance officer's change", async () => {
      for (const role of ["executive", "risk_manager"]) { assert.equal(aggregate[role]["cohort approval"].status, 200); assert.deepEqual(await groupFigures(role), aggregate[role], role); }
      assert.notDeepEqual(await groupFigures("compliance_officer"), full);
      assert.equal((await view("risk_manager", "fairness", { attr: "cohort", metric: "denial" })).asLoaded, true); assert.equal((await view("compliance_officer", "fairness", { attr: "cohort", metric: "denial" })).asLoaded, false);
    });
    await t("Both runs reproduce exactly after more actions and after the nightly reset, and say what happened since", async () => {
      let r = await reproduce(before.runNo); assert.deepEqual([r.status, r.reasons, r.since], ["reproduced", [], { reset: false, actions: 1 }]);
      await decide(pending[1]);
      r = await reproduce(after.runNo); assert.deepEqual([r.status, r.reasons, r.since], ["reproduced", [], { reset: false, actions: 1 }]); assert.equal(r.resultsHash.recomputed, after.resultsHash);
      await reset(); await view("compliance_officer", "overview");
      for (const x of [before, after]) { const y = await reproduce(x.runNo); assert.deepEqual([y.status, y.reasons, y.since], ["reproduced", [], { reset: true, actions: null }]); }
    });
    await t("A changed record is found and named, and the run reproduces again once it is restored", async () => {
      const [id] = (await owner.query("SELECT loan_id FROM lt.ds_decisions WHERE tenant_id = $1 AND final_outcome = 'approved' ORDER BY loan_id LIMIT 1", [T])).rows.map((r) => r.loan_id);
      const [old] = (await owner.query("SELECT cohort FROM lt.ds_monitoring WHERE tenant_id = $1 AND loan_id = $2", [T, id])).rows; const other = old.cohort === "Cohort A" ? "Cohort B" : "Cohort A";
      try {
        await owner.query("UPDATE lt.ds_monitoring SET cohort = $3 WHERE tenant_id = $1 AND loan_id = $2", [T, id, other]);
        const r = await reproduce(after.runNo); assert.equal(r.status, "differs"); assert.deepEqual(r.reasons, ["records_altered"]); assert.equal(r.checks.stored, true); assert.ok(r.difference.differing > 0);
        const e = await reproduce(after.runNo, "executive"); assert.equal(e.status, "differs"); assert.deepEqual([e.difference, e.resultsHash], [null, null]);
      } finally { await owner.query("UPDATE lt.ds_monitoring SET cohort = $3 WHERE tenant_id = $1 AND loan_id = $2", [T, id, old.cohort]); }
      assert.equal((await reproduce(after.runNo)).status, "reproduced");
    });
    await t("Saved runs: no counts by group for aggregate-only roles, none at all without fair lending access, and only the compliance officer saves", async () => {
      for (const role of ["executive", "risk_manager"]) {
        const r = await run(role, before.runNo); assert.equal(r.groupCountsWithheld, true); for (const m of r.results.models) { assert.equal(m.refN, null); for (const c of m.comparisons) assert.deepEqual([c.n, c.raw, c.refRaw, c.rawDiff, c.se], [null, null, null, null, null]); }
        // One recorded decision later: the difference from the run before would name the applicant's group, even rounded.
        const later = await run(role, after.runNo); assert.deepEqual([later.results, later.withheld], [null, "recorded_decisions"]);
        const listed = (await data(role, { op: "analysis", part: "list" })).body.runs; const x = listed.find((y) => y.runNo === after.runNo); assert.deepEqual([x.family, x.differences, x.withheld], [null, null, "recorded_decisions"]); assert.ok(listed.find((y) => y.runNo === before.runNo).family);
        assert.equal((await save(role, {})).status, 403);
      }
      // A narrow selection is withheld from the same roles by the rule of the Fair Lending page.
      const narrow = await save("compliance_officer", { attributes: ["cohort"], filters: { from: "2026-03-03" } }); assert.equal(narrow.status, 201); assert.ok(narrow.body.run.results);
      for (const role of ["executive", "risk_manager"]) { const n = await run(role, narrow.body.run.runNo); assert.deepEqual([n.results, n.withheld], [null, "selection"]); }
      assert.ok((await run("internal_auditor", narrow.body.run.runNo)).results);
      assert.ok((await run("internal_auditor", after.runNo)).results.models[0].refN > 0);
      for (const role of ["underwriter", "external_examiner"]) for (const q of [{ part: "list" }, { part: "run", id: after.runNo }, { part: "reproduce", id: after.runNo }]) assert.equal((await data(role, { op: "analysis", ...q })).status, 403, role);
    });
    await t("Saving takes the person from the session: no user in the body, no foreign origin, no missing request header", async () => {
      const co = as.compliance_officer; const go = (opts) => co.fetch("/api/data?op=analysis", { method: "POST", body: { params: {} }, ...opts });
      assert.equal((await go({ body: { params: {}, user: "EMP-001" } })).status, 400); assert.equal((await go({ headers: { origin: "https://evil.example" } })).status, 403);
      assert.equal((await go({ headers: { "x-lt-request": null } })).status, 403); assert.equal((await go({ cookies: false })).status, 401);
    });
    await t("Anything but the written default set is labelled exploratory", async () => {
      const one = await save("compliance_officer", { attributes: ["ageBand"], outcomes: ["apr"] }); assert.equal(one.status, 201, one.text.slice(0, 200)); assert.equal(one.body.run.design, D.EXPLORATORY);
      const list = (await data("executive", { op: "analysis", part: "list" })).body; assert.equal(list.runs.find((r) => r.runNo === one.body.run.runNo).design, D.EXPLORATORY); assert.equal(list.runs.find((r) => r.runNo === before.runNo).design, D.STANDARD_ID);
    });
    await t("Fair lending alerts: the example applications reach only roles with loan-level monitoring access", async () => {
      const alerts = async (role) => (await view(role, "overview")).alerts.filter((a) => a.category === "fair_lending"); const co = await alerts("compliance_officer");
      if (co.length) assert.ok(co.some((a) => a.loanIds.length)); for (const role of ["executive", "risk_manager"]) for (const a of await alerts(role)) assert.deepEqual([a.loanIds, a.loanIdsWithheld], [[], true]);
      for (const a of await alerts("underwriter")) assert.ok(!/Cohort/.test(JSON.stringify(a)));
    });
    await t("Another institution's session cannot read these runs", async () => { const b = new Browser(app); await b.demo("compliance_officer", "crfcu"); const r = await b.fetch(`/api/data?op=analysis&part=list`); assert.equal(r.status, 200); assert.ok(!r.text.includes(after.snapshotHash)); });
  } finally { await reset().catch(() => {}); await clean().catch(() => {}); await owner.end(); await app.stop(); await pool?.()?.end?.().catch(() => {}); }
}

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} product tests passed`);
process.exit(fail ? 1 : 0);
