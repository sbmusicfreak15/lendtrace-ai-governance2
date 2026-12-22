// Restore drill tests. The first part needs no database. The second part runs the real drill script against a
// stand-in Neon API and a true copy of the local database; it runs only when DATABASE_URL points to this machine.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const originalKey = process.env.LT_MASTER_KEY;
process.env.LT_MASTER_KEY ??= "test-master-key-test-master-key-0123456789";
const { createNeonClient, resolveApiBase, NEON_API } = await import("../scripts/lib/neon-api.mjs");
const { createScrubber, evaluate, openReadOnly, readOnly, renderReport, restorePoint, runDrill, snapshot, verdictOf } = await import("../scripts/lib/drill.mjs");
const { startStandIn } = await import("../scripts/lib/neon-standin.mjs");
const { checkpointMac } = await import("../server/keys.js");

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }
const KEY = ["local", "standin", "x".repeat(16)].join("-"); const PROJECT = "stand-in-project";
const URI = (db, port = 5) => `postgresql://owner:hunter2-secret-pw@localhost:${port}/${db}`;

// ---------- a stand-in API plus fake database sessions
async function rig({ snapshots, sourceBranch = {}, extraBranches = [], historySeconds, copyUri = URI("copy", 6), restore } = {}) {
  const dropped = [];
  const api = await startStandIn({ apiKey: KEY, projectId: PROJECT, sourceUri: URI("neondb"), database: "neondb", owner: "owner", historySeconds, extraBranches,
    restoreCopy: restore ?? (async () => copyUri), dropCopy: async (id) => { dropped.push(id); } });
  Object.assign(api.source, sourceBranch);
  const client = createNeonClient({ base: api.base, apiKey: KEY, projectId: PROJECT, retryDelayMs: 5 });
  const sessions = [];
  const connect = async (uri) => { sessions.push(uri); return fakeDb(uri.endsWith("/neondb") ? snapshots.source : snapshots.copy, sessions); };
  return { api, client, dropped, sessions, connect, run: (o = {}) => runDrill({ api: client, connect, settleMs: 0, connectRetryMs: 1, ...o }) };
}
const HASH = (n) => String(n).repeat(64).slice(0, 64);
const state = (o = {}) => ({ head: 3, headHash: HASH("a"), hashes: { 3: HASH("a") }, rows: 3, ok: true, triggersOn: true, ...o });
function fakeDb(s) {
  const log = [];
  return {
    log, end: async () => {},
    query: async (sql, p = []) => {
      log.push(sql);
      if (s.fail && s.fail.test(sql)) throw new Error("connection to postgresql://owner:hunter2-secret-pw@localhost:5/neondb was lost");
      const one = (r) => ({ rows: [r] });
      if (/^(BEGIN|ROLLBACK|SET LOCAL)/.test(sql) || /set_config/.test(sql)) return { rows: [] };
      if (/SHOW transaction_read_only/.test(sql)) return one({ transaction_read_only: s.writable ? "off" : "on" });
      if (/server_version/.test(sql)) return one({ at: new Date(Date.now() - 1000), version: "16.0", timeline: s.timeline ?? null, sees_all: true });
      if (/FROM pg_class c JOIN/.test(sql)) return { rows: [{ name: "ledger_events", rls: true, tenant: true }, { name: "tenants", rls: false, tenant: false }] };
      if (/SELECT id FROM lt.tenants/.test(sql)) return one({ id: "crfcu" });
      if (/verify_chain/.test(sql)) return one({ checked: s.head, ok: s.ok, head_seq: s.head, head_hash: s.headHash, first_bad_seq: s.ok ? null : 2, reason: s.ok ? null : "content does not match stored hash" });
      if (/max\(recorded_at\)/.test(sql)) return one({ at: new Date() });
      if (/ledger_checkpoints/.test(sql)) return s.checkpoint ? one(s.checkpoint) : { rows: [] };
      if (/SELECT hash FROM lt.ledger_events/.test(sql)) return s.hashes[p[1]] ? one({ hash: s.hashes[p[1]] }) : { rows: [] };
      if (/schema_migrations/.test(sql)) return one({ version: "002_dataset", checksum: "x" });
      if (/pg_trigger/.test(sql)) return { rows: ["ledger_events", "ledger_checkpoints", "ingest_audit", "webhook_receipts", "deletion_log"].map((table) => ({ table, on: s.triggersOn })) };
      if (/count\(\*\).*tenant_id IS NULL/.test(sql)) return one({ n: 0 });
      if (/count\(\*\)/.test(sql)) return one({ n: /tenants/.test(sql) ? 1 : s.rows });
      return one({ "?column?": 1 });
    },
  };
}
const deletes = (api) => api.calls.filter((c) => c.method === "DELETE").map((c) => c.path);

