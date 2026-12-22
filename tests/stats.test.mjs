// Fair-lending regression: numerical accuracy against statsmodels/SciPy, edge cases, sample rules, reproducibility,
// access rules and what the models find in the synthetic data. No database needed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
process.env.LT_MASTER_KEY = "test-master-key-test-master-key-0123456789"; process.env.LT_ENCOMPASS_MODE = "mock"; process.env.LT_DEMO_MODE = "on";
const d = await import("../server/generated/domain.mjs"); const S = d.statsCore;
const { makeAnalysis, compute, snapshotOf, compareResults } = await import("../server/analysis.js");
const { HttpError } = await import("../server/http.js"); const { sha256Hex } = await import("../server/keys.js"); const { createHandler } = await import("../api/data.js"); const { setLogSink } = await import("../server/log.js"); setLogSink(() => {});
const ref = JSON.parse(readFileSync(new URL("./fixtures/stats/reference.json", import.meta.url), "utf8"));

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }
const flat = (a) => Array.from(a).flat();
function close(a, b, tol, what) { const x = flat(a), y = flat(b); assert.equal(x.length, y.length, what); x.forEach((v, i) => { const err = y[i] === 0 ? Math.abs(v) : Math.abs(v - y[i]) / Math.abs(y[i]); assert.ok(err <= tol, `${what}[${i}]: ${v} vs ${y[i]} (relative error ${err.toExponential(1)}, tolerance ${tol})`); }); }

// ---------------------------------------------------------------- reference values (tolerances are relative)
await t("Distributions match SciPy (normal and t two-sided p to 1e-10, critical values to 1e-10)", () => {
  close(ref.normal.map((x) => S.normalTwoSided(x.z)), ref.normal.map((x) => x.p), 1e-10, "normal");
  close(ref.t.map((x) => S.tTwoSided(x.t, x.df)), ref.t.map((x) => x.p), 1e-10, "t"); close(ref.t_crit.map((x) => S.tCritical(x.df)), ref.t_crit.map((x) => x.t), 1e-10, "t critical");
});
await t("Logistic regression matches statsmodels (1e-9) and the published Spector-Mazzeo estimates", () => {
  for (const k of ["logit", "logit_spector"]) { const r = ref[k], f = S.fitLogit(S.fromRows(r.X), r.y); assert.equal(f.status, "ok"); close(f.coef, r.params, 1e-9, k + " coef"); close(f.se, r.bse, 1e-9, k + " se"); close(f.p, r.pvalues, 1e-9, k + " p"); close(f.cov, r.cov, 1e-8, k + " cov"); close([f.logLik, f.pseudoR2], [r.llf, r.prsquared], 1e-9, k + " fit"); close([f.logLikNull], [r.llnull], 1e-12, k + " null"); }
  const f = S.fitLogit(S.fromRows(ref.logit_spector.X), ref.logit_spector.y); close(f.coef, ref.logit_spector.published, 1e-4, "published");
});
await t("OLS with HC3 matches statsmodels (1e-9; Longley 1e-6) and the NIST certified Longley coefficients", () => {
  for (const [k, tol] of [["ols_hc3", 1e-9], ["ols_longley", 1e-6]]) { const r = ref[k], f = S.fitOlsHc3(S.fromRows(r.X), r.y); assert.equal(f.status, "ok"); close(f.coef, r.params, tol, k + " coef"); close(f.se, r.bse, tol, k + " se"); close(f.p, r.pvalues, tol, k + " p"); close([f.r2, f.adjR2, f.sigma], [r.rsquared, r.rsquared_adj, r.sigma], tol, k + " fit"); close(Array.from(f.coef, (b, j) => [b - f.tCrit * f.se[j], b + f.tCrit * f.se[j]]), r.conf_int, tol, k + " interval"); }
  const f = S.fitOlsHc3(S.fromRows(ref.ols_longley.X), ref.ols_longley.y); close(f.coef, ref.ols_longley.nist, 1e-9, "NIST");
});
await t("Average marginal effects match statsmodels (two groups) and a reset-to-reference calculation (three groups)", () => {
  const q = ref.ame_two_group, X = S.fromRows(q.X), e = S.averageMarginalEffect(X, S.fitLogit(X, q.y), q.target, q.set); close([e.est, e.se, e.lo, e.hi], [q.est, q.se, q.lo, q.hi], 1e-9, "two");
  const Z = S.fromRows(ref.logit.X), f = S.fitLogit(Z, ref.logit.y); for (const r of ref.ame_three_group) { const v = S.averageMarginalEffect(Z, f, r.target, r.set); close([v.est, v.se], [r.est, r.se], 1e-9, "three"); }
});
await t("VIF, condition number and Benjamini-Hochberg match (ties, single test and p = 0 included)", () => {
  const X = S.fromRows(ref.logit.X); close(S.vifs(X), ref.vif, 1e-9, "vif"); close([S.conditionNumber(X)], [ref.condition], 1e-9, "condition");
  for (const b of ref.bh) close(S.benjaminiHochberg(b.p), b.adj, 1e-12, "bh"); assert.deepEqual(S.benjaminiHochberg([]), []);
});

