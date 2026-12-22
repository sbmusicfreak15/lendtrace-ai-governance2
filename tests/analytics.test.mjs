// Analytics shown to compliance users: controlled comparisons, notice timing, dashboard scope, measured turnaround,
// selections open to aggregate-only roles, and legal wording. No database needed.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
const d = await import("../server/generated/domain.mjs");
const ref = JSON.parse(readFileSync(new URL("./fixtures/stats/reference.json", import.meta.url), "utf8")).stratified;
const results = []; async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }
const base = d.buildBase("crfcu"), s = d.stateFromBase(base, true), DAY = 86_400_000; const role = (r) => d.accessFor(r); const CO = role("compliance_officer"), EX = role("executive"), RM = role("risk_manager");
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} vs ${b}`);

await t("Controlled comparison: estimate, interval and p match statsmodels; thin strata are ignored", () => {
  const c = d.stratifiedDifference(ref.strata); assert.equal(c.strata, ref.used); near(c.diff, ref.diff); near(c.lo, ref.lo); near(c.hi, ref.hi); near(c.p, ref.p);
  const none = d.stratifiedDifference([[[1, 0], [1, 0, 1]]]); assert.ok(Number.isNaN(none.diff)); assert.equal(none.p, null); const same = d.stratifiedDifference([[[1, 1, 1], [1, 1, 1, 1]]]); assert.equal(same.diff, 0); assert.equal(same.p, 1);
});
await t("Controlled comparison: the reading follows the test and the review threshold, never the size of the shrinkage", () => {
  for (const attr of ["cohort", "ageBand", "sex"]) for (const metric of ["approval", "denial", "apr"]) for (const control of ["product", "product_score_dti"]) for (const r of [d.fairnessView(s, { attr, metric, control }, CO)].flatMap((v) => [v.ai, v.fin])) for (const c of r.controlled) {
    const text = d.controlledReading(c, false); if (c.verdict === "insufficient") continue;
    assert.equal(c.p >= 0.05, c.verdict === "no_difference"); assert.equal(c.lo <= 0 && c.hi >= 0, c.p >= 0.05, "interval and p agree"); if (c.p >= 0.05) assert.match(text, /^No statistical difference/);
  }
  const small = d.fairnessView(s, { control: "product_score_dti" }, CO).fin.controlled.find((c) => c.group === "Cohort B"); assert.ok(Math.abs(small.diff) < 0.01 && small.p > 0.5); assert.equal(small.verdict, "no_difference");
  const ai = d.fairnessView(s, { control: "product_score_dti", from: "2026-04-01" }, CO).ai.controlled.find((c) => c.group === "Cohort B"); assert.equal(ai.verdict, "difference"); assert.ok(ai.hi < 0);
  assert.equal(d.fairnessView(s, { attr: "ageBand", product: "heloc", control: "product_score" }, CO).fin.controlled.find((c) => c.group === "62+").verdict, "insufficient");
  assert.ok(!/persists after controls/i.test(readFileSync(new URL("../src/ui/pages/fairness.tsx", import.meta.url), "utf8")));
});
await t("Notice timing: over 30 days from receipt is a prompt to check completion, separate from the decision rule", () => {
  const l0 = s.loans.find((l) => l.final === "declined" && l.noticeId && !d.aaAnalysis(s, l, s.thresholds).issues.some((i) => i.issue.startsWith("late"))); const n0 = s.notices.find((n) => n.id === l0.noticeId);
  const at = (decide, notice) => { const l = { ...l0, finalAt: l0.appAt + decide * DAY }; const n = notice == null ? null : { ...n0, issuedAt: l0.appAt + notice * DAY }; if (!n) l.noticeId = undefined; return d.aaAnalysis({ ...s, notices: n ? [n] : [] }, l, s.thresholds).issues; }; const has = (i, k) => i.some((x) => x.issue === k);
  let i = at(40, 41); assert.ok(has(i, "late_from_receipt") && !has(i, "late_notice"), "late decision, prompt notice"); const text = i.find((x) => x.issue === "late_from_receipt").detail; assert.match(text, /completed application/); assert.match(text, /do not say when/); assert.ok(!/violat|unlawful|non-?complian/i.test(text));
  i = at(1, 29.9); assert.ok(!has(i, "late_from_receipt") && !has(i, "late_notice")); i = at(1, 30); assert.ok(!has(i, "late_from_receipt"), "day 30 is inside the period"); i = at(1, 35); assert.ok(has(i, "late_from_receipt") && has(i, "late_notice"));
  i = at(1, null); assert.ok(has(i, "late_from_receipt") === ((Date.UTC(2026, 11, 1, 17) - l0.appAt) / DAY > 30));
  const v = d.adverseView(s, {}); assert.deepEqual(v.timing, { limit: 30, decidedLate: 0, pendingLate: 0 }); assert.equal(v.counts.late_from_receipt, 49); assert.equal(d.adverseView(s, { issue: "late_from_receipt" }).total, 49);
});
await t("Overview: application and event counts follow the product filter; institution-wide counts do not and are labeled", () => {
  const all = d.dashboard(s, {}).kpi, auto = d.dashboard(s, { product: "auto" }).kpi; assert.ok(auto.interactions < all.interactions);
  const ids = new Set(s.loans.filter((l) => l.product === "auto").map((l) => l.id)); assert.equal(auto.interactions, s.events.filter((e) => e.systemId && e.loanId && ids.has(e.loanId) && ["ai_model_execution", "document_analysis", "automated_recommendation"].includes(e.type)).length);
  for (const k of ["fairOpen", "openInvestigations", "modelAlerts", "avgInvestigationDays"]) assert.equal(auto[k], all[k], k);
  const src = readFileSync(new URL("../src/ui/pages/overview.tsx", import.meta.url), "utf8"); for (const x of ["open review signals", "open complaints", "critical / high / moderate / low", "closed complaints", "AI systems by risk classification"]) assert.match(src, new RegExp(x + ", institution-wide"), x);
  assert.equal((readFileSync(new URL("../src/data/reports.ts", import.meta.url), "utf8").match(/\(institution-wide\)"/g) ?? []).length, 3);
});
await t("Model risk: turnaround is computed from the records", () => {
  assert.deepEqual([d.percentile([], 0.95), d.percentile([5], 0.95), d.percentile(Array.from({ length: 100 }, (_, i) => 100 - i), 0.95)], [null, 5, 95]);
  const rows = d.modelRiskView(s, { system: "AIS-002" }).rows; const ls = s.loans.filter((l) => l.modelVersionId === rows[0].mv.id && !["pending", "withdrawn"].includes(l.final)).map((l) => (l.aiAt - l.appAt) / 60000).sort((a, b) => a - b); assert.equal(rows[0].turnaroundP95, ls[Math.ceil(0.95 * ls.length) - 1]); assert.ok(!("latency" in rows[0]));
});
await t("Aggregate-only roles: subtracting any two allowed selections never isolates fewer than 5 applications", () => {
  const Q = d.REPORTING_QUARTERS, dec = s.loans.filter((l) => !["pending", "withdrawn"].includes(l.final)); let sets = 0;
  for (const attr of ["cohort", "ageBand", "sex"]) for (const [k, vals] of [[null, [null]], ["product", ["auto", "personal", "card", "heloc", "mortgage"]], ["branch", ["downtown", "northgate", "riverside", "lakeview", "digital"]]]) for (const v of vals) {
    const p = { ...(k ? { [k]: v } : {}), from: Q[0].from }; if (d.aggregateSelectionIssue(s, p, attr, "approval")) continue;
    for (const q of Q) for (const out of ["approved", "other"]) { const n = {}; for (const l of dec) { const day = new Date(l.appAt).toISOString().slice(0, 10); if ((!k || l[k] === v) && day >= q.from && day <= q.to && (["approved", "counteroffer"].includes(l.final) === (out === "approved"))) n[l.mon[attr]] = (n[l.mon[attr]] ?? 0) + 1; } sets++; assert.ok(Object.values(n).every((x) => x >= d.MIN_AGGREGATE_GROUP) && Object.keys(n).length > 1, JSON.stringify([attr, k, v, q.label, out, n])); }
  }
  assert.ok(sets > 0);
});
await t("Aggregate-only roles: arbitrary dates and combined filters are refused with a reason; defaults still work; protected roles are unrestricted", () => {
  for (const a of [EX, RM]) { for (const p of [{ from: "2026-04-02" }, { to: "2026-05-15" }, { product: "auto", branch: "northgate" }, { attr: "ageBand", product: "heloc" }]) { const v = d.fairnessView(s, p, a); assert.equal(v.error, "selection_too_small", JSON.stringify(p)); assert.ok(v.reason.length > 40); } for (const attr of ["cohort", "ageBand", "sex"]) assert.ok(!d.fairnessView(s, { attr }, a).error); }
  assert.ok(!d.fairnessView(s, { from: "2026-04-02", product: "auto", branch: "northgate" }, CO).error);
  const v = d.fairnessView(s, { control: "product" }, EX); assert.ok(v.fin.controlled.every((c) => Number.isNaN(c.usedN) && Number.isNaN(c.strata))); assert.ok(v.trend.every((r) => !Object.keys(r).some((k) => k.endsWith("_n"))));
  assert.equal(d.fairnessView(s, { attr: "sex" }, EX).trendWithheld, true); assert.deepEqual(d.fairnessView(s, { attr: "sex" }, EX).trend, []); assert.equal(d.fairnessView(s, { attr: "sex" }, CO).trendWithheld, false);
});
await t("Sandbox: cohort results for custom thresholds only for roles with protected access", () => {
  assert.equal(d.sandboxView(s, {}, RM).byG.length, 3); const v = d.sandboxView(s, { approve: "651" }, RM); assert.equal(v.byG.length, 0); assert.equal(v.byGWithheld, true); assert.ok(v.approve > 0); assert.equal(d.sandboxView(s, { approve: "651" }, CO).byG.length, 3);
});
await t("Wording: no screen, report or guide treats a ratio or a statistical difference as a legal test", () => {
  const files = [...readdirSync(new URL("../src/ui/pages", import.meta.url)).map((f) => "../src/ui/pages/" + f), "../src/ui/app.tsx", "../src/ui/tour.tsx", "../src/data/reports.ts", "../src/data/analytics.ts", "../README.md", "../docs/PRD.md"];
  for (const f of files) assert.ok(!/adverse[- ]impact ratio|four-fifths|80% rule|potentially discriminatory|proves? discrimination|disparate[- ]impact analysis/i.test(readFileSync(new URL(f, import.meta.url), "utf8")), f);
  assert.match(readFileSync(new URL("../docs/FAIR-LENDING-METHODS.md", import.meta.url), "utf8"), /does not provide that the 'effects test' applies/);
});

await t("Fair Lending page: data from a previous attribute or metric is never rendered under the new one", () => { assert.match(readFileSync(new URL("../src/ui/pages/fairness.tsx", import.meta.url), "utf8"), /v\.data\?\.attr === attr && v\.data\?\.metric === metric/); const v = d.fairnessView(s, { attr: "sex", metric: "apr" }, CO); assert.deepEqual([v.attr, v.metric], ["sex", "apr"]); });

let fail = 0; for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} analytics tests passed`); if (fail) process.exit(1);
