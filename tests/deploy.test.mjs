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
// Every preview deployment takes one of the ten database branches of Neon's free plan, so only named branches deploy.
// Vercel deploys a branch when any matching rule is true: one more pattern set to true would undo the catch-all.
const { "**": all, main, ...named } = JSON.parse(readFileSync("vercel.json", "utf8")).git?.deploymentEnabled ?? {};
assert.equal(all, false, "vercel.json: the catch-all \"**\" must stay false"); assert.equal(main, true, "vercel.json: main must keep deploying");
for (const [branch, on] of Object.entries(named)) assert.ok(on === false || /^[\w./-]+$/.test(branch), `vercel.json: ${branch} may only be turned on by its exact name`);
assert.ok(Object.values(named).filter(Boolean).length <= 2, "vercel.json: at most two preview branches");
console.log(`4/4 deployment checks passed (${fns.length}/12 functions)`);
