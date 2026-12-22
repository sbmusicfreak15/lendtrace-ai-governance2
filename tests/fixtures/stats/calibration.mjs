// Does the method behave as stated? Two seeded simulations (about a minute):
//   1. Null: shuffle group labels, so no true difference exists, and count how often the run marks one.
//   2. Known effect: simulate decisions with a fixed log odds ratio and count how often the 95% interval contains it.
// Usage: node tests/fixtures/stats/calibration.mjs [simulations]
const d = await import("../../../server/generated/domain.mjs"); const { statsCore: S } = d;
const N = Number(process.argv[2] ?? 1000); let seed = 20261222;
const rnd = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const normal = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
const rows = d.buildBase("hcb").loans.map((l) => d.toRow(l, l.mon)); const { params } = d.normalizeParams({ outcomes: ["denial", "apr"] });
const hit = {}; let tests = 0, any = 0;
for (let s = 0; s < N; s++) {
  const mon = rows.map((r) => [r.cohort, r.ageBand, r.sex]); for (let i = mon.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [mon[i], mon[j]] = [mon[j], mon[i]]; }
  const res = d.runAnalysis(rows.map((r, i) => ({ ...r, cohort: mon[i][0], ageBand: mon[i][1], sex: mon[i][2] })), params); let marked = false;
  for (const m of res.models) for (const c of m.comparisons) if (c.p != null) { tests++; const h = (hit[m.outcome] ??= { n: 0, k: 0 }); h.n++; if (c.p < 0.05) h.k++; if (c.signal === "difference") marked = true; }
  if (marked) any++;
}
for (const [o, h] of Object.entries(hit)) console.log(`null, ${o}: unadjusted p < 0.05 in ${((100 * h.k) / h.n).toFixed(1)}% of ${h.n} tests (expected 5%)`);
console.log(`null, whole run: a difference marked in ${((100 * any) / N).toFixed(1)}% of ${N} runs of ${tests / N} tests (expected at most about 5%)`);
const beta = [-0.4, -0.8, 0.5, 0.6]; let cover = 0, sum = 0, coverB = 0;
for (let s = 0; s < N; s++) {
  const X = [], y = [], z = [];
  for (let i = 0; i < 600; i++) { const x = [1, normal(), normal(), rnd() < 0.3 ? 1 : 0]; const e = x.reduce((a, v, j) => a + v * beta[j], 0); X.push(x); y.push(rnd() < 1 / (1 + Math.exp(-e)) ? 1 : 0); z.push(e + normal() * (0.3 + 0.5 * Math.abs(x[1]) + 0.5 * x[3])); }
  const M = S.fromRows(X), f = S.fitLogit(M, y), o = S.fitOlsHc3(M, z);
  if (Math.abs(f.coef[3] - 0.6) <= S.Z975 * f.se[3]) cover++; sum += f.coef[3]; if (Math.abs(o.coef[3] - 0.6) <= o.tCrit * o.se[3]) coverB++;
}
console.log(`known effect 0.6: logistic mean estimate ${(sum / N).toFixed(3)}, 95% interval contains it in ${((100 * cover) / N).toFixed(1)}%; OLS with HC3 under unequal variance ${((100 * coverB) / N).toFixed(1)}% (${N} simulations)`);
