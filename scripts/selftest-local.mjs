// Runs the preview self-test against DATABASE_URL from the command line (local or CI databases only).
const { runSelftest } = await import("../server/selftest.js");
const r = await runSelftest();
for (const x of r.results) console.log(`${x.ok ? "PASS" : "FAIL"}  ${x.name}${x.ok ? "" : " — " + x.detail}`);
console.log(`${r.passed}/${r.passed + r.failed} self-test checks passed`);
process.exit(r.failed ? 1 : 0);