// ---------------------------------------------------------------- numerical edge cases
const col = (n, f) => Array.from({ length: n }, (_, i) => [1, f(i)]);
await t("Complete and quasi-complete separation are reported, not estimated", () => {
  const c = S.fitLogit(S.fromRows(col(40, (i) => i)), Array.from({ length: 40 }, (_, i) => +(i >= 20))); assert.equal(c.status, "separation"); assert.ok(Array.from(c.coef).every(Number.isNaN)); assert.ok(c.unstable.includes(1));
  const q = S.fitLogit(S.fromRows(col(60, (i) => +(i < 20))), Array.from({ length: 60 }, (_, i) => (i < 20 ? 1 : i % 2))); assert.equal(q.status, "separation"); assert.deepEqual(q.unstable.includes(1), true);
  assert.equal(S.fitLogit(S.fromRows(col(10, (i) => i)), new Array(10).fill(1)).status, "separation");
});
await t("Near-separation with a finite solution is still estimated", () => { const f = S.fitLogit(S.fromRows(col(40, (i) => i)), Array.from({ length: 40 }, (_, i) => (i === 19 ? 1 : i === 20 ? 0 : +(i >= 20)))); assert.equal(f.status, "ok"); assert.ok(f.coef[1] > 0.5); });
await t("Collinear columns, too few rows and exactly fitted rows are refused", () => {
  const X = S.fromRows(Array.from({ length: 50 }, (_, i) => [1, i % 7, 2 * (i % 7) - 3])); assert.deepEqual(S.independentColumns(X), [true, true, false]);
  assert.equal(S.fitLogit(X, Array.from({ length: 50 }, (_, i) => i % 2)).status, "singular"); assert.equal(S.fitOlsHc3(X, Array.from({ length: 50 }, (_, i) => i)).status, "singular");
  assert.equal(S.fitOlsHc3(S.fromRows([[1, 0]]), [1]).status, "singular"); assert.equal(S.fitOlsHc3(S.fromRows(col(20, (i) => +(i === 0))), Array.from({ length: 20 }, (_, i) => i % 3)).status, "leverage");
});

// ---------------------------------------------------------------- sample rules
const mk = (i, over = {}) => ({ id: `T-${String(i).padStart(4, "0")}`, appAt: Date.UTC(2026, 0, 1 + (i % 80)), product: "auto", branch: "downtown", channel: "branch", score: 640 + ((i * 37) % 120), dti: 25 + ((i * 13) % 20), ltv: null, amount: 9000 + ((i * 791) % 20000), termMonths: 60, income: 50000 + ((i * 977) % 40000), employmentYears: i % 11, utilization: ((i * 7) % 90) / 100, delinq24: i % 3, thinFile: i % 9 === 0, residenceYears: i % 6, policyPass: true, aiRec: "approve", aiScore: 600 + (i % 90), recApr: 6, override: false, exception: false, reviewed: false, final: (i * 7919) % 10 < 4 ? "declined" : "approved", apr: 6 + ((i * 31) % 100) / 50, cohort: i % 2 ? "Cohort A" : "Cohort B", ageBand: "40–61", sex: "Male", ...over });
const many = (n, f = () => ({})) => Array.from({ length: n }, (_, i) => mk(i, f(i)));
const run = (rows, p) => { const v = d.normalizeParams({ attributes: ["cohort"], controls: ["score", "dti"], ...p }); assert.ok(!v.error, v.error); return d.runAnalysis(rows, v.params); };
const drops = (m) => Object.fromEntries(m.dropped.map((x) => [x.reason, x.n]));

