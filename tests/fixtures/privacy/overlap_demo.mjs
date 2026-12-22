// Can a role limited to aggregates work out one applicant's monitoring data by subtracting two allowed answers?
// Before: each selection only needed at least 5 applications in every group. After: fixed safe tables
// (aggregateSelectionIssue in src/data/analytics.ts). Uses the synthetic generator only.
//   node scripts/build-server.mjs && node tests/fixtures/privacy/overlap_demo.mjs [tenant]
const d = await import("../../../server/generated/domain.mjs"); const DAY = 86_400_000, FLOOR = 5;
const tenant = process.argv[2] ?? "crfcu"; const s = d.stateFromBase(d.buildBase(tenant), true); const agg = d.accessFor("risk_manager");
const loans = s.loans.filter((l) => l.final !== "pending" && l.final !== "withdrawn").sort((a, b) => a.appAt - b.appAt); const iso = (t) => new Date(t).toISOString().slice(0, 10);
const attrs = ["cohort", "ageBand", "sex"], products = [undefined, ...new Set(loans.map((l) => l.product))], branches = [undefined, ...new Set(loans.map((l) => l.branch))];
const count = (ls, attr) => { const m = {}; for (const l of ls) m[l.mon[attr]] = (m[l.mon[attr]] ?? 0) + 1; return m; }; const okBefore = (m) => Object.keys(m).length > 1 && Object.values(m).every((n) => n >= FLOOR);

// The attack: ask for "start to day D" and "start to day D-1". If one application was decided in between, the group
// whose count went up by one is that applicant's group. The date, product and branch are on the ordinary loan list.
const exposed = Object.fromEntries(attrs.map((a) => [a, new Set()])); let example = null;
for (const attr of attrs) for (const product of products) for (const branch of branches) {
  const ls = loans.filter((l) => (!product || l.product === product) && (!branch || l.branch === branch)); const days = Map.groupBy ? Map.groupBy(ls, (l) => iso(l.appAt)) : ls.reduce((m, l) => m.set(iso(l.appAt), [...(m.get(iso(l.appAt)) ?? []), l]), new Map());
  const m = {}; let was = false;
  for (const [day, group] of days) { const before = { ...m }; for (const l of group) m[l.mon[attr]] = (m[l.mon[attr]] ?? 0) + 1; const now = okBefore(m); if (now && was && group.length === 1) { exposed[attr].add(group[0].id); example ??= { attr, product, branch, day, before, after: { ...m }, id: group[0].id, value: group[0].mon[attr] }; } was = now; }
}
console.log(`${tenant}: ${loans.length} decided applications\n\nBefore (minimum of ${FLOOR} per group on each selection)`);
for (const a of attrs) console.log(`  ${a}: ${exposed[a].size} applicants exposed (${((100 * exposed[a].size) / loans.length).toFixed(0)}%)`);
if (example) console.log(`  Example: ${example.product ?? "all products"}, ${example.branch ?? "all branches"}, to ${iso(Date.parse(example.day) - DAY)}: ${JSON.stringify(example.before)}\n           same, to ${example.day}: ${JSON.stringify(example.after)}\n           the difference is ${example.id}: ${example.value}`);

// After: every selection these roles may still make, and the smallest nonzero count left by subtracting any two.
let allowed = 0, tried = 0, smallest = Infinity, pairs = 0; const Q = d.REPORTING_QUARTERS;
for (const attr of attrs) {
  const sel = [];
  for (const [product, branch] of [...products.map((p) => [p, undefined]), ...branches.slice(1).map((b) => [undefined, b])]) for (const [i, j] of [[null, null], ...Q.flatMap((_, a) => Q.slice(a).map((_, b) => [a, a + b]))]) {
    const p = { product, branch, from: i == null ? undefined : Q[i].from, to: j == null ? undefined : Q[j].to }; tried++;
    if (d.aggregateSelectionIssue(s, p, attr, "approval")) continue; allowed++;
    sel.push(new Set(loans.filter((l) => (!product || l.product === product) && (!branch || l.branch === branch) && (i == null || (iso(l.appAt) >= p.from && iso(l.appAt) <= p.to)))));
  }
  const byGroup = (set) => count([...set], attr);
  for (const A of sel) for (const B of sel) if (A !== B && B.size < A.size) { const rest = [...A].filter((l) => !B.has(l)); if (rest.length === A.size - B.size && rest.length) { pairs++; for (const n of Object.values(byGroup(rest))) smallest = Math.min(smallest, n); } }
}
let refused = 0; const [x] = loans.slice(200, 201); for (const p of [{ to: iso(x.appAt) }, { product: x.product, branch: x.branch }, { from: "2026-04-02" }]) if (d.fairnessView(s, { attr: "sex", ...p }, agg).error) refused++;
console.log(`\nAfter (fixed safe tables)\n  ${allowed} of ${tried} table selections allowed; ${refused}/3 arbitrary selections refused by the view\n  ${pairs} nested pairs subtracted; smallest group left over: ${smallest} applications (floor ${FLOOR})`);
process.exitCode = smallest < FLOOR || refused < 3 ? 1 : 0;
