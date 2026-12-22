// Regression tests for the second independent review (stats). Each one failed against the code as reviewed.
import assert from "node:assert/strict";
process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789";
process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }
await t("Saved runs: one address can save only a limited number of permanent records a day", async () => {
  const { makeAnalysis, SAVES_PER_DAY } = await import("../server/analysis.js"); const { HttpError } = await import("../server/http.js");
  const hits = new Map(); const windows = new Map();
  const limiter = async (bucket, max, seconds) => { if (seconds < 86_400) return true; windows.set(bucket, seconds); hits.set(bucket, (hits.get(bucket) ?? 0) + 1); return hits.get(bucket) <= max; };
  let computed = 0; const dataset = { state: async () => { computed++; throw new HttpError(503, "reached", "reached the computation"); } };
  const handle = makeAnalysis({ dataset, limiter });
  const save = (from) => handle({ tenant: "hcb", role: "compliance_officer", part: "", params: {} }, { method: "POST", headers: { host: "l", origin: "https://l", "content-type": "application/json", "x-real-ip": from }, rawBody: Buffer.from('{"params":{}}') });
  let last; for (let i = 0; i < 100; i++) last = await save("203.0.113.5");
  assert.equal(last[0], 429); assert.equal(computed, SAVES_PER_DAY); assert.equal((await save("203.0.113.6"))[0], 503);
});

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} second-review tests passed`);
process.exit(fail ? 1 : 0);