await t("Pending, withdrawn and counteroffer applications are left out and counted; counteroffers can be reassigned", () => {
  const rows = many(420, (i) => (i < 5 ? { final: "pending" } : i < 12 ? { final: "withdrawn" } : i < 32 ? { final: "counteroffer" } : i < 40 ? { cohort: "Not provided" } : i < 43 ? { score: null } : {}));
  const m = run(rows).models[0]; assert.deepEqual(drops(m), { counteroffer: 20, no_monitoring: 8, withdrawn: 7, pending: 5, missing_control: 3 }); assert.equal(m.n, 377); assert.equal(m.selected, 420);
  const a = run(rows, { counteroffers: "approved" }).models[0], b = run(rows, { counteroffers: "denied" }).models[0]; assert.equal(a.n, 397); assert.equal(b.events, m.events + 20); assert.equal(a.events, m.events);
  const apr = run(rows, { outcomes: ["apr"] }).models[0]; assert.equal(drops(apr).denied_no_rate, rows.filter((r) => r.final === "declined").length);
});
await t("Small groups: under 10 is refused with its count hidden, few denials is refused, under 30 is estimated with a warning", () => {
  const tiny = run(many(400, (i) => (i < 6 ? { cohort: "Cohort C" } : i < 9 ? { cohort: "Not provided" } : {}))).models[0]; const c = tiny.comparisons.find((x) => x.group === "Cohort C");
  assert.equal(c.reason.code, "group_too_small"); assert.equal(c.n, null); assert.equal(c.p, null); assert.equal(drops(tiny).no_monitoring_or_small_group, 9); assert.equal(tiny.notProvided, null); assert.ok(!JSON.stringify(tiny.dropped).includes("Cohort C"));
  const few = run(many(400, (i) => (i < 40 ? { cohort: "Cohort C", final: i < 3 ? "declined" : "approved" } : {}))).models[0].comparisons[1]; assert.equal(few.reason.code, "group_few_outcomes"); assert.equal(few.oddsRatio, null);
  const small = run(many(400, (i) => (i < 24 ? { cohort: "Cohort C", final: i % 2 ? "declined" : "approved" } : {}))).models[0].comparisons[1]; assert.equal(small.status, "estimated"); assert.deepEqual(small.warnings.map((w) => w.code), ["small_group"]);
  assert.equal(run(many(400, (i) => ({ cohort: i < 6 ? "Cohort A" : "Cohort B" }))).models[0].reason.code, "reference_too_small");
});
await t("Too many variables, controls that determine the group, and controls that predict the outcome give no estimate", () => {
  const v = run(many(70), { controls: ["score", "dti", "income", "amount", "utilization", "employment", "delinq24"] }).models[0]; assert.equal(v.reason.code, "too_many_variables"); assert.ok(v.comparisons.every((c) => c.p === null && c.reason));
  const tied = run(many(400, (i) => ({ branch: i % 2 ? "downtown" : "riverside" })), { controls: ["score", "branch"] }).models[0]; assert.equal(tied.reason.code, "group_tied_to_controls"); assert.deepEqual(tied.reason.data.groups, ["Cohort B"]);
  const sep = run(many(400, (i) => { const x = mk(i); return { final: x.score < 700 ? "declined" : "approved" }; })).models[0]; assert.equal(sep.reason.code, "separation"); assert.ok(sep.comparisons.every((c) => c.oddsRatio === null));
});
await t("Categories with a single outcome, constant and redundant controls are removed and listed", () => {
  const rows = many(400, (i) => (i < 12 ? { channel: "broker", final: "declined" } : i % 3 ? { channel: "dealer" } : {})); const m = run(rows, { controls: ["score", "product", "channel"] }).models[0];
  assert.equal(m.dropped.find((x) => x.reason === "level_same_outcome").detail, "Channel: broker"); assert.equal(m.n, 388); assert.deepEqual(m.removedControls, [{ term: "Product", why: "constant" }]);
  // dropping those rows gives the estimate the full likelihood tends to
  const same = run(rows.slice(12), { controls: ["score", "product", "channel"] }).models[0]; assert.deepEqual(m.comparisons, same.comparisons);
  const red = run(many(400, (i) => ({ channel: i % 3 ? "online" : "branch", branch: i % 3 ? "digital" : "downtown" })), { controls: ["score", "channel", "branch"] }).models[0]; assert.equal(red.removedControls[0].why, "redundant"); assert.equal(red.status, "estimated");
});
await t("Controls from the decision process need an explicit flag and mark the run; cautionary ones mark it too", () => {
  assert.match(d.normalizeParams({ controls: ["score", "ai_score"] }).error, /allowDownstream/);
  const m = run(many(400), { controls: ["score", "ai_score", "residence"], allowDownstream: true }).models[0]; assert.deepEqual(m.warnings.slice(0, 2).map((w) => w.code), ["downstream_controls", "caution_controls"]);
  for (const id of ["ai_score", "ai_rec", "rec_apr", "override", "exception", "reviewed"]) assert.equal(d.variableById(id).tier, "downstream"); assert.ok(d.DEFAULT_CONTROLS.every((id) => d.variableById(id).tier === "standard"));
});
await t("Parameters are validated strictly and filled in canonically", () => {
  for (const bad of [null, [], { x: 1 }, { outcomes: [] }, { outcomes: ["y"] }, { attributes: "cohort" }, { controls: ["race"] }, { references: { cohort: "Z" } }, { references: { race: "A" } }, { filters: { from: "2026-13-01" } }, { filters: { from: "2026-02-30" } }, { filters: { from: "2026-02-02", to: "2026-01-01" } }, { filters: { product: "boat" } }, { filters: { zip: "1" } }, { scoreForm: "x" }, { counteroffers: "maybe" }, { allowDownstream: 1 }]) assert.ok(d.normalizeParams(bad).error, JSON.stringify(bad));
  const a = d.normalizeParams({ controls: ["dti", "score"], attributes: ["sex", "cohort"] }).params, b = d.normalizeParams({ attributes: ["cohort", "sex"], controls: ["score", "dti"], filters: { product: "" } }).params; assert.equal(d.canonical(a), d.canonical(b)); assert.equal(d.canonical(d.normalizeParams(a).params), d.canonical(a));
});

