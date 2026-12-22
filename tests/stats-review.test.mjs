// Regression tests for the independent review of the fair-lending statistics. Synthetic data; no database needed.
import assert from "node:assert/strict";
process.env.LT_MASTER_KEY ??= ["test", "master", "x".repeat(32)].join("-"); process.env.LT_ENCOMPASS_MODE = "mock"; process.env.LT_DEMO_MODE = "on";
const d = await import("../server/generated/domain.mjs"); const { createHandler } = await import("../api/data.js"); const { makeAnalysis } = await import("../server/analysis.js");
const { setLogSink } = await import("../server/log.js"); setLogSink(() => {});
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }

const base = d.buildBase("crfcu"); const mon = new Map(base.loans.map((l) => [l.id, l.mon])); const rows = base.loans.map((l) => d.toRow(l, l.mon));
const plain = { ...base, loans: base.loans.map(({ mon: _m, ...l }) => l) }; const state = d.stateFromBase(plain, true);
const dataset = () => ({ state: async () => ({ digest: "a".repeat(64), state, base: state, epoch: 1, seq: 0 }), monitoring: async () => mon, meta: async () => ({ digest: "a".repeat(64) }), eventsForLoan: async () => [] });
const handler = createHandler({ dataset, limiter: async () => true, session: async (req) => ({ tenant: "crfcu", role: req.asRole, user: "EMP-X", userName: "Test", isDemo: true }) });
const get = async (role, q) => { let body = "", status = 0; const res = { setHeader() {}, end(b) { body = b; }, set statusCode(s) { status = s; }, get statusCode() { return status; } }; await handler({ method: "GET", url: "/api/data?" + new URLSearchParams(q), headers: {}, asRole: role }, res); return { status, body: JSON.parse(body) }; };
const LIMITED = ["executive", "risk_manager", "lending_manager", "underwriter", "system_admin", "external_examiner"], FULL = ["compliance_officer", "internal_auditor"];
const run = (p) => d.runAnalysis(rows, d.normalizeParams(p).params); const find = (r, key, g) => r.models.find((m) => m.key === key).comparisons.find((c) => c.group === g);

await t("An alert that names a group does not list its applications to roles without monitoring access", async () => {
  const named = base.alerts.filter((a) => a.category === "fair_lending" && a.loanIds.length); assert.ok(named.length >= 2);
  const C = named.find((a) => /Cohort C/.test(a.title)); assert.ok(C.loanIds.filter((id) => mon.get(id).cohort === "Cohort C").length >= 8, "the list does identify the group");
  for (const role of LIMITED) for (const q of [{ op: "view", name: "overview" }, { op: "view", name: "fairness" }]) {
    const r = await get(role, q); if (r.status !== 200) continue; const fair = r.body.alerts.filter((a) => a.category === "fair_lending");
    assert.ok(fair.length && fair.every((a) => a.loanIds.length === 0), `${role} ${q.name}`); const sees = ["executive", "risk_manager"].includes(role); assert.equal(fair.find((a) => a.id === C.id).loanIdsWithheld, sees || undefined); assert.equal(fair.some((a) => /Cohort/.test(a.title + a.detail)), sees, "only fair lending roles read the content");
    if (q.name !== "fairness") assert.ok(r.body.alerts.some((a) => a.category !== "fair_lending" && a.loanIds.length), "other alerts keep their applications");
  }
  for (const role of FULL) assert.deepEqual((await get(role, { op: "view", name: "overview" })).body.alerts.find((a) => a.id === C.id).loanIds, C.loanIds);
  const linked = async (role) => (await get(role, { op: "view", name: "loan", id: C.loanIds[0] })).body.alerts.map((a) => a.id);
  assert.ok((await linked("compliance_officer")).includes(C.id)); for (const role of ["underwriter", "risk_manager"]) assert.ok(!(await linked(role)).includes(C.id), role);
  assert.equal(base.alerts.find((a) => a.id === C.id).loanIds.length, C.loanIds.length, "the stored alert is not changed");
});
await t("Decline reasons by group are given to aggregate-only roles for the whole portfolio only", async () => {
  // "processing" passes the selection check by quarter, which used to release the reason table for the same quarter
  const q = { op: "view", name: "fairness", attr: "cohort", metric: "processing" }; const quarter = await get("risk_manager", { ...q, to: "2026-03-31" });
  assert.equal(quarter.status, 200); assert.deepEqual(quarter.body.reasons, []); assert.equal(quarter.body.reasonsWithheld, true);
  assert.equal((await get("risk_manager", { ...q, product: "auto" })).body.reasons.length, 0); const all = await get("risk_manager", q); assert.ok(all.body.reasons.length > 5); assert.equal(all.body.reasonsWithheld, false);
  assert.ok((await get("compliance_officer", { ...q, to: "2026-03-31" })).body.reasons.length > 5);
});
await t("A saved run shows aggregate-only roles no counts or raw rates by group, and compliance everything", async () => {
  const stored = run({ outcomes: ["denial", "ai_denial", "apr"], attributes: ["cohort", "ageBand", "sex"], filters: { product: "heloc" }, controls: ["score"] }); const text = JSON.stringify(stored);
  const row = { run_no: 1, method_version: d.METHOD_VERSION, params: "{}", results: text }; const h = makeAnalysis({ dataset: dataset(), withTenant: async (_r, _t, fn) => fn({ query: async () => ({ rows: [row] }) }) });
  const read = async (role) => (await h({ tenant: "crfcu", role, part: "run", params: { id: "1" } }, { method: "GET", headers: {} }))[1].run;
  for (const role of ["executive", "risk_manager"]) {
    const r = await read(role); assert.equal(r.groupCountsWithheld, true);
    for (const m of r.results.models) {
      assert.equal(m.refN, null); assert.equal(m.notProvided, null); assert.ok(m.coefficients.every((c) => c.tier !== "group"));
      assert.ok(m.dropped.every((x) => !["group_not_estimable", "no_monitoring"].includes(x.reason)));
      for (const c of m.comparisons) { for (const k of ["n", "raw", "refRaw", "rawDiff", "se", "effectSe"]) assert.equal(c[k], null, k); for (const w of [...c.warnings, ...m.warnings]) { assert.ok(!["small_group", "few_outcomes", "small_reference"].includes(w.code) || !("n" in w.data)); assert.ok(!/undefined|NaN/.test(d.warningText(w))); } assert.ok(!/undefined|NaN/.test(d.readingText(m, c))); }
      const full = stored.models.find((x) => x.key === m.key); assert.deepEqual(m.comparisons.map((c) => c.signal), full.comparisons.map((c) => c.signal)); assert.equal(m.dropped.reduce((s, x) => s + x.n, 0), full.dropped.reduce((s, x) => s + x.n, 0));
    }
  }
  for (const role of FULL) { const r = await read(role); assert.equal(JSON.stringify(r.results), text); assert.equal(r.groupCountsWithheld, undefined); }
});

