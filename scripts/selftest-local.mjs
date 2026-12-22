// Runs the preview self-test against DATABASE_URL from the command line (local or CI databases only).
const { runSelftest } = await import("../server/selftest.js");
const r = await runSelftest();
for (const x of r.results) console.log(`${x.notTested ? "SKIP" : x.ok ? "PASS" : "FAIL"}  ${x.name}${x.ok && !x.notTested ? "" : " — " + x.detail}`);
for (const s of r.externalServices) console.log(`${s.exercised ? "CALLED" : "NOT EXERCISED"}  ${s.service}${s.why ? " — " + s.why : ""}`);
console.log(`${r.passed}/${r.passed + r.failed} self-test checks passed${r.notTested ? `, ${r.notTested} not tested` : ""}`);
process.exit(r.failed ? 1 : 0);
