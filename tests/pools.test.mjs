// Connection pools: rarely used roles hold few connections, and requests above the limit wait instead of failing.
import assert from "node:assert/strict";
if (!process.env.DATABASE_URL) { console.log("SKIP  connection pools (no DATABASE_URL)"); process.exit(0); }
const { ROLE_NAMES, POOL_SIZE, poolSize, pool, withRole } = await import("../server/db.js");
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message.slice(0, 600)]); } }

await t("Every role has a size, and one warm instance stays within 16 connections", async () => {
  for (const role of Object.keys(ROLE_NAMES)) assert.ok(poolSize(role) >= 1 && poolSize(role) <= 3, role);
  for (const role of Object.keys(POOL_SIZE)) assert.ok(ROLE_NAMES[role], role + " is a known role");
  assert.equal(poolSize("a role added later"), 1);
  assert.ok(Object.keys(ROLE_NAMES).reduce((n, r) => n + poolSize(r), 0) <= 16);
});
await t("Ten requests at once per role all finish, within the role's limit", async () => {
  for (const role of Object.keys(ROLE_NAMES)) {
    let open = 0, most = 0;
    const got = await Promise.all(Array.from({ length: 10 }, () => withRole(role, async (c) => {
      most = Math.max(most, ++open); await c.query("SELECT pg_sleep(0.02)");
      const u = (await c.query("SELECT current_user AS u")).rows[0].u; open--; return u;
    })));
    assert.deepEqual(new Set(got), new Set([ROLE_NAMES[role]])); assert.equal(got.length, 10);
    assert.equal(most, poolSize(role), role); assert.ok((await pool(role)).totalCount <= poolSize(role), role);
  }
});
await t("A failed transaction gives its connection back", async () => {
  for (let i = 0; i < 3; i++) await assert.rejects(withRole("keys", (c) => c.query("SELECT 1/0")));
  assert.equal(await withRole("keys", async (c) => (await c.query("SELECT 1 AS one")).rows[0].one), 1);
});
let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} connection pool tests passed`);
process.exit(fail ? 1 : 0);
