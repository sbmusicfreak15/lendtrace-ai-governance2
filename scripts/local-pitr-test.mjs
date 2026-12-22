// Local proof that point-in-time recovery works on this schema, using a throwaway Postgres 16 cluster.
//
//   node scripts/local-pitr-test.mjs [--report docs/drills/<file>.md] [--keep]
//
// It starts its own cluster on a free port with WAL archiving, loads LendTrace, takes a base backup, writes more
// evidence, deletes data on purpose, and runs scripts/restore-drill.mjs against a stand-in Neon API whose "branches"
// are real recoveries from that base backup and archived WAL. This is NOT the Neon drill.
// Needs the Postgres 16 server binaries (PG_BIN) and, when run as root, the postgres system user.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startStandIn } from "./lib/neon-standin.mjs";

const { values: args } = parseArgs({ options: { report: { type: "string" }, keep: { type: "boolean" } } });
const BIN = process.env.PG_BIN || "/usr/lib/postgresql/16/bin";
const REPO = fileURLToPath(new URL("..", import.meta.url));
const isRoot = process.getuid() === 0;
const work = mkdtempSync("/tmp/lt-pitr-");
const [src, base, wal] = ["source", "base", "wal"].map((d) => join(work, d));
const secret = () => randomBytes(24).toString("hex");
const superPw = secret(), ownerPw = secret(), masterKey = secret(), apiKey = "local-" + secret();
const say = (s) => console.log(s);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });

const own = (p) => { if (isRoot) { const [u, g] = ["-u", "-g"].map((f) => Number(execFileSync("id", [f, "postgres"]))); chownSync(p, u, g); } };
const pgRun = (cmd, argv, env = {}) => {
  const full = isRoot ? ["runuser", ["-u", "postgres", "--", join(BIN, cmd), ...argv]] : [join(BIN, cmd), argv];
  const r = spawnSync(full[0], full[1], { cwd: work, encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C.UTF-8", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0) throw new Error(`${cmd} failed: ${(r.stderr || r.stdout || String(r.error)).slice(-600)}`);
  return r.stdout;
};
// pg_ctl's child keeps inherited pipes open, so its output goes to the log file instead.
const pgStart = (dir) => {
  const argv = ["-D", dir, "-l", join(work, `${dir.split("/").pop()}.log`), "-w", "-t", "120", "start"];
  const full = isRoot ? ["runuser", ["-u", "postgres", "--", join(BIN, "pg_ctl"), ...argv]] : [join(BIN, "pg_ctl"), argv];
  if (spawnSync(full[0], full[1], { cwd: work, stdio: "ignore", env: { PATH: process.env.PATH, LC_ALL: "C.UTF-8" } }).status !== 0) throw new Error(`Postgres did not start: ${readFileSync(join(work, `${dir.split("/").pop()}.log`), "utf8").slice(-600)}`);
};
const pgStop = (dir) => { try { pgRun("pg_ctl", ["-D", dir, "-m", "immediate", "-w", "stop"]); } catch { /* not running */ } };

const running = new Set();
let standIn;
async function cleanup() {
  await standIn?.close().catch(() => {});
  for (const d of running) pgStop(d);
  if (!args.keep) rmSync(work, { recursive: true, force: true }); else say(`Kept ${work}`);
}
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, async () => { await cleanup(); process.exit(1); });

const facts = []; let failed = 0;
const expect = (ok, text) => { facts.push([ok, text]); say(`${ok ? "PASS" : "FAIL"}  ${text}`); if (!ok) failed++; };

try {
  chmodSync(work, 0o755); own(work);
  mkdirSync(wal); own(wal);
  // ---------------- throwaway cluster, set up like Neon: TLS, and an owner that is not a superuser
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", join(work, "server.key"), "-out", join(work, "server.crt")], { stdio: "ignore" });
  chmodSync(join(work, "server.key"), 0o600); own(join(work, "server.key"));
  writeFileSync(join(work, "pw"), superPw, { mode: 0o600 }); own(join(work, "pw"));
  pgRun("initdb", ["-D", src, "-U", "super", "-A", "scram-sha-256", "--pwfile", join(work, "pw"), "-E", "UTF8", "--locale=C.UTF-8"]);
  const port = await freePort();
  writeFileSync(join(work, "extra.conf"), `
listen_addresses = '127.0.0.1'
unix_socket_directories = ''
ssl = on
ssl_cert_file = '${work}/server.crt'
ssl_key_file = '${work}/server.key'
wal_level = replica
archive_mode = on
archive_command = 'test ! -f ${wal}/%f && cp %p ${wal}/%f'
log_statement = 'all'
log_line_prefix = '%m [%p] app=%a '
timezone = 'UTC'
max_connections = 40
shared_buffers = 64MB
`); own(join(work, "extra.conf"));
  const conf = (dir, more) => { writeFileSync(join(dir, "postgresql.conf"), `include '${work}/extra.conf'\n${more}`); own(join(dir, "postgresql.conf")); };
  conf(src, `port = ${port}\n`);
  pgStart(src); running.add(src);

  const uri = (p) => `postgresql://lt_owner:${ownerPw}@localhost:${p}/neondb`;
  const appEnv = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_EXTRA_CA_CERTS: join(work, "server.crt"), DATABASE_URL: uri(port), DATABASE_URL_UNPOOLED: uri(port), LT_MASTER_KEY: masterKey, LT_DEMO_MODE: "on", LT_ENCOMPASS_MODE: "mock", LT_ENCOMPASS_ENABLED: "true" };
  const psql = (sql, { db = "neondb", user = "lt_owner", pw = ownerPw, p = port } = {}) =>
    execFileSync(join(BIN, "psql"), ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", String(p), "-U", user, "-d", db, "-c", sql], { encoding: "utf8", env: { PATH: process.env.PATH, PGPASSWORD: pw, PGSSLMODE: "require", PGAPPNAME: "local-test" }, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const asSuper = { db: "postgres", user: "super", pw: superPw };
  const node = (argv, env = appEnv) => execFileSync(process.execPath, argv, { cwd: REPO, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  psql(`CREATE ROLE lt_owner LOGIN CREATEDB CREATEROLE BYPASSRLS PASSWORD '${ownerPw}'`, asSuper);
  psql("CREATE DATABASE neondb OWNER lt_owner", asSuper);
  for (const s of ["build-server", "migrate", "seed"]) node([`scripts/${s}.mjs`]);
  say(`Throwaway Postgres ${psql("SHOW server_version")} ready, dataset loaded.`);

  // Writes ledger events, an encrypted note and a signed checkpoint through the app's own roles and functions.
  const write = (from, to) => node(["--input-type=module", "-e", `
    const { withTenant } = await import("./server/db.js"); const { appendEvents, verifyAndCheckpoint } = await import("./server/store.js"); const { encryptField } = await import("./server/keys.js");
    for (const t of ["crfcu", "hcb"]) {
      await withTenant("ingest", t, (c) => appendEvents(c, Array.from({ length: ${to - from + 1} }, (_, i) => ({ eventId: "pitr-" + (${from} + i), eventType: "human_review", occurredAt: new Date().toISOString(), source: "api", subjectRef: "LN-PITR-" + (${from} + i), payload: { n: ${from} + i } }))));
      await withTenant("app", t, (c) => c.query("INSERT INTO lt.reviewer_notes (tenant_id, subject_ref, note_enc, created_by) VALUES ($1, $2, $3, 'local-test')", [t, "LN-PITR-${to}", encryptField("synthetic note ${to}", t + "|reviewer_notes|note")]));
      const r = await verifyAndCheckpoint(t, { write: true }); if (!r.verification.ok || !r.wroteCheckpoint) throw new Error("checkpoint not written");
    }
    process.exit(0);`]);

  write(1, 40);
  pgRun("pg_basebackup", ["-D", base, "-X", "none", "-c", "fast", "--no-manifest", "-d", `host=127.0.0.1 port=${port} user=super sslmode=require`], { PGPASSWORD: superPw });
  say("Base backup taken. Everything from here on exists only in the archived WAL.");
  write(41, 100);

  // ---------------- the stand-in: each "branch" is a real recovery to the requested time
  const copies = new Map();
  let recoveries = 0;
  const restoreCopy = async ({ id, timestamp }) => {
    // Neon streams WAL continuously. Here a commit in the postgres database moves WAL past the target, then the segment is archived.
    psql("SELECT pg_current_xact_id()", asSuper);
    const segment = psql("SELECT pg_walfile_name(pg_current_wal_lsn())", asSuper);
    psql("SELECT pg_switch_wal()", asSuper);
    for (let i = 0; !readdirSync(wal).includes(segment); i++) { if (i > 300) throw new Error("WAL was not archived in time"); await wait(100); }
    const dir = join(work, id); const p = await freePort();
    if (isRoot) execFileSync("runuser", ["-u", "postgres", "--", "cp", "-a", base, dir], { cwd: work }); else execFileSync("cp", ["-a", base, dir]);
    conf(dir, `port = ${p}\narchive_mode = off\nrestore_command = 'cp ${wal}/%f %p'\nrecovery_target_time = '${timestamp.replace("T", " ").replace("Z", "+00")}'\nrecovery_target_action = 'promote'\n`);
    writeFileSync(join(dir, "recovery.signal"), ""); own(join(dir, "recovery.signal"));
    copies.set(id, dir); running.add(dir);
    const t0 = Date.now();
    pgStart(dir);
    for (let i = 0; psql("SELECT pg_is_in_recovery()", { ...asSuper, p }) !== "f"; i++) { if (i > 300) throw new Error("recovery did not finish"); await wait(200); }
    recoveries++;
    say(`      (stand-in: recovered to ${timestamp} on its own port in ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    return uri(p);
  };
  const dropCopy = async (id) => { const d = copies.get(id); if (d) { pgStop(d); running.delete(d); rmSync(d, { recursive: true, force: true }); copies.delete(id); } };
  standIn = await startStandIn({ apiKey, projectId: "local-standin-project", sourceUri: uri(port), database: "neondb", owner: "lt_owner", restoreCopy, dropCopy });

  const drill = (argv, onLine) => new Promise((done) => {
    const file = join(work, `report-${randomBytes(3).toString("hex")}.md`);
    const child = spawn(process.execPath, ["scripts/restore-drill.mjs", "--report", file, ...argv], { cwd: REPO, env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_EXTRA_CA_CERTS: join(work, "server.crt"), NEON_API_BASE: standIn.base, NEON_API_KEY: apiKey, NEON_PROJECT_ID: "local-standin-project", LT_MASTER_KEY: masterKey }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const take = (d) => { out += d; process.stdout.write(String(d).replace(/^(?=.)/gm, "    ")); onLine?.(String(d), child); };
    child.stdout.on("data", take); child.stderr.on("data", take);
    child.on("close", (code) => { let report = ""; try { report = readFileSync(file, "utf8"); } catch { /* none written */ } done({ code, out, report }); });
  });
  const only = () => standIn.branches.size === 1 && copies.size === 0;
  const count = (sql, p) => Number(psql(sql, p ? { p } : {}));

  // ---------------- 1. a healthy drill
  say("\n1. Drill on a healthy source");
  const healthy = await drill([]);
  expect(healthy.code === 0 && /Result: passed/.test(healthy.out), "healthy source: the drill passed, with every row count and chain head equal to the source");
  expect(only(), "healthy source: the restored copy was deleted and the source branch was left alone");

  // ---------------- 2. deliberate deletion, then recovery to just before it
  say("\n2. Delete data on purpose, then recover to just before");
  const loans = count("SELECT count(*) FROM lt.ds_applications WHERE tenant_id = 'hcb'");
  const good = psql("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')");
  await wait(1500);
  psql(`BEGIN; ALTER TABLE lt.ledger_events DISABLE TRIGGER ledger_no_mutation;
    DELETE FROM lt.ledger_events WHERE tenant_id = 'crfcu' AND seq > 70;
    ALTER TABLE lt.ledger_events ENABLE TRIGGER ledger_no_mutation;
    DELETE FROM lt.ds_applications WHERE tenant_id = 'hcb'; DROP TABLE lt.reviewer_notes; COMMIT;`);
  const deletedAt = psql("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')");
  const chainAfter = psql("BEGIN; SELECT set_config('lt.tenant_id', 'crfcu', true); SELECT ok || ' ' || head_seq FROM lt.verify_chain(); COMMIT;").split("\n").at(-1);
  expect(chainAfter === "true 70", "after the deletion the source chain still verifies, up to event 70: a cut-off tail is invisible to the chain check alone");
  const damaged = await drill(["--at", good]);
  expect(damaged.code === 2 && /Result: needs review/.test(damaged.out), "after the deletion: the drill finished and asked for review (exit code 2)");
  expect(damaged.report.includes("30 event(s) are missing from the source"), "the copy holds the 30 deleted ledger events; the drill reports them as missing from the source");
  expect(damaged.report.includes(`| ds_applications | hcb | 0 | ${loans} |`), `the copy holds all ${loans} deleted hcb applications`);
  expect(damaged.report.includes("| reviewer_notes | - | no table | present |"), "the copy holds the dropped reviewer_notes table");
  expect(/Checkpoint crfcu \(source\): the ledger no longer contains the signed event 100/.test(damaged.report), "the signed checkpoint at event 100 exposes the cut-off tail in the source");
  expect(only(), "after the deletion: the restored copy was deleted, the source branch was not");

  // ---------------- 3. an independent look: recover again without the drill and read the rows directly
  say("\n3. Recover once more and read the deleted rows directly");
  const again = await restoreCopy({ id: "independent", timestamp: good });
  const p2 = Number(new URL(again).port);
  expect(count("SELECT count(*) FROM lt.ledger_events WHERE tenant_id = 'crfcu' AND seq > 70", p2) === 30, "direct query: ledger events 71 to 100 are back");
  const note = node(["--input-type=module", "-e", `const { ownerClient } = await import("./server/db.js"); const { decryptField } = await import("./server/keys.js"); const c = await ownerClient();
    const r = await c.query("SELECT note_enc FROM lt.reviewer_notes WHERE tenant_id = 'crfcu' AND subject_ref = 'LN-PITR-100'"); console.log(decryptField(r.rows[0].note_enc, "crfcu|reviewer_notes|note")); await c.end();`], { ...appEnv, DATABASE_URL: again, DATABASE_URL_UNPOOLED: again }).trim();
  expect(note === "synthetic note 100", "direct query: an encrypted note from the dropped table decrypts with the same LT_MASTER_KEY");
  expect(count("SELECT count(*) FROM lt.ledger_events WHERE tenant_id = 'crfcu'") === 70, "the damaged source is unchanged: recovery built a separate copy");
  await dropCopy("independent");

  // ---------------- 4. interrupted
  say("\n4. Interrupt the drill after the branch is created");
  let sent = false;
  const stopped = await drill(["--at", good], (line, child) => { if (!sent && line.includes("Create the restore branch")) { sent = true; child.kill("SIGTERM"); } });
  expect(sent && stopped.code === 1 && /stopped by SIGTERM/.test(stopped.out) && only(), "interrupted with SIGTERM: the drill failed, and still deleted its branch");

  // ---------------- 5. LT_MASTER_KEY lost and replaced
  say("\n5. Lose LT_MASTER_KEY and start again with a new one");
  const newKey = secret(); const newEnv = { ...appEnv, LT_MASTER_KEY: newKey };
  const probe = (env, database = uri(port)) => JSON.parse(node(["--input-type=module", "-e", `
    const { ownerClient } = await import("./server/db.js"); const { decryptField, pseudonymize } = await import("./server/keys.js");
    const { lookupApiKey, verifyAndCheckpoint } = await import("./server/store.js"); const { identifyCaller } = await import("./server/auth.js");
    const out = { pseudonym: pseudonymize("hcb", "loan", "00000000-0000-4000-8000-000000000001") };
    const c = await ownerClient();
    const note = (await c.query("SELECT note_enc FROM lt.synthetic_note")).rows[0].note_enc;
    try { decryptField(note, "hcb|reviewer_notes|note"); out.decrypts = true; } catch { out.decrypts = false; }
    try { const v = await verifyAndCheckpoint("hcb"); out.login = true; out.chain = v.verification.ok; out.head = v.verification.headSeq; out.mac = v.checkpoint?.macValid; }
    catch (e) { out.login = e.code === "28P01" ? "refused" : e.message; }
    if (out.login === true) out.apiKey = (await identifyCaller(process.env.TEST_API_KEY, lookupApiKey, { allowedRoles: ["reader"] })).ok;
    await c.end(); console.log(JSON.stringify(out)); process.exit(0);`], { ...env, DATABASE_URL: database, DATABASE_URL_UNPOOLED: database }));
  const encrypted = node(["--input-type=module", "-e", `const { encryptField } = await import("./server/keys.js"); console.log(encryptField("synthetic", "hcb|reviewer_notes|note"));`]).trim();
  psql(`CREATE TABLE lt.synthetic_note (note_enc text); INSERT INTO lt.synthetic_note VALUES ('${encrypted}')`);
  appEnv.TEST_API_KEY = newEnv.TEST_API_KEY = psql("SELECT lt.create_api_key('hcb', 'reader', 'local test')");
  const k0 = probe(appEnv); const k1 = probe(newEnv);
  node(["scripts/migrate.mjs"], newEnv);
  const k2 = probe(newEnv);
  expect(k0.login === true && k0.decrypts && k0.mac && k0.apiKey, "original key: sign-in, decryption, checkpoint signature and API key all work");
  expect(k1.login === "refused", "new key, before a redeploy: the app's database roles cannot sign in");
  expect(k2.login === true && k2.chain && k2.head === 100 && k2.apiKey, "new key, after the migration step: the roles sign in, the ledger chain still verifies and API keys still work");
  expect(!k2.decrypts && k2.mac === false && k2.pseudonym !== k0.pseudonym, "new key: old encrypted text cannot be read, the old checkpoint signature cannot be verified, and the same loan gets a different pseudonym");
  node(["scripts/migrate.mjs"]);
  expect(JSON.stringify(probe(appEnv)) === JSON.stringify(k0), "putting the original key back and running the migration step again restores all of it");

  // ---------------- 6. Neon gone: a dump restored into a different, empty cluster
  say("\n6. Restore an off-site dump into an empty cluster");
  const dump = join(work, "lendtrace.dump");
  const dumpT0 = Date.now();
  execFileSync(join(BIN, "pg_dump"), ["-Fc", "--schema=lt", "--no-owner", "-f", dump, "-d", `host=127.0.0.1 port=${port} user=lt_owner dbname=neondb sslmode=require`], { env: { PATH: process.env.PATH, PGPASSWORD: ownerPw }, stdio: ["ignore", "pipe", "pipe"] });
  const other = join(work, "elsewhere"); const p3 = await freePort();
  pgRun("initdb", ["-D", other, "-U", "super", "-A", "scram-sha-256", "--pwfile", join(work, "pw"), "-E", "UTF8", "--locale=C.UTF-8"]);
  conf(other, `port = ${p3}\narchive_mode = off\n`); pgStart(other); running.add(other);
  psql(`CREATE ROLE lt_owner LOGIN CREATEDB CREATEROLE BYPASSRLS PASSWORD '${ownerPw}'`, { ...asSuper, p: p3 });
  psql("CREATE DATABASE neondb OWNER lt_owner", { ...asSuper, p: p3 });
  for (const role of psql("SELECT rolname FROM pg_roles WHERE rolname LIKE 'lt\\_%' AND rolname <> 'lt_owner'").split("\n")) psql(`CREATE ROLE ${role} NOLOGIN`, { p: p3 });
  execFileSync(join(BIN, "pg_restore"), ["--no-owner", "--exit-on-error", "-d", `host=127.0.0.1 port=${p3} user=lt_owner dbname=neondb sslmode=require`, dump], { env: { PATH: process.env.PATH, PGPASSWORD: ownerPw }, stdio: ["ignore", "pipe", "pipe"] });
  const elsewhere = { ...appEnv, DATABASE_URL: uri(p3), DATABASE_URL_UNPOOLED: uri(p3) };
  node(["scripts/migrate.mjs"], elsewhere);
  const dumpSecs = ((Date.now() - dumpT0) / 1000).toFixed(1);
  const k3 = probe(appEnv, uri(p3));
  expect(JSON.stringify(k3) === JSON.stringify(k0), `a pg_dump file restored into an empty cluster: app sign-in, chain, checkpoint, decryption and API key all work (${dumpSecs} s here, dump included)`);
  const grantsSql = "SELECT md5(string_agg(x, ',' ORDER BY x)) FROM (SELECT table_name || grantee || privilege_type AS x FROM information_schema.role_table_grants WHERE table_schema = 'lt' AND grantee LIKE 'lt\\_%' AND grantee <> 'lt_owner') g";
  const rlsSql = "SELECT md5(string_agg(relname || relrowsecurity || relforcerowsecurity, ',' ORDER BY relname)) FROM pg_class WHERE relnamespace = 'lt'::regnamespace AND relkind = 'r'";
  expect(psql(grantsSql).length === 32 && psql(grantsSql) === psql(grantsSql, { p: p3 }) && psql(rlsSql).length === 32 && psql(rlsSql) === psql(rlsSql, { p: p3 }), "the dump kept the app roles' table grants and the row-level security settings");

  // ---------------- 7. what the drill sent to the source, from the source's own log
  const log = readFileSync(join(work, "source.log"), "utf8");
  let outside = 0; const kinds = {}; const inside = new Set();
  const lines = [...log.matchAll(/\[(\d+)\] app=lendtrace-restore-drill LOG:\s+(?:statement|execute [^:]+): ([^\n]*)/g)];
  for (const [, pid, sql] of lines) {
    const kind = sql.trim().split(/\s+/)[0].toUpperCase();
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    if (kind === "BEGIN" && sql.trim().endsWith("READ ONLY")) inside.add(pid);
    else if (kind === "ROLLBACK") inside.delete(pid);
    else if (!inside.has(pid) || !["SELECT", "SHOW", "SET"].includes(kind)) outside++;
  }
  expect(lines.length > 100 && outside === 0, `the source's log shows ${lines.length} drill statements, every one inside a read-only transaction (${Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(", ")})`);
  const everything = healthy.out + healthy.report + damaged.out + damaged.report + stopped.out + stopped.report;
  expect(![superPw, ownerPw, masterKey, apiKey, "postgresql://", "postgres://"].some((x) => everything.includes(x)), "no password, key or connection string appears in the drill's output or reports");

  if (args.report) {
    const strip = (r) => r.replace(/^# .*\n\n(> .*\n\n)?/, "").replace(/^## /gm, "#### ");
    const text = `# Local restore test, ${new Date().toISOString().slice(0, 10)}

> **This is a local test, not the Neon drill.** It ran on a throwaway Postgres ${psql("SHOW server_version")} cluster on a development machine, with a stand-in for the Neon API. It shows that the drill script works and that this schema survives point-in-time recovery. It says nothing about Neon's speed, history window or behaviour. The Neon drill has not been run; the steps are in [DR-PLAN.md](../DR-PLAN.md).

**Result: ${failed ? `${failed} of ${facts.length} checks failed` : `all ${facts.length} checks passed`}.** All data is synthetic.

## What was done

1. Started a new cluster with WAL archiving and loaded the LendTrace schema and dataset.
2. Wrote ledger events 1 to 40 for both tenants through the app's own roles, then took a base backup.
3. Wrote events 41 to 100, an encrypted note per batch and signed checkpoints. These existed only in archived WAL.
4. Ran the drill on the healthy source.
5. At ${deletedAt}, deleted ledger events 71 to 100 for one tenant (with the append-only trigger switched off, as an owner could), deleted every application of the other tenant and dropped a table.
6. Ran the drill again with a restore point of ${good}, just before the deletion.
7. Recovered a third time and read the deleted rows directly, without the drill. Then interrupted a fourth run.
8. Replaced LT_MASTER_KEY with a new one, checked what still worked, and put the original back.
9. Dumped the database with \`pg_dump\`, restored the file into a second, empty cluster and checked the app's functions there.

Each point-in-time restore replayed WAL from the base backup to the requested time in a separate cluster. ${recoveries} recoveries were completed.

## Checks

${facts.map(([ok, t]) => `- ${ok ? "Pass" : "**Fail**"}: ${t}`).join("\n")}

## Drill reports

### Healthy source

${strip(healthy.report)}
### After the deletion

${strip(damaged.report)}`;
    const file = resolve(args.report); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text.trimEnd() + "\n");
    say(`\nReport: ${file}`);
  }
  say(`\n${facts.length - failed}/${facts.length} local recovery checks passed`);
} catch (e) { failed++; console.error("FAILED: " + String(e.stderr || e.message).split(ownerPw).join("[hidden]").split(superPw).join("[hidden]").slice(-1200)); }
finally { await cleanup(); }
process.exit(failed ? 1 : 0);
