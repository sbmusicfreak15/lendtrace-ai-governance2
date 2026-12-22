// Runs the domain tests, the server tests and every tests/*.test.mjs file. Database tests skip without DATABASE_URL.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
const files = ["scripts/build-server.mjs", "scripts/test.mjs", ...readdirSync("tests").filter((f) => f.endsWith(".test.mjs")).sort().map((f) => "tests/" + f)];
let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [f], { stdio: "inherit" });
  if (r.status !== 0) { failed++; console.error(`FAILED: ${f}`); if (f === "scripts/build-server.mjs") break; }
}
process.exit(failed ? 1 : 0);
