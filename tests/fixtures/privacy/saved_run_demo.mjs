// Do rounded estimates without counts protect an applicant when two saved runs are one recorded decision apart?
// They do not, which is why roles limited to aggregates get no results for runs that include later decisions
// (withheldFor in server/analysis.js). Uses the synthetic generator only.
//   node scripts/build-server.mjs && node tests/fixtures/privacy/saved_run_demo.mjs
const d = await import("../../../server/generated/domain.mjs"); const { params } = d.normalizeParams({});
for (const tenant of ["crfcu", "hcb"]) {
  const loans = d.buildBase(tenant).loans; const shown = (ls) => d.aggregateResults(d.runAnalysis(d.selectRows(ls.map((l) => d.toRow(l, l.mon)), params), params)); const before = shown(loans);
  const model = (r, attr) => r.models.find((m) => m.outcome === "denial" && m.attribute === attr); let guesses = 0, right = 0; const pending = loans.filter((l) => l.final === "pending");
  for (const l of pending) {
    const after = shown(loans.map((x) => (x === l ? { ...x, final: "declined" } : x)));
    for (const attr of ["cohort", "ageBand", "sex"]) {
      // A new denial raises the estimate of its own group, or lowers every estimate when it is in the reference group.
      const a = model(before, attr), b = model(after, attr); const move = a.comparisons.map((x, i) => { const y = b.comparisons[i]; return { group: x.group, by: y.oddsRatio - x.oddsRatio + (y.effectLo + y.effectHi - x.effectLo - x.effectHi) }; }).sort((x, y) => y.by - x.by);
      const guess = a.n === b.n ? "Not provided" : move[0].by > 0 ? move[0].group : move.at(-1).by < 0 ? a.reference : null; if (guess) { guesses++; if (guess === l.mon[attr]) right++; }
    }
  }
  console.log(`${tenant}: ${pending.length} pending applications declined one at a time, ${guesses} guesses at a group, ${right} right`);
}
