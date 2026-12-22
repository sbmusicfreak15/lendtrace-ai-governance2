// Applies db/migrations/*.sql as the database owner during the Vercel build.
//  - Skips cleanly when no database is configured (local builds).
//  - Creates the least-privilege roles with passwords derived from LT_MASTER_KEY (never printed).
//  - Records each migration with a SHA-256 checksum and refuses to run if an applied file was edited.
//  - Holds an advisory lock so concurrent builds cannot interleave.
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";

if (!process.env.DATABASE_URL) {
  console.log("[migrate] No DATABASE_URL: skipping database migrations (local build).");
  process.exit(0);
}
if (!process.env.LT_MASTER_KEY || process.env.LT_MASTER_KEY.length < 32) {
  console.error("[migrate] LT_MASTER_KEY is missing or shorter than 32 characters. Refusing to migrate without it.");
  process.exit(1);
}

const { ownerClient } = await import("../server/db.js");
const { dbRolePassword } = await import("../server/keys.js");

const ROLES = [
  { name: "lt_app", login: true },
  { name: "lt_ingest", login: true },
  { name: "lt_fairlending", login: true },
  { name: "lt_keys", login: true },
  { name: "lt_actions", login: true },
  { name: "lt_auth", login: true },
  { name: "lt_ops", login: true },
  { name: "lt_docs", login: true },
];
const literal = (s) => "'" + String(s).replace(/'/g, "''") + "'";

const client = await ownerClient();
try {
  await client.query("SELECT pg_advisory_lock(hashtextextended('lendtrace.migrate', 0))");
  const who = (await client.query("SELECT current_user AS u, current_setting('server_version_num')::int AS v")).rows[0];
  console.log(`[migrate] Connected (server ${who.v}). Ensuring roles…`);

  for (const r of ROLES) {
    await client.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${literal(r.name)}) THEN CREATE ROLE ${r.name} NOLOGIN NOINHERIT; END IF; END $$`);
    if (r.login) {
      // Password derived from LT_MASTER_KEY; the statement text is never logged.
      await client.query(`ALTER ROLE ${r.name} WITH LOGIN NOINHERIT CONNECTION LIMIT 20 PASSWORD ${literal(dbRolePassword(r.name))}`);
      await client.query(`ALTER ROLE ${r.name} SET statement_timeout = '10s'`);
      await client.query(`ALTER ROLE ${r.name} SET idle_in_transaction_session_timeout = '15s'`);
    }
    // Lets the owner SET ROLE for the preview self-test without inheriting the role's privileges.
    try { await client.query(`GRANT ${r.name} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`); }
    catch { await client.query(`GRANT ${r.name} TO CURRENT_USER`).catch(() => {}); }
    const attrs = (await client.query("SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = $1", [r.name])).rows[0];
    if (attrs.rolsuper || attrs.rolbypassrls || attrs.rolcreaterole || attrs.rolcreatedb) {
      throw new Error(`Role ${r.name} has elevated attributes; refusing to continue.`);
    }
  }

  await client.query("CREATE SCHEMA IF NOT EXISTS lt");
  await client.query(`CREATE TABLE IF NOT EXISTS lt.schema_migrations (
    version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const applied = new Map((await client.query("SELECT version, checksum FROM lt.schema_migrations")).rows.map((r) => [r.version, r.checksum]));

  const dir = new URL("../db/migrations/", import.meta.url);
  const files = readdirSync(dir).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  for (const f of files) {
    const sql = readFileSync(new URL(f, dir), "utf8");
    const sum = createHash("sha256").update(sql).digest("hex");
    const version = f.replace(/\.sql$/, "");
    if (applied.has(version)) {
      if (applied.get(version) !== sum) throw new Error(`Migration ${version} was changed after it was applied (checksum mismatch). Add a new migration instead.`);
      continue;
    }
    console.log(`[migrate] Applying ${version}…`);
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO lt.schema_migrations (version, checksum) VALUES ($1, $2)", [version, sum]);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw new Error(`Migration ${version} failed: ${e.message}`);
    }
  }
  // Every function in schema lt: no EXECUTE for PUBLIC, and pg_temp searched last (see migration 010).
  if ((await client.query("SELECT to_regprocedure('lt.harden_functions()') IS NOT NULL AS ok")).rows[0].ok) await client.query("SELECT lt.harden_functions()");
  await client.query("GRANT USAGE ON SCHEMA lt TO lt_app");
  await client.query("GRANT SELECT ON lt.schema_migrations TO lt_app");
  const head = (await client.query("SELECT max(version) AS v, count(*)::int AS n FROM lt.schema_migrations")).rows[0];
  console.log(`[migrate] Done. ${head.n} migration(s) applied; head ${head.v}.`);
} catch (e) {
  console.error("[migrate] FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await client.query("SELECT pg_advisory_unlock(hashtextextended('lendtrace.migrate', 0))").catch(() => {});
  await client.end().catch(() => {});
}