// ---------------------------------------------------------------- the synthetic data and its documented patterns
const base = d.buildBase("crfcu"); const rows = base.loans.map((l) => d.toRow(l, l.mon));
const find = (r, key, g) => r.models.find((m) => m.key === key).comparisons.find((c) => c.group === g);
await t("S1/S3: the v2.5 AI-stage difference for Cohort B is found, narrows at the final decision, and is gone once residence is held equal", () => {
  const p = { outcomes: ["denial", "ai_denial"], controls: undefined, filters: { from: "2026-04-01" } }; const r = run(rows, p), ai = find(r, "ai_denial:cohort", "Cohort B"), fin = find(r, "denial:cohort", "Cohort B");
  assert.equal(ai.signal, "difference"); assert.ok(ai.orLo > 1); assert.ok(fin.effect < ai.effect); assert.equal(fin.signal, "no_difference");
  const c = find(run(rows, { ...p, controls: [...d.DEFAULT_CONTROLS, "residence"] }), "ai_denial:cohort", "Cohort B"); assert.equal(c.signal, "no_difference"); assert.ok(c.orLo < 1);
  assert.equal(find(run(rows, { ...p, filters: { to: "2026-03-31" } }), "ai_denial:cohort", "Cohort B").signal, "no_difference");
});
await t("S2: the Northgate override pattern has the right direction but does not survive adjustment at this sample size", () => { const c = find(run(rows, { controls: ["score", "dti", "delinq24", "utilization"], filters: { product: "auto", branch: "northgate", from: "2025-09-01" } }), "denial:cohort", "Cohort C"); assert.ok(c.oddsRatio > 1.5 && c.p < 0.05 && c.pAdj > 0.05); assert.match(d.readingText({ kind: "logit", effectUnit: "percentage points" }, c), /not after adjusting/); });
await t("S4: Cohort A's higher raw denial rate shrinks once product is held equal", () => { const p = { filters: { to: "2026-03-31" } }; const a = find(run(rows, { ...p, controls: [] }), "denial:cohort", "Cohort B"), b = find(run(rows, { ...p, controls: ["product"] }), "denial:cohort", "Cohort B"); assert.ok(a.effect < -4 && Math.abs(b.effect) < 1.5); });
await t("S5: HELOC applicants aged 62+ are not estimable", () => { const c = find(run(rows, { attributes: ["ageBand"], controls: undefined, filters: { product: "heloc" } }), "denial:ageBand", "62+"); assert.equal(c.status, "not_estimable"); });
await t("Sex, age and note APR, where nothing was planted, show no adjusted difference", () => { const r = run(rows, { outcomes: ["denial", "apr"], attributes: ["cohort", "ageBand", "sex"], controls: undefined }); assert.equal(r.family.tested, 10); assert.ok(r.models.every((m) => m.comparisons.every((c) => c.signal === "no_difference"))); });