// ---------- inputs
await t("The API key can go only to Neon or to a stand-in on this machine", () => {
  assert.deepEqual(resolveApiBase(undefined), { base: NEON_API, standIn: false });
  assert.equal(resolveApiBase("http://127.0.0.1:9/api/v2").standIn, true);
  for (const bad of ["https://example.com/api/v2", "http://console.neon.tech/api/v2", "http://127.0.0.1.example.com", "https://console.neon.tech.example.com/api/v2", "http://user:pw@127.0.0.1:9", "nonsense"]) assert.throws(() => resolveApiBase(bad), undefined, bad);
});
await t("Restore points: past times with a time zone only", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  assert.equal(restorePoint({}, now), null);
  assert.equal(restorePoint({ minutesAgo: "15" }, now).toISOString(), "2026-12-22T11:45:00.000Z");
  assert.equal(restorePoint({ at: "2026-12-22T05:00:00-05:00" }, now).toISOString(), "2026-12-22T10:00:00.000Z");
  for (const bad of [{ at: "2026-12-22T10:00:00" }, { at: "2026-12-23T10:00:00Z" }, { at: "yesterday" }, { minutesAgo: "0" }, { minutesAgo: "x" }, { at: "2026-12-22T10:00:00Z", minutesAgo: "5" }]) assert.throws(() => restorePoint(bad, now));
});
await t("Without credentials the script is a dry run and says so", () => {
  const env = { PATH: process.env.PATH, NEON_API_BASE: "http://127.0.0.1:1/api/v2" };
  for (const extra of [{}, { NEON_API_KEY: KEY }]) {
    const r = spawnSync(process.execPath, ["scripts/restore-drill.mjs"], { env: { ...env, ...extra }, encoding: "utf8" });
    assert.equal(r.status, 0); assert.match(r.stdout, /DRY RUN: nothing was contacted, restored or checked/); assert.match(r.stdout, /Not set: .*NEON_PROJECT_ID/); assert.ok(!r.stdout.includes(KEY));
  }
  const forced = spawnSync(process.execPath, ["scripts/restore-drill.mjs", "--dry-run", "--minutes-ago", "10"], { env: { ...env, NEON_API_KEY: KEY, NEON_PROJECT_ID: PROJECT }, encoding: "utf8" });
  assert.equal(forced.status, 0); assert.match(forced.stdout, /DRY RUN/); // port 1 would refuse a connection, so nothing was called
  assert.equal(spawnSync(process.execPath, ["scripts/restore-drill.mjs", "--at", "tomorrow"], { env, encoding: "utf8" }).status, 64);
});

