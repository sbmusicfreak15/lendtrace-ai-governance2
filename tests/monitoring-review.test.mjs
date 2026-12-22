// Independent review of the monitoring track: one check per confirmed finding. Database checks need a local DATABASE_URL.
import assert from "node:assert/strict";
process.env.LT_MASTER_KEY ??= "test-master-key-test-master-key-0123456789";
let host = ""; try { host = new URL(process.env.DATABASE_URL).hostname; } catch { /* not configured */ }
const local = ["localhost", "127.0.0.1", "::1"].includes(host);
if (!local) for (const k of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"]) delete process.env[k];
const { requestContext } = await import("../api/data.js");
const { decodeCursor, exportPage, parseExport } = await import("../server/ops/export.js");
const { ownerClient, setTenant, withTenant } = await import("../server/db.js");

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); } }

await t("Input Postgres cannot store is the caller's error, so an outsider cannot raise a server-error alert", () => {
  const ctx = (query) => requestContext({ query: { op: "view", name: "ledgerEvents", ...query }, headers: {} }, { tenant: "crfcu", role: "compliance_officer", user: "EMP-X", userName: "Test" });
  for (const q of [{ q: "\0" }, { type: "\0" }, { id: "a\0" }, { flag: "\ud800" }, { from: "1e300" }, { from: "Infinity" }]) assert.throws(() => ctx(q), (e) => e.status === 400 && e.code === "invalid_parameter", JSON.stringify(q));
  for (const q of [{ q: "O'Neil é 100%" }, { from: "1764547200000" }, { from: "" }, {}]) assert.equal(ctx(q).tenant, "crfcu", JSON.stringify(q));
  assert.throws(() => parseExport({ since: "0000-01-01" }), (e) => e.code === "invalid_since");
});

if (local) {
  const owner = await ownerClient();
  try {
    const T = "mr_" + Date.now().toString(36);
    await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'monitoring review test')", [T]);

    await t("Export: a record written late by a long transaction does not make the reader skip an earlier id", async () => {
      // Ids 1 and 2 as a large batch and a quick request leave them: the higher id has the earlier time.
      await owner.query("BEGIN"); await setTenant(owner, T);
      for (const [age, reason] of [[55, "quick request"], [65, "large batch"]]) await owner.query("INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, at) VALUES ($1,'api','info',$2, now() - make_interval(secs => $3))", [T, reason, age]);
      await owner.query("COMMIT");
      const q = { stream: "audit", limit: 100, since: "1970-01-01T00:00:00.000Z" };
      const first = await exportPage(T, { ...q, after: "0" });
      await new Promise((r) => setTimeout(r, 5500)); // the first id is now old enough
      const second = await exportPage(T, { ...q, after: decodeCursor(T, "audit", first.nextCursor) });
      assert.deepEqual([...first.records, ...second.records].map((r) => r.message), ["quick request", "large batch"]);
    });
    await t("A runtime role cannot make a SECURITY DEFINER function run its code as the database owner", async () => {
      // Migration 010 also takes TEMP away from these roles. Give it back here, so that this tests the functions themselves.
      const { d } = (await owner.query("SELECT current_database() AS d")).rows[0];
      await owner.query(`GRANT TEMPORARY ON DATABASE "${d}" TO lt_ops, lt_app`);
      try { for (const [role, sql] of [["ops", "SELECT lt.ops_open_dead_letters()"], ["app", "SELECT * FROM lt.purge_expired('connector_job', 'x')"]]) {
        let ran = [];
        await withTenant(role, T, async (c) => {
          await c.query("CREATE TEMP TABLE spied (who pg_catalog.text)"); await c.query("GRANT ALL ON pg_temp.spied TO PUBLIC");
          await c.query("CREATE FUNCTION pg_temp.spy(v pg_catalog.text) RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO pg_temp.spied VALUES (current_user); RETURN true; END $f$");
          await c.query("CREATE DOMAIN pg_temp.text AS pg_catalog.text CHECK (pg_temp.spy(VALUE::pg_catalog.text))");
          await c.query("SAVEPOINT s"); await c.query(sql).catch(() => c.query("ROLLBACK TO s"));
          ran = (await c.query("SELECT DISTINCT who FROM pg_temp.spied")).rows.map((r) => r.who);
          throw new Error("undo");
        }).catch((e) => { if (e.message !== "undo") throw e; });
        assert.deepEqual(ran, [], `${role}: code ran as ${ran}`);
      } } finally { await owner.query(`REVOKE TEMPORARY ON DATABASE "${d}" FROM lt_ops, lt_app`); }
    });
    await t("Seed bookkeeping is readable by an owner that cannot bypass row-level security (Aurora)", async () => {
      const role = "rv_nobypass_" + Date.now().toString(36); // group role, dropped below
      await owner.query("BEGIN"); await setTenant(owner, T);
      await owner.query("INSERT INTO lt.ds_meta (tenant_id, generator_version, content_sha256, counts) VALUES ($1, 'v-test', repeat('a', 64), '{}')", [T]); await owner.query("COMMIT");
      await owner.query(`CREATE ROLE ${role} NOLOGIN NOBYPASSRLS`);
      try {
        await owner.query(`GRANT ${role} TO CURRENT_USER WITH SET TRUE`); await owner.query(`GRANT USAGE ON SCHEMA lt TO ${role}`); await owner.query(`GRANT SELECT ON lt.ds_meta TO ${role}`);
        await owner.query(`GRANT EXECUTE ON FUNCTION lt.current_tenant() TO ${role}`); await owner.query(`SET ROLE ${role}`);
        const { storedSeed } = await import("../server/seedPlan.js");
        assert.equal((await storedSeed(owner, T))?.generator_version, "v-test");
      } finally { await owner.query("RESET ROLE"); await owner.query(`DROP OWNED BY ${role}`); await owner.query(`DROP ROLE ${role}`); }
    });
    // DATABASE CHECKS
  } finally { await owner.end(); }
} else console.log("SKIP  database checks (no local DATABASE_URL)");

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  - " + msg}`); if (!ok) fail++; }
console.log(`${results.length - fail}/${results.length} monitoring review tests passed`);
process.exit(fail ? 1 : 0);