// ---------------------------------------------------------------- reproducibility, storage and access
await t("Results do not depend on row order, repeat exactly and carry 6 significant digits", () => {
  const { params } = d.normalizeParams({}); const a = d.canonical(d.runAnalysis(rows, params)), b = d.canonical(d.runAnalysis([...rows].reverse(), params)); assert.equal(a, b);
  const walk = (v) => { if (typeof v === "number") { assert.ok(Number.isFinite(v) && !Object.is(v, -0)); assert.ok(Number.isInteger(v) || v === Number(v.toPrecision(6))); } else if (v && typeof v === "object") Object.values(v).forEach(walk); }; walk(JSON.parse(a));
  assert.deepEqual([d.round(-0), d.round(NaN), d.round(Infinity), d.round(1.23456789)], [0, null, null, 1.23457]);
});
const DIGEST = "a".repeat(64); const loans = base.loans.map(({ mon: _m, ...l }) => l), mon = new Map(base.loans.map((l) => [l.id, l.mon]));
const live = { loans, loanById: new Map(loans.map((l) => [l.id, l])), journal: [] }, entry = { digest: DIGEST, state: live, base: live, epoch: 1, seq: 0 };
const ds = (over = {}) => { const x = { meta: async () => ({ digest: DIGEST }), state: async () => entry, monitoring: async () => mon, databaseVerification: async () => ({ ok: true }), ...over }; return { stateAt: async (_t, p) => (p.digest === DIGEST ? { entry, state: live, monitoring: await x.monitoring() } : { entry, problem: "dataset_replaced" }), ...x }; };
function fakeDb() { const saved = []; return { saved, withTenant: async (role, tenant, fn) => { assert.equal(role, "app"); return fn({ query: async (sql, p = []) => {
  if (sql.includes("record_analysis_run")) { const r = { tenant, run_no: saved.length + 1, method_version: p[0], params: p[1], params_sha256: sha256Hex(p[1]), dataset_digest: p[2], snapshot_hash: p[3], snapshot_key_id: p[4], rows_selected: p[5], results: p[6], results_sha256: sha256Hex(p[6]), runtime: p[7], created_by: p[8], created_role: p[9], identity_source: p[10], design: p[11], workspace_epoch: p[12], workspace_seq: p[13], workspace_action: p[14], workspace_decisions: p[15], created_at: new Date().toISOString() }; saved.push(r); return { rows: [{ out_run_no: r.run_no, out_results_sha256: r.results_sha256 }] }; }
  const mine = saved.filter((r) => r.tenant === tenant); if (sql.includes("count(*)")) return { rows: [{ n: mine.length }] }; return { rows: sql.includes("WHERE run_no") ? mine.filter((r) => r.run_no === p[0]) : [...mine].reverse() }; } }); } }; }
const post = (body, headers = {}) => ({ method: "POST", headers: { host: "app.example", origin: "https://app.example", "content-type": "application/json", ...headers }, rawBody: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) }); const GET = { method: "GET", headers: {} };
const ctx = (role, part, id, tenant = "crfcu") => ({ tenant, role, user: d.DEMO_USER_FOR_ROLE[role], isDemo: true, part, params: { id } });