// ---------- the drill
await t("A matching copy passes; the only write sent to Neon is one branch, and the only delete is that branch", async () => {
  const other = { id: "br-someone-else", name: "lt-drill-old", parent_id: "br-local-source" };
  const r = await rig({ snapshots: { source: state(), copy: state() }, extraBranches: [other] });
  const rep = await r.run(); await r.api.close();
  assert.equal(rep.verdict, "passed", rep.error ?? JSON.stringify(rep.checks.filter((c) => c.level === "fail")));
  const created = r.api.calls.filter((c) => c.method === "POST");
  assert.equal(created.length, 1);
  assert.equal(created[0].body.branch.parent_timestamp, rep.restorePoint);
  assert.equal(created[0].body.branch.parent_id, "br-local-source");
  assert.equal(deletes(r.api).length, 1); assert.equal(deletes(r.api)[0], `/branches/${r.dropped[0]}`);
  assert.deepEqual([...r.api.branches.keys()], ["br-local-source", "br-someone-else"]);
  assert.deepEqual(rep.leftovers, ["lt-drill-old"]);
});
await t("The branch is deleted when any step fails, and the drill reports failure", async () => {
  for (const [name, copy, over] of [["copy unreadable", state({ fail: /pg_class/ }), {}], ["restore fails", state(), { restore: async () => { throw new Error("no"); } }], ["session not read only", state({ writable: true }), {}]]) {
    const r = await rig({ snapshots: { source: state(), copy }, ...over });
    const rep = await r.run(); await r.api.close();
    assert.equal(rep.verdict, "failed", name); assert.ok(rep.error, name);
    assert.deepEqual([...r.api.branches.keys()], ["br-local-source"], name); assert.equal(rep.cleanup.deleted, true, name);
  }
});
await t("A lost answer to the create request still ends with the branch deleted", async () => {
  const r = await rig({ snapshots: { source: state(), copy: state() } });
  r.api.faults.loseCreateAnswer = true;
  const rep = await r.run(); await r.api.close();
  assert.equal(rep.verdict, "failed"); assert.equal(rep.cleanup.deleted, true);
  assert.equal(r.api.calls.filter((c) => c.method === "POST").length, 1, "the create request is not repeated");
  assert.deepEqual([...r.api.branches.keys()], ["br-local-source"]);
});
await t("A branch that cannot be deleted is a failure, and the report says what to delete by hand", async () => {
  const r = await rig({ snapshots: { source: state(), copy: state() } });
  r.client.deleteOwnBranch = async () => ({ deleted: false, reason: "Neon API DELETE returned 500" });
  const rep = await r.run(); await r.api.close();
  assert.equal(rep.verdict, "failed");
  assert.match(renderReport(rep), new RegExp(`The branch ${rep.branchName} was not deleted`));
});
await t("The client cannot delete, or create, anything else", async () => {
  const r = await rig({ snapshots: {} });
  assert.deepEqual(await r.client.deleteOwnBranch(), { deleted: false, reason: "no branch was created" });
  const make = (name, existing = []) => r.client.createRestoreBranch({ name, parentId: "br-local-source", timestamp: new Date().toISOString(), existingIds: new Set(existing) });
  await assert.rejects(make("production"), /drill prefix/);
  await make("lt-drill-a");
  await assert.rejects(make("lt-drill-b"), /does not send POST/);
  r.api.branches.get(r.client.own().id).default = true; // someone promoted it meanwhile
  const kept = await r.client.deleteOwnBranch({ attempts: 1 });
  assert.equal(kept.deleted, false); assert.match(kept.reason, /left alone/); assert.equal(deletes(r.api).length, 0);
  await r.api.close();
});
await t("An id that existed before, or belongs to the source, is never treated as the drill's branch", async () => {
  for (const id of ["br-local-source", "br-already-there"]) {
    const sent = [];
    const fetchImpl = async (url, o) => { sent.push(o.method); return new Response(JSON.stringify({ branch: { id, name: "lt-drill-x" }, operations: [] }), { status: 201 }); };
    const c = createNeonClient({ apiKey: KEY, projectId: PROJECT, fetchImpl, retryDelayMs: 1 });
    await assert.rejects(c.createRestoreBranch({ name: "lt-drill-x", parentId: "br-local-source", timestamp: "x", existingIds: new Set(["br-already-there"]) }), /did not create/);
    assert.equal((await c.deleteOwnBranch()).deleted, false); assert.deepEqual(sent, ["POST"]);
  }
});
await t("The drill stops if the copy is the source: same address or same Neon timeline", async () => {
  const same = await rig({ snapshots: { source: state(), copy: state() }, copyUri: URI("neondb") });
  assert.match((await same.run()).error, /same address as the source/); await same.api.close();
  const timeline = await rig({ snapshots: { source: state({ timeline: "t1" }), copy: state({ timeline: "t1" }) } });
  assert.match((await timeline.run()).error, /is the source itself/); await timeline.api.close();
});
await t("Interrupting between steps deletes the branch", async () => {
  const r = await rig({ snapshots: { source: state(), copy: state() } }); const abort = { reason: null };
  const rep = await r.run({ abort, log: (l) => { if (l.includes("Create the restore branch")) abort.reason = "SIGINT"; } }); await r.api.close();
  assert.match(rep.error, /stopped by SIGINT/); assert.deepEqual([...r.api.branches.keys()], ["br-local-source"]);
});
await t("A restore point older than the project's history is refused before anything is created", async () => {
  const r = await rig({ snapshots: { source: state(), copy: state() }, historySeconds: 21_600 });
  const rep = await r.run({ point: new Date(Date.now() - 7 * 3600_000) }); await r.api.close();
  assert.match(rep.error, /older than the 6.0 hours of history/); assert.ok(!r.api.calls.some((c) => c.method !== "GET"));
});
await t("Keys, passwords and connection strings never reach the output or the report", async () => {
  const lines = []; const scrub = createScrubber(); scrub.add(KEY);
  const r = await rig({ snapshots: { source: state(), copy: state({ fail: /pg_class/ }) } });
  const rep = await r.run({ scrub, log: (l) => lines.push(l) }); await r.api.close();
  const all = lines.join("\n") + JSON.stringify(rep) + renderReport(rep, scrub);
  assert.match(rep.error, /was lost/);
  for (const s of ["hunter2-secret-pw", "postgresql://", KEY]) assert.ok(!all.includes(s), s);
  assert.equal(scrub.clean(`x ${KEY} postgres://a:b@c/d y`), "x [hidden] [hidden] y");
});

