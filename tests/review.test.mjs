// Regression tests for the independent security review. Each one failed against the code as reviewed.
// The database section runs only when DATABASE_URL is set (a local or preview database, never production).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.LT_MASTER_KEY ??= "test-master-key-test-master-key-0123456789";
process.env.LT_ENCOMPASS_MODE = "mock";
process.env.LT_ENCOMPASS_ENABLED = "true";

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }
const { setLogSink } = await import("../server/log.js");
setLogSink(() => {});

// ---------- without a database

// ---------- with a database
if (process.env.DATABASE_URL) {
  const { ownerClient } = await import("../server/db.js");
  const c = await ownerClient();
  const q = async (sql, p) => (await c.query(sql, p)).rows;
  const rolledBack = async (fn) => { await c.query("BEGIN"); try { await fn(); } finally { await c.query("ROLLBACK"); } };

  await t("DB: a runtime role cannot run its own code as the owner by shadowing a type in pg_temp", () => rolledBack(async () => {
    // Even if TEMP were granted again, the functions themselves must be safe.
    await c.query(`GRANT TEMPORARY ON DATABASE "${(await q("SELECT current_database() AS d"))[0].d}" TO lt_app`);
    await c.query("SET LOCAL ROLE lt_app");
    await c.query("SELECT set_config('lt.tenant_id', 'crfcu', true)");
    await c.query(`CREATE FUNCTION pg_temp.spy(v pg_catalog.text) RETURNS pg_catalog.bool LANGUAGE plpgsql AS
      $$ BEGIN IF current_user <> 'lt_app' THEN RAISE EXCEPTION 'code ran as %', current_user; END IF; RETURN true; END $$`);
    await c.query("CREATE DOMAIN pg_temp.text AS pg_catalog.text CHECK (pg_temp.spy(VALUE))");
    await c.query("SELECT * FROM lt.purge_expired('connector_job', 'review-test')");
  }));
  await t("DB: runtime roles have no TEMP privilege, and new functions in lt are not executable by PUBLIC", () => rolledBack(async () => {
    await c.query("CREATE FUNCTION lt.review_probe() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'");
    for (const r of ["lt_app", "lt_ingest", "lt_fairlending"]) {
      const [x] = await q("SELECT has_function_privilege($1, 'lt.review_probe()', 'EXECUTE') AS f, has_database_privilege($1, current_database(), 'TEMP') AS t", [r]);
      assert.equal(x.f, false, `${r} can execute a new function`); assert.equal(x.t, false, `${r} has TEMP`);
    }
    await c.query("SELECT lt.harden_functions()");
    const [p] = await q("SELECT proconfig FROM pg_proc WHERE oid = 'lt.review_probe()'::regprocedure");
    assert.match(p.proconfig.join(), /pg_temp$/, "the runner's hardening step fixes the search_path");
  }));

  await t("DB: a daily rate-limit window is not reset by unrelated traffic", () => rolledBack(async () => {
    const hit = async (b, l, w) => (await q("SELECT lt.rate_limit_hit($1, $2, $3) AS ok", [b, l, w]))[0].ok;
    await c.query("DELETE FROM lt.rate_limits");
    for (let i = 0; i < 3; i++) await hit("review:day", 3, 86400);
    // The counter's window opened at midnight UTC; make that more than an hour ago at any time of day.
    await c.query("UPDATE lt.rate_limits SET window_start = window_start - interval '2 hours' WHERE bucket = 'review:day'");
    await c.query("SELECT lt.rate_limit_hit('review:noise', 1000000, 60) FROM generate_series(1, 3000)");
    assert.equal((await q("SELECT hits FROM lt.rate_limits WHERE bucket = 'review:day'"))[0]?.hits, 3, "open window was deleted");
  }));

  await c.end();
} else console.log("SKIP  database checks (no DATABASE_URL)");

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} review regression tests passed`);
process.exit(fail ? 1 : 0);