await t("Save, read and reproduce: identical data gives 'reproduced'; changed data gives 'differs' with the reason", async () => {
  const db = fakeDb(); const h = makeAnalysis({ dataset: ds(), withTenant: db.withTenant }); const [st, out] = await h(ctx("compliance_officer"), post({ params: { attributes: ["cohort"] } }));
  assert.equal(st, 201); assert.equal(out.run.createdBy, "EMP-302"); assert.equal(out.run.identitySource, "demo");
  const [, ok] = await h(ctx("internal_auditor", "reproduce", "1"), GET); assert.equal(ok.status, "reproduced"); assert.ok(Object.values(ok.checks).every(Boolean)); assert.deepEqual(ok.reasons, []); assert.deepEqual(out.run.workspace, { epoch: 1, seq: 0, action: null, decisions: 0 });
  const moved = new Map(mon); const [x, y] = loans.filter((l) => l.final === "declined" && ["Cohort A", "Cohort B"].includes(mon.get(l.id).cohort)); moved.set(x.id, { ...mon.get(x.id), cohort: "Cohort C" }); void y;
  const [, bad] = await makeAnalysis({ dataset: ds({ monitoring: async () => moved }), withTenant: db.withTenant })(ctx("compliance_officer", "reproduce", "1"), GET); assert.equal(bad.status, "differs"); assert.equal(bad.checks.dataset, true); assert.equal(bad.checks.snapshot, false); assert.ok(bad.difference.differing > 0); assert.deepEqual(bad.reasons, ["records_altered"]);
  db.saved[0].results = db.saved[0].results.replace('"n":', '"n" :'); const [, alt] = await h(ctx("compliance_officer", "reproduce", "1"), GET); assert.equal(alt.checks.stored, false); assert.ok(alt.reasons.includes("record_altered")); assert.equal(alt.status, "differs");
  assert.equal((await h(ctx("compliance_officer", "run", "1", "hcb"), GET))[0], 404); assert.equal((await h(ctx("compliance_officer", "run", "1; drop"), GET))[0], 400);
});
await t("A saved run contains no application ids or loan-level values, and the snapshot fingerprint is keyed", async () => {
  const db = fakeDb(); await makeAnalysis({ dataset: ds(), withTenant: db.withTenant })(ctx("compliance_officer"), post({ params: { outcomes: ["denial", "ai_denial", "apr"] } })); const text = JSON.stringify(db.saved[0]);
  assert.ok(!/(LN|HB|BR)-[A-Z0-9]{4,}/.test(text)); assert.ok(db.saved[0].results.length < 100_000);
  const sel = rows.slice(0, 3), plain = sha256Hex(sel.map((r) => d.canonical(d.rowValues(r))).join("\n")); assert.notEqual(snapshotOf(DIGEST, sel), plain); const k = process.env.LT_MASTER_KEY, one = snapshotOf(DIGEST, sel); process.env.LT_MASTER_KEY = "another-master-key-another-master-key-01234"; assert.notEqual(snapshotOf(DIGEST, sel), one); process.env.LT_MASTER_KEY = k; assert.equal(snapshotOf(DIGEST, sel), one);
});
await t("Access: viewing needs aggregate permission; saving needs fairness management", async () => {
  const h = makeAnalysis({ dataset: ds(), withTenant: fakeDb().withTenant }); const code = async (r, req, part = "list") => (await h(ctx(r, part), req))[0];
  for (const r of ["executive", "compliance_officer", "risk_manager", "internal_auditor"]) assert.equal(await code(r, GET), 200, r);
  for (const r of ["system_admin", "lending_manager", "underwriter", "external_examiner"]) assert.equal(await code(r, GET), 403, r);
  for (const r of ["executive", "risk_manager", "internal_auditor", "system_admin", "underwriter"]) assert.equal(await code(r, post({ params: {} })), 403, r);
  const named = await h(ctx("compliance_officer"), post({ params: { attributes: ["sex"] }, user: "EMP-701" })); assert.equal(named[0], 400, "nobody can name another person in the request");
});
await t("Saving checks content type, size, JSON shape and rate limit", async () => {
  const h = makeAnalysis({ dataset: ds(), withTenant: fakeDb().withTenant }); const c = ctx("compliance_officer"); const code = async (req, x = h) => (await x(c, req))[0]; const ok = { params: {} };
  assert.equal(await code(post(ok, { "content-type": "text/plain" })), 415); assert.equal(await code(post({ params: {}, pad: "x".repeat(9000) })), 413); assert.equal(await code(post("{")), 400); assert.equal(await code(post('{"params":{"__proto__":{}}}')), 400); assert.equal(await code(post({ params: {}, role: "x" })), 400); assert.equal(await code(post([])), 400);
  assert.equal(await code(post(ok), makeAnalysis({ dataset: ds(), withTenant: fakeDb().withTenant, limiter: async () => false })), 429);
});
await t("A dataset reload during the computation is refused; numeric differences are measured", async () => {
  let n = 0; await assert.rejects(compute(ds({ meta: async () => ({ digest: String(n++) }) }), "crfcu", d.normalizeParams({ attributes: ["sex"] }).params), /changed while/);
  assert.deepEqual(compareResults({ a: [1, 2], b: "x" }, { a: [1, 2.2], b: "x" }).paths, ["a.1"]); assert.equal(compareResults({ a: 1 }, { a: null }).maxRelative, null);
});
await t("/api/data accepts POST only for op=analysis, from our own page and with a session", async () => {
  const session = async (req) => { if (!req.asRole) throw new HttpError(401, "authentication_required"); return { tenant: "crfcu", role: req.asRole, user: "EMP-302", userName: "Test", isDemo: true }; };
  const h = createHandler({ dataset: ds, limiter: async () => true, withTenant: fakeDb().withTenant, session }); const own = { host: "localhost", origin: "http://localhost", "x-lt-request": "1" };
  const call = async (method, query, role = "compliance_officer", headers = own) => { const res = { setHeader() {}, end(b) { this.body = JSON.parse(b); } }; await h({ ...post({ params: { attributes: ["sex"] } }, headers), method, query, url: "/", asRole: role }, res); return [res.statusCode, res.body]; };
  assert.equal((await call("POST", { op: "view", name: "fairness" }))[0], 405); assert.equal((await call("DELETE", { op: "analysis" }))[0], 405); assert.equal((await call("GET", { op: "analysis", part: "list" }, "underwriter"))[0], 403);
  const [st, b] = await call("POST", { op: "analysis", tenant: "hcb", role: "system_admin" }); assert.equal(st, 201); assert.equal(b.run.createdBy, "EMP-302"); assert.equal(b.run.createdRole, "compliance_officer"); assert.equal(b.tenant, "crfcu");
  assert.equal((await call("POST", { op: "analysis" }, null))[0], 401); assert.equal((await call("POST", { op: "analysis" }, null, { ...own, "x-lt-role": "compliance_officer" }))[0], 401, "a role header is ignored");
  for (const bad of [{ ...own, origin: "https://evil.example" }, { ...own, origin: undefined }, { ...own, origin: "null" }, { ...own, "sec-fetch-site": "cross-site" }, { host: "localhost", origin: "http://localhost", "x-lt-request": undefined }]) assert.equal((await call("POST", { op: "analysis" }, "compliance_officer", bad))[0], 403, JSON.stringify(bad));
});
await t("Standard set: empty parameters mean the standard set; any other choice is exploratory", async () => {
  const of = (p) => d.designOf(d.normalizeParams(p).params); assert.equal(of({}), "standard-1"); assert.equal(of(d.defaultParams()), "standard-1"); assert.equal(of({ controls: [...d.DEFAULT_CONTROLS].reverse(), attributes: ["sex", "cohort", "ageBand"] }), "standard-1", "order does not matter");
  for (const p of [{ outcomes: ["apr"] }, { attributes: ["ageBand"] }, { references: { cohort: "Cohort B" } }, { controls: ["score"] }, { scoreForm: "bands" }, { counteroffers: "denied" }, { filters: { product: "auto" } }, { filters: { from: "2026-01-01" } }]) assert.equal(of(p), "exploratory", JSON.stringify(p));
  const db = fakeDb(), h = makeAnalysis({ dataset: ds(), withTenant: db.withTenant }); const [, a] = await h(ctx("compliance_officer"), post({})); assert.equal(a.run.design, "standard-1"); assert.equal(a.run.results.family.planned, 15); const [, b] = await h(ctx("compliance_officer"), post({ params: { outcomes: ["apr"], attributes: ["ageBand"] } })); assert.equal(b.run.design, "exploratory");
});
await t("Every stored code has wording, and no wording states a legal conclusion", () => {
  const src = readFileSync(new URL("../src/data/stats/analysis.ts", import.meta.url), "utf8"), text = ["../src/data/stats/explain.ts", "../src/ui/pages/regression.tsx"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
  for (const w of ["small_group", "few_outcomes", "group_vif", "small_reference", "low_per_variable", "high_condition", "many_not_provided", "referrals_excluded", "downstream_controls", "caution_controls"]) { assert.ok(src.includes(w.replace(/_controls$/, "")), w); assert.notEqual(d.warningText({ code: w }), w); }
  for (const c of ["group_too_small", "group_few_outcomes", "reference_too_small", "reference_few_outcomes", "no_group_left", "too_few_rows", "too_many_variables", "group_tied_to_controls", "collinear", "separation", "no_convergence", "leverage"]) assert.ok(!d.reasonText({ code: c, data: {} }).startsWith("Not estimable ("), c);
  assert.ok(!/discriminat|violat|illegal|unlawful|disparate/i.test(text));
});

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} fair-lending statistics tests passed`);
if (fail) process.exit(1);