// ---------- the comparison
const snap = (o = {}) => ({ tenants: ["crfcu"], counts: { ledger_events: { crfcu: 3 } }, migrations: [{ version: "1", checksum: "x" }], datasets: {}, rlsOff: [], guardsOff: [], seesAll: true,
  chains: { crfcu: { ok: true, checked: 3, headSeq: 3, headHash: HASH("a"), checkpoint: null, ...o.chain } }, ...o.top });
const judge = (o) => { const e = evaluate({ exact: true, before: snap(), copy: snap(), after: snap(), sourceHashes: { crfcu: HASH("a") }, app: undefined, hasKey: true, ...o }); return { ...e, verdict: verdictOf(e.checks, null, { deleted: true }), text: e.checks.map((c) => `${c.level}: ${c.text}`).join("\n") }; };
await t("Comparison: broken chains, rewritten history and missing rows are told apart", () => {
  assert.equal(judge({}).verdict, "passed");
  assert.equal(judge({ copy: snap({ chain: { ok: false, firstBadSeq: 2, reason: "x" } }) }).verdict, "failed");
  assert.match(judge({ sourceHashes: { crfcu: HASH("b") } }).text, /fail: Ledger crfcu: source and copy have different histories/);
  const fewer = snap({ top: { counts: { ledger_events: { crfcu: 2 } } } });
  assert.equal(judge({ copy: fewer }).verdict, "failed", "an exact restore must hold every row");
  assert.equal(judge({ exact: false, copy: fewer }).verdict, "passed", "an earlier restore point may hold fewer rows");
  const gone = judge({ exact: false, sourceHashes: { crfcu: null }, after: snap({ chain: { headSeq: 1 } }) });
  assert.equal(gone.verdict, "needs review"); assert.match(gone.text, /2 event\(s\) are missing from the source/);
  assert.equal(judge({ copy: snap({ top: { guardsOff: ["ledger_events"] } }) }).verdict, "failed");
  assert.equal(judge({ copy: snap({ top: { rlsOff: ["ledger_events"] } }) }).verdict, "failed");
  assert.equal(judge({ copy: snap({ top: { datasets: { crfcu: { counts: { ledger_events: 9 } } } } }) }).verdict, "failed");
});
await t("Comparison: checkpoint signatures are checked with the key, and reported as unchecked without it", () => {
  const signed = (mac, matchesChain = true) => snap({ chain: { checkpoint: { seq: 3, hash: HASH("a"), mac, keyId: "cp1", matchesChain } } });
  const good = checkpointMac("crfcu", 3, HASH("a"));
  assert.match(judge({ copy: signed(good) }).text, /pass: Checkpoint crfcu \(copy\): signature valid/);
  assert.equal(judge({ copy: signed(HASH("0")) }).verdict, "needs review");
  assert.match(judge({ copy: signed(HASH("0")), hasKey: false }).text, /note: Checkpoint crfcu \(copy\): .*not checked because LT_MASTER_KEY/);
  assert.equal(judge({ after: signed(good, false) }).verdict, "needs review");
});
await t("A stand-in run is labelled as a local test and never reported against the Neon targets", () => {
  const base = { steps: [], checks: [], diffs: [], totalMs: 1, restoreMs: 1, verdict: "passed", cleanup: { deleted: true }, historySeconds: 21_600 };
  const local = renderReport({ ...base, standIn: true });
  assert.match(local, /not the Neon drill/); assert.match(local, /Not measured: this was not Neon/); assert.ok(!/# Neon restore drill/.test(local));
  assert.match(renderReport({ ...base, standIn: false }), /keeps 6\.0 hours of history/);
});

// ---------- with a local database: the real script, a stand-in API and a true copy
let host = null; try { host = new URL(process.env.DATABASE_URL).hostname; } catch { /* not set */ }
if (!["localhost", "127.0.0.1"].includes(host)) console.log("SKIP  Restore drill against a local database (DATABASE_URL is not a local database)");
else {
  const { ownerClient } = await import("../server/db.js");
  const src = new URL(process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL);
  const db = src.pathname.slice(1); const copyDb = `${db}_drill_${process.pid}`;
  const at = (name) => { const u = new URL(src); u.pathname = "/" + name; return u.toString(); };
  const { default: pg } = await import("pg"); const { parseDatabaseUrl, TLS } = await import("../server/db.js");
  const admin = async (sql) => { const c = new pg.Client({ ...parseDatabaseUrl(at("postgres")), ssl: TLS }); await c.connect(); try { return (await c.query(sql)).rows; } finally { await c.end(); } };
  const dir = mkdtempSync(join(tmpdir(), "lt-dr-"));
  const migrated = await (async () => { const c = await ownerClient(); try { return (await c.query("SELECT to_regclass('lt.ledger_events') IS NOT NULL AS ok")).rows[0].ok; } finally { await c.end(); } })();
  if (!migrated) console.log("SKIP  Restore drill against a local database (run the migrations first)");
  else {
    await t("Database: the drill's sessions cannot write, even as the owner", async () => {
      const c = await openReadOnly(at(db));
      try {
        for (const sql of ["INSERT INTO lt.tenants (id, name) VALUES ('zz_drill', 'x')", "DELETE FROM lt.ds_alerts", "CREATE TABLE lt.zz (a int)", "SET TRANSACTION READ WRITE"]) {
          await assert.rejects(readOnly(c, async (x) => { await x.query("SELECT 1"); await x.query(sql); }), (e) => ["25006", "25001"].includes(e.code), sql);
        }
        assert.ok(Object.keys((await snapshot(c)).counts).length > 20);
      } finally { await c.end(); }
    });
    await t("Database: the script restores a true copy, checks it as lt_app too, passes and removes it", async () => {
      const api = await startStandIn({ apiKey: KEY, projectId: PROJECT, sourceUri: at(db), database: db, owner: decodeURIComponent(src.username),
        restoreCopy: async () => {
          for (let i = 0; ; i++) { try { await admin(`CREATE DATABASE "${copyDb}" TEMPLATE "${db}"`); break; } catch (e) { if (e.code !== "55006" || i > 40) throw e; await new Promise((r) => setTimeout(r, 250)); } }
          return at(copyDb);
        },
        dropCopy: async () => { await admin(`DROP DATABASE IF EXISTS "${copyDb}" WITH (FORCE)`); } });
      const file = join(dir, "report.md");
      try {
        const env = { ...process.env, NEON_API_BASE: api.base, NEON_API_KEY: KEY, NEON_PROJECT_ID: PROJECT }; if (!originalKey) delete env.LT_MASTER_KEY;
        const r = await new Promise((done) => { const p = spawn(process.execPath, ["scripts/restore-drill.mjs", "--report", file], { env }); let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; }); p.on("close", (code) => done({ code, out })); });
        assert.equal(r.code, 0, r.out.slice(-600));
        const report = readFileSync(file, "utf8");
        assert.match(report, /not the Neon drill/); assert.match(report, /Row counts: all \d+ match/); assert.match(report, /App sign-in: lt_app can use the copy/);
        for (const s of [decodeURIComponent(src.password), KEY, "postgresql://", "postgres://"]) assert.ok(!(r.out + report).includes(s), "a secret was printed");
        assert.deepEqual([...api.branches.keys()], ["br-local-source"]);
        assert.equal((await admin(`SELECT count(*)::int AS n FROM pg_database WHERE datname = '${copyDb}'`))[0].n, 0);
      } finally { await api.close(); await admin(`DROP DATABASE IF EXISTS "${copyDb}" WITH (FORCE)`); }
    });
  }
  rmSync(dir, { recursive: true, force: true });
}

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} restore drill tests passed`);
process.exit(fail ? 1 : 0);