await t("Wording: an AI recommendation is not called a denial, and a very wide interval is called one", () => {
  const S1 = run({ outcomes: ["ai_denial", "denial"], attributes: ["cohort"], filters: { from: "2026-04-01" } }); const ai = S1.models.find((m) => m.outcome === "ai_denial");
  const text = d.readingText(ai, find(S1, "ai_denial:cohort", "Cohort B")); assert.match(text, /higher odds of a decline recommendation than Cohort A/); assert.ok(!/very wide/.test(text));
  const hcb = d.buildBase("hcb").loans.map((l) => d.toRow(l, l.mon)); const r = d.runAnalysis(hcb, d.normalizeParams({ outcomes: ["ai_denial"], attributes: ["ageBand"], filters: { from: "2026-04-01" } }).params); const m = r.models[0], c = m.comparisons.find((x) => x.group === "62+");
  assert.ok(c.signal === "difference" && c.orHi / c.orLo > 1000, "19 applicants, marked, with an interval from 13 to over a million"); assert.match(d.readingText(m, c), /interval for the odds ratio is very wide.*p-value is less reliable/);
});
await t("Wording: no result promises that more data would settle it, or that smaller differences would usually be missed", () => {
  const r = run({ outcomes: ["apr"], attributes: ["cohort", "ageBand", "sex"] }); const m = r.models.find((x) => x.attribute === "ageBand"), c = m.comparisons.find((x) => x.group === "Under 40"); assert.ok(c.p < 0.05 && c.signal === "no_difference");
  const text = d.readingText(m, c); assert.ok(!/may settle|usually be missed/.test(text)); assert.match(text, /depends on which comparisons were run together/); assert.match(text, /four times in five/);
});
await t("The gap between groups is measured by distance from equal, and a missing ratio gives no statement", () => {
  assert.equal(d.gapChange(0.7, 0.9), "narrower"); assert.equal(d.gapChange(0.9, 0.7), "wider"); assert.equal(d.gapChange(0.9, 0.905), "similar");
  assert.equal(d.gapChange(1.05, 1.3), "wider", "moving further above 1 used to be reported as a smaller gap"); assert.equal(d.gapChange(null, 0.9), null, "a missing ratio used to count as zero");
});
// Not a fix: documents behaviour that readers must know about.
await t("Documented limit: whether a comparison is marked depends on what else is ticked in the run", () => {
  const alone = find(run({ outcomes: ["apr"], attributes: ["ageBand"] }), "apr:ageBand", "Under 40"), all = find(run({ outcomes: ["denial", "ai_denial", "apr"], attributes: ["cohort", "ageBand", "sex"] }), "apr:ageBand", "Under 40");
  assert.equal(alone.p, all.p); assert.equal(alone.effect, all.effect); assert.equal(alone.signal, "difference"); assert.equal(all.signal, "no_difference");
});

let fail = 0; for (const [n, ok, m] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + m}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} statistics review tests passed`); process.exit(fail ? 1 : 0);
