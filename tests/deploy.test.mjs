// Deployment limits that only show up on Vercel, checked before merging.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(d + "/" + e.name) : [d + "/" + e.name]));
const fns = walk("api").filter((f) => f.endsWith(".js"));
// Vercel's Hobby plan allows 12 functions per deployment. Add routes to an existing function plus a rewrite instead.
assert.ok(fns.length <= 12, `${fns.length} functions in api/ (limit 12): ${fns.join(", ")}`);
// Hobby cron jobs run at most once a day.
for (const c of JSON.parse(readFileSync("vercel.json", "utf8")).crons ?? []) assert.match(c.schedule, /^\d+ \d+ \S+ \S+ \S+$/, `cron ${c.path} must run at most daily`);
const versions = readdirSync("db/migrations").map((f) => f.slice(0, 3));
assert.equal(new Set(versions).size, versions.length, "migration numbers must be unique");
console.log(`3/3 deployment checks passed (${fns.length}/12 functions)`);
