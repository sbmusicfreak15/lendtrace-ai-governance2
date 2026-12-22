// The restore drill's logic: read a snapshot of the source, restore it to a new branch, check the copy, compare, clean up.
// Every database session is a single READ ONLY transaction that is always rolled back, on the source and on the copy.
import { randomBytes } from "node:crypto";
import { parseDatabaseUrl, TLS, ROLE_NAMES } from "../../server/db.js";
import { CHECKPOINT_KEY_ID, checkpointMac, dbRolePassword, safeEqualString } from "../../server/keys.js";
import { redactString } from "../../server/log.js";
import { BRANCH_PREFIX } from "./neon-api.mjs";

export const TARGETS = Object.freeze({ dataLossMinutes: 15, restoreHours: 4 });
// Counters that change on every request and carry no evidence.
const NOT_COMPARED = new Set(["rate_limits"]);
// Tables whose triggers make them append-only (migration 001). A restored copy must still have them switched on.
const APPEND_ONLY = ["ledger_events", "ledger_checkpoints", "ingest_audit", "webhook_receipts", "deletion_log"];
const ZERO = "0".repeat(64);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- inputs
export function restorePoint({ at, minutesAgo }, now = Date.now()) {
  if (at != null && minutesAgo != null) throw new Error("Use --at or --minutes-ago, not both");
  if (minutesAgo != null) {
    const n = Number(minutesAgo);
    if (!Number.isFinite(n) || n <= 0) throw new Error("--minutes-ago must be a number above 0");
    return new Date(now - n * 60_000);
  }
  if (at == null) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/.test(at)) throw new Error("--at must be a time with a time zone, for example 2026-12-22T17:30:00Z");
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) throw new Error("--at is not a valid time");
  if (d.getTime() > now) throw new Error("--at must be in the past");
  return d;
}

// Removes known secret values, then anything that looks like one. Everything printed or written goes through this.
export function createScrubber() {
  const secrets = new Set();
  return {
    add(...values) { for (const v of values) if (typeof v === "string" && v.length >= 4) { secrets.add(v); secrets.add(encodeURIComponent(v)); } },
    clean(text) {
      let out = String(text);
      for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join("[hidden]");
      return out.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[hidden]");
    },
    error(e) { return redactString(this.clean(e?.message ?? e)).slice(0, 300); },
  };
}

// ---------------------------------------------------------------- database access (read only)
export async function openReadOnly(uri, { user, password } = {}) {
  const { default: pg } = await import("pg");
  const c = new pg.Client({ ...parseDatabaseUrl(uri), ...(user ? { user, password } : {}), ssl: TLS, application_name: "lendtrace-restore-drill", connectionTimeoutMillis: 15_000 });
  c.on("error", () => { /* reported by the query that fails */ });
  await c.connect();
  return c;
}

// Runs fn inside one READ ONLY transaction and rolls it back. Postgres itself rejects any write in it.
export async function readOnly(client, fn) {
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    if ((await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only !== "on") throw new Error("the session is not read only; stopping");
    await client.query("SET LOCAL statement_timeout = '120s'");
    return await fn(client);
  } finally { await client.query("ROLLBACK").catch(() => {}); }
}

const ident = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const setTenant = (c, t) => c.query("SELECT set_config('lt.tenant_id', $1, true)", [t]);

// Counts, chain heads, checkpoints and guard state, as of one instant.
export async function snapshot(client) {
  return readOnly(client, async (c) => {
    const q = async (sql, p) => (await c.query(sql, p)).rows;
    const [meta] = await q(`SELECT now() AS at, current_setting('server_version') AS version, current_setting('neon.timeline_id', true) AS timeline,
      (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) AS sees_all`);
    const tables = await q(`SELECT c.relname AS name, c.relrowsecurity AS rls,
        EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped) AS tenant
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'lt' AND c.relkind IN ('r', 'p') ORDER BY 1`);
    if (!tables.some((t) => t.name === "ledger_events")) throw new Error("no LendTrace ledger in this database");
    const tenants = (await q("SELECT id FROM lt.tenants ORDER BY id")).map((r) => r.id);

    const counts = {}; // table -> { scope -> rows }
    for (const t of tables) {
      if (NOT_COMPARED.has(t.name)) continue;
      counts[t.name] = {};
      if (!t.tenant) counts[t.name]["(all)"] = Number((await q(`SELECT count(*) AS n FROM lt.${ident(t.name)}`))[0].n);
      else {
        await setTenant(c, "");
        const none = Number((await q(`SELECT count(*) AS n FROM lt.${ident(t.name)} WHERE tenant_id IS NULL`))[0].n);
        if (none) counts[t.name]["(no tenant)"] = none;
      }
    }
    const chains = {};
    for (const tenant of tenants) {
      await setTenant(c, tenant);
      for (const t of tables) if (t.tenant && !NOT_COMPARED.has(t.name)) counts[t.name][tenant] = Number((await q(`SELECT count(*) AS n FROM lt.${ident(t.name)} WHERE tenant_id = $1`, [tenant]))[0].n);
      const [v] = await q("SELECT * FROM lt.verify_chain()");
      const [last] = await q("SELECT max(recorded_at) AS at FROM lt.ledger_events WHERE tenant_id = $1", [tenant]);
      const [cp] = await q("SELECT seq, hash, mac, key_id FROM lt.ledger_checkpoints WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1", [tenant]);
      let checkpoint = null;
      if (cp) {
        const [at] = Number(cp.seq) === 0 ? [{ hash: ZERO }] : await q("SELECT hash FROM lt.ledger_events WHERE tenant_id = $1 AND seq = $2", [tenant, cp.seq]);
        checkpoint = { seq: Number(cp.seq), hash: cp.hash, mac: cp.mac, keyId: cp.key_id, matchesChain: at?.hash === cp.hash };
      }
      chains[tenant] = { ok: v.ok, checked: Number(v.checked), headSeq: Number(v.head_seq), headHash: v.head_hash, reason: v.reason, firstBadSeq: v.first_bad_seq == null ? null : Number(v.first_bad_seq), newest: last.at ?? null, checkpoint };
    }

    const migrations = await q("SELECT version, checksum FROM lt.schema_migrations ORDER BY version");
    const triggers = await q(`SELECT c.relname AS table, bool_and(t.tgenabled IN ('O', 'A')) AS on
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'lt' AND NOT t.tgisinternal GROUP BY 1`);
    const datasets = {};
    if (tables.some((t) => t.name === "ds_meta")) for (const tenant of tenants) {
      await setTenant(c, tenant);
      const [m] = await q("SELECT content_sha256, counts FROM lt.ds_meta WHERE tenant_id = $1", [tenant]);
      if (m) datasets[tenant] = { digest: m.content_sha256, counts: m.counts };
    }
    return {
      at: meta.at, version: meta.version, timeline: meta.timeline || null, seesAll: meta.sees_all === true, tenants, counts, chains, migrations, datasets,
      rlsOff: tables.filter((t) => t.tenant && !t.rls).map((t) => t.name),
      // The tables above must have triggers, and no table, including those added by later migrations, may have one switched off.
      guardsOff: [...new Set([...APPEND_ONLY.filter((n) => !triggers.some((t) => t.table === n)), ...triggers.filter((t) => !t.on).map((t) => t.table)])],
    };
  });
}

// Hash the source holds today at each sequence number where the copy's chain ends.
export async function hashesAt(client, points) {
  return readOnly(client, async (c) => {
    const out = {};
    for (const [tenant, seq] of points) {
      await setTenant(c, tenant);
      out[tenant] = seq === 0 ? ZERO : (await c.query("SELECT hash FROM lt.ledger_events WHERE tenant_id = $1 AND seq = $2", [tenant, seq])).rows[0]?.hash ?? null;
    }
    return out;
  });
}

// Signs in to the copy as the app does, and reads through row-level security.
export async function appRoleCheck(client, tenants) {
  return readOnly(client, async (c) => {
    const [who] = (await c.query("SELECT current_user AS u, r.rolsuper OR r.rolbypassrls AS elevated FROM pg_roles r WHERE r.rolname = current_user")).rows;
    await setTenant(c, "");
    const without = Number((await c.query("SELECT count(*) AS n FROM lt.ledger_events")).rows[0].n);
    let ok = true; let visible = 0;
    for (const t of tenants) {
      await setTenant(c, t);
      ok = ok && (await c.query("SELECT ok FROM lt.verify_chain()")).rows[0].ok === true;
      visible += Number((await c.query("SELECT count(*) AS n FROM lt.ledger_events")).rows[0].n);
    }
    return { role: who.u, elevated: who.elevated, withoutTenant: without, chainsOk: ok, visible };
  });
}

// ---------------------------------------------------------------- checks
// Levels: pass, note (expected or not checkable), review (a person must look), fail.
export function evaluate({ exact, before, copy, after, sourceHashes, app, hasKey }) {
  const out = [];
  const add = (level, text) => out.push({ level, text });
  const { counts: B } = before; const { counts: C } = copy; const { counts: A } = after;

  // Ledger: the chain hash at one sequence number covers everything before it, so this compares content, not just counts.
  for (const t of new Set([...before.tenants, ...copy.tenants])) {
    const c = copy.chains[t]; const s = after.chains[t];
    if (!c) { add(exact ? "fail" : "note", `Ledger ${t}: this tenant is not in the restored copy`); continue; }
    if (!c.ok) add("fail", `Ledger ${t}: the restored chain does not verify (event ${c.firstBadSeq}: ${c.reason})`);
    else add("pass", `Ledger ${t}: the restored chain verifies (${c.checked} events, head ${c.headSeq})`);
    if (!s) { add("review", `Ledger ${t}: the source no longer has this tenant`); continue; }
    if (!s.ok) add("review", `Ledger ${t}: the source chain does not verify (event ${s.firstBadSeq}: ${s.reason})`);
    if (sourceHashes[t] == null) add("review", `Ledger ${t}: the source ends at event ${s.headSeq}, but the copy reaches ${c.headSeq}. ${c.headSeq - s.headSeq} event(s) are missing from the source`);
    else if (sourceHashes[t] !== c.headHash) add("fail", `Ledger ${t}: source and copy have different histories up to event ${c.headSeq}`);
    else if (exact && c.headSeq < (before.chains[t]?.headSeq ?? 0)) add("fail", `Ledger ${t}: the copy stops at event ${c.headSeq}; the source had reached ${before.chains[t]?.headSeq} at the restore point`);
    else add("pass", `Ledger ${t}: the copy matches the source up to event ${c.headSeq}${s.headSeq > c.headSeq ? `; the source has ${s.headSeq - c.headSeq} newer event(s)` : ""}`);
    for (const [where, x] of [["copy", c], ["source", s]]) {
      if (!x.checkpoint) { add("note", `Checkpoint ${t} (${where}): none recorded yet`); continue; }
      if (!x.checkpoint.matchesChain) add(where === "copy" ? "fail" : "review", `Checkpoint ${t} (${where}): the ledger no longer contains the signed event ${x.checkpoint.seq}, so events were removed or rewritten after it was signed`);
      else if (!hasKey) add("note", `Checkpoint ${t} (${where}): matches the ledger; its signature was not checked because LT_MASTER_KEY is not set here`);
      else if (x.checkpoint.keyId !== CHECKPOINT_KEY_ID || !safeEqualString(checkpointMac(t, x.checkpoint.seq, x.checkpoint.hash), x.checkpoint.mac)) add("review", `Checkpoint ${t} (${where}): the signature does not match this LT_MASTER_KEY (wrong key here, or a changed checkpoint)`);
      else add("pass", `Checkpoint ${t} (${where}): signature valid at event ${x.checkpoint.seq}`);
    }
  }

  // Row counts per table and tenant.
  const diffs = []; let same = 0; let failed = 0;
  for (const table of [...new Set([...Object.keys(B), ...Object.keys(C)])].sort()) {
    if (!C[table]) { diffs.push({ table, scope: "-", source: "present", copy: "no table", meaning: "table created after the restore point, or lost" }); failed += exact ? 1 : 0; continue; }
    if (!B[table]) { diffs.push({ table, scope: "-", source: "no table", copy: "present", meaning: "table exists only in the restored copy" }); failed += exact ? 1 : 0; continue; }
    for (const scope of new Set([...Object.keys(B[table]), ...Object.keys(C[table])])) {
      const b = B[table][scope] ?? 0; const c = C[table][scope] ?? 0; const a = A[table]?.[scope] ?? 0;
      if (b === c) { same++; continue; }
      let meaning;
      if (exact && c >= Math.min(a, b) && c <= Math.max(a, b)) meaning = "the source was changing during the drill";
      else if (exact) { meaning = "does not match the restore point"; failed++; }
      else meaning = c > b ? `${c - b} row(s) exist only in the restored copy` : `${b - c} row(s) added to the source since`;
      diffs.push({ table, scope, source: b, copy: c, meaning });
    }
  }
  if (failed) add("fail", `Row counts: ${failed} count(s) differ from the source at the restore point`);
  else if (!exact && diffs.some((d) => d.copy === "present" || (typeof d.copy === "number" && d.copy > d.source))) add("review", `Row counts: ${same} match; the copy has rows or tables that the source no longer has (table below)`);
  else if (diffs.length) add("note", `Row counts: ${same} match; ${diffs.length} differ because the source changed ${exact ? "during the drill" : "after the restore point"} (table below)`);
  else add("pass", `Row counts: all ${same} match the source, table by table and tenant by tenant`);

  // The copy on its own terms.
  const mig = (s) => JSON.stringify(s.migrations);
  if (mig(copy) === mig(before)) add("pass", `Schema: ${copy.migrations.length} migrations, same versions and checksums as the source`);
  else add(exact ? "fail" : "note", `Schema: the copy is at ${copy.migrations.at(-1)?.version ?? "none"}, the source at ${before.migrations.at(-1)?.version ?? "none"}`);
  if (copy.guardsOff.length) add("fail", `Append-only triggers are missing or off in the copy: ${copy.guardsOff.join(", ")}`);
  else add("pass", "Append-only triggers are switched on in the copy");
  if (after.guardsOff.length) add("review", `Append-only triggers are missing or off in the source: ${after.guardsOff.join(", ")}`);
  const newlyOff = copy.rlsOff.filter((t) => !before.rlsOff.includes(t));
  if (newlyOff.length) add("fail", `Row-level security is off in the copy but on in the source: ${newlyOff.join(", ")}`);
  for (const [t, d] of Object.entries(copy.datasets)) {
    const bad = Object.entries(d.counts ?? {}).filter(([table, n]) => C[table]?.[t] !== Number(n));
    if (bad.length) add("fail", `Dataset ${t}: ${bad.map(([x]) => x).join(", ")} do not hold the row counts recorded when it was loaded`);
    else add("pass", `Dataset ${t}: every table holds the row count recorded when it was loaded`);
  }
  if (app === undefined) add("note", "App sign-in: not checked, because LT_MASTER_KEY is not set here");
  else if (app.error) add("review", `App sign-in: lt_app could not use the copy (${app.error}). After a real restore, a redeploy sets the role passwords again`);
  else if (app.elevated || app.withoutTenant !== 0 || !app.chainsOk) add("fail", "App sign-in: lt_app does not have the expected limits in the copy");
  else add("pass", `App sign-in: lt_app can use the copy, sees ${app.visible} ledger events with a tenant set and none without`);
  if (!before.seesAll) add("note", "The database user is subject to row-level security, so audit rows without a tenant were not counted");
  return { checks: out, diffs };
}

export const verdictOf = (checks, error, cleanup) =>
  error || cleanup?.deleted === false && cleanup.reason !== "no branch was created" || checks.some((c) => c.level === "fail") ? "failed"
    : checks.some((c) => c.level === "review") ? "needs review" : "passed";

// ---------------------------------------------------------------- the drill
// api: a client from neon-api.mjs. connect: (uri, login?) => pg client. onAbort lets a signal stop the drill between steps.
export async function runDrill({ api, connect = openReadOnly, scrub = createScrubber(), point = null, sourceBranch = null, database = null, masterKey = false, standIn = false, log = () => {}, abort = { reason: null }, connectRetryMs = 2000, settleMs = 2000 }) {
  const started = Date.now();
  const report = { startedAt: new Date(started).toISOString(), standIn, exact: point === null, steps: [], checks: [], diffs: [], error: null, cleanup: null };
  const open = new Set();
  const stopIfAborted = () => { if (abort.reason) throw new Error(`stopped by ${abort.reason}`); };
  const step = async (name, fn) => {
    stopIfAborted();
    const t0 = Date.now();
    const done = (ok) => { const ms = Date.now() - t0; report.steps.push({ name, ms, ok }); log(`${ok ? "done  " : "FAILED"}  ${name} (${(ms / 1000).toFixed(1)} s)`); };
    try { const out = await fn(); done(true); return out; } catch (e) { done(false); throw e; }
  };
  const session = async (uri, fn, login) => {
    const c = await connect(uri, login);
    open.add(c);
    try { return await fn(c); } finally { open.delete(c); await c.end().catch(() => {}); }
  };
  const learn = (uri) => { const p = parseDatabaseUrl(uri); scrub.add(uri, p.password, p.host.length > 12 ? p.host : null); return p; };

  try {
    const plan = await step("Read project settings", async () => {
      const [project, branches] = [await api.project(), await api.listBranches()];
      const src = sourceBranch ? branches.find((b) => b.id === sourceBranch || b.name === sourceBranch) : branches.find((b) => b.default || b.primary);
      if (!src) throw new Error("the source branch was not found in this project");
      const dbs = await api.databases(src.id);
      const db = database ? dbs.find((d) => d.name === database) : dbs.length === 1 ? dbs[0] : dbs.find((d) => d.name === "neondb");
      if (!db) throw new Error(`choose the database with --database (this branch has ${dbs.length})`);
      const retention = Number(project?.history_retention_seconds);
      report.source = { branch: src.name, isDefault: Boolean(src.default || src.primary), protected: Boolean(src.protected), database: db.name };
      report.historySeconds = Number.isFinite(retention) ? retention : null;
      report.leftovers = branches.filter((b) => String(b.name).startsWith(BRANCH_PREFIX)).map((b) => b.name);
      if (point && report.historySeconds !== null && point.getTime() < Date.now() - retention * 1000) throw new Error(`the restore point is older than the ${(retention / 3600).toFixed(1)} hours of history this project keeps`);
      return { src, db, existingIds: new Set(branches.map((b) => b.id)) };
    });

    const srcUri = await api.connectionUri(plan.src.id, plan.db.name, plan.db.owner_name);
    const srcAt = learn(srcUri);
    const before = await step("Read the source (read only)", () => session(srcUri, snapshot));
    const at = point ?? new Date(before.at);
    report.restorePoint = at.toISOString();
    if (point === null) await wait(settleMs); // the restore point must lie in the past for Neon

    const copyInfo = await step("Create the restore branch", async () => {
      const name = `${BRANCH_PREFIX}${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(4).toString("hex")}`;
      report.branchName = name;
      return api.createRestoreBranch({ name, parentId: plan.src.id, timestamp: at.toISOString(), existingIds: plan.existingIds });
    });
    const copyUri = await step("Wait until the branch is ready", async () => {
      await api.waitForOperations(copyInfo.operations, { check: stopIfAborted });
      const uri = await api.connectionUri(copyInfo.id, plan.db.name, plan.db.owner_name);
      const c = learn(uri);
      if (c.host === srcAt.host && c.port === srcAt.port && c.database === srcAt.database) throw new Error("the restored copy has the same address as the source; stopping");
      for (let i = 1; ; i++) {
        stopIfAborted();
        try { await session(uri, (x) => x.query("SELECT 1")); return uri; } catch (e) { if (i >= 15) throw e; await wait(connectRetryMs); }
      }
    });

    const copy = await step("Verify the restored chain and data", async () => {
      const s = await session(copyUri, snapshot);
      if (s.timeline && s.timeline === before.timeline) throw new Error("the restored copy is the source itself; stopping");
      return s;
    });
    let app;
    if (masterKey) app = await step("Sign in to the copy as the app", async () => {
      try {
        const password = dbRolePassword(ROLE_NAMES.app); scrub.add(password);
        return await session(copyUri, (c) => appRoleCheck(c, copy.tenants), { user: ROLE_NAMES.app, password });
      } catch (e) { return { error: scrub.error(e) }; }
    });
    const { after, sourceHashes } = await step("Compare with the source (read only)", () => session(srcUri, async (c) => ({
      after: await snapshot(c), sourceHashes: await hashesAt(c, copy.tenants.map((t) => [t, copy.chains[t].headSeq])),
    })));
    Object.assign(report, evaluate({ exact: report.exact, before, copy, after, sourceHashes, app, hasKey: masterKey }));
    report.chains = copy.tenants.map((t) => ({ tenant: t, copySeq: copy.chains[t].headSeq, copyHash: copy.chains[t].headHash, sourceSeq: after.chains[t]?.headSeq ?? null, sourceHash: after.chains[t]?.headHash ?? null, newest: copy.chains[t].newest ? new Date(copy.chains[t].newest).toISOString() : null }));
    report.rows = Object.values(copy.counts).flatMap((s) => Object.values(s)).reduce((a, b) => a + b, 0);
    report.version = copy.version;
  } catch (e) {
    report.error = scrub.error(e);
  } finally {
    for (const c of open) await c.end().catch(() => {});
    const t0 = Date.now();
    report.cleanup = await api.deleteOwnBranch().catch((e) => ({ deleted: false, reason: scrub.error(e) }));
    if (report.cleanup.reason !== "no branch was created") {
      report.steps.push({ name: "Delete the restore branch", ms: Date.now() - t0, ok: report.cleanup.deleted });
      log(`${report.cleanup.deleted ? "done  " : "FAILED"}  Delete the restore branch (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    }
  }
  const ms = (n) => report.steps.find((s) => s.name === n)?.ms ?? 0;
  report.restoreMs = ms("Create the restore branch") + ms("Wait until the branch is ready");
  report.totalMs = Date.now() - started;
  report.verdict = verdictOf(report.checks, report.error, report.cleanup);
  return report;
}

// ---------------------------------------------------------------- report
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const cell = (v) => String(v ?? "-").replace(/[|\r\n`<>]/g, " ");
export function renderReport(r, scrub = createScrubber()) {
  const L = [];
  L.push(r.standIn ? "# Local restore test against a stand-in for Neon" : "# Neon restore drill", "");
  if (r.standIn) L.push("> **This is a local test, not the Neon drill.** The Neon API was a stand-in on the test machine. Times here say nothing about Neon.", "");
  L.push(`**Result: ${r.verdict}.**`, "");
  L.push("| | |", "|---|---|", `| Started | ${r.startedAt} |`, `| Source | branch ${cell(r.source?.branch)}${r.source?.isDefault ? " (default)" : ""}, database ${cell(r.source?.database)} |`,
    `| Restore point | ${cell(r.restorePoint)}${r.exact ? " (the moment the source was read)" : ""} |`,
    `| Postgres | ${cell(r.version)} |`, `| Rows checked | ${cell(r.rows?.toLocaleString("en-US"))} |`);
  if (r.error) L.push("", `**The drill stopped early:** ${cell(r.error)}`);
  L.push("", "## Times", "", "| Step | Time | |", "|---|---:|---|", ...r.steps.map((s) => `| ${s.name} | ${secs(s.ms)} | ${s.ok ? "ok" : "failed"} |`), `| **Whole drill** | **${secs(r.totalMs)}** | |`);
  L.push("", "## Against the targets", "");
  if (r.standIn) L.push("Not measured: this was not Neon.");
  else {
    const h = r.historySeconds;
    L.push(`- **Restore within ${TARGETS.restoreHours} hours:** a usable copy was ready ${r.restoreMs && !r.error ? secs(r.restoreMs) + " after the request" : "- not reached"}. This leaves out the time to notice the problem, decide, switch the app over and redeploy.`);
    L.push(h === null ? "- **Lose at most 15 minutes:** Neon did not report how much history the project keeps." : `- **Lose at most ${TARGETS.dataLossMinutes} minutes:** the project keeps ${(h / 3600).toFixed(1)} hours of history. Any moment in it can be restored. A problem noticed later than that cannot be undone this way.`);
  }
  if (r.checks.length) L.push("", "## Checks", "", ...r.checks.map((c) => `- ${{ pass: "Pass", note: "Note", review: "**Review**", fail: "**Fail**" }[c.level]}: ${cell(c.text)}`));
  if (r.chains?.length) L.push("", "## Chain heads", "", "| Tenant | Copy: event | Copy: hash | Source: event | Source: hash | Newest event in the copy |", "|---|---:|---|---:|---|---|",
    ...r.chains.map((c) => `| ${cell(c.tenant)} | ${c.copySeq} | ${c.copyHash.slice(0, 16)} | ${cell(c.sourceSeq)} | ${cell(c.sourceHash?.slice(0, 16))} | ${cell(c.newest)} |`));
  if (r.diffs.length) L.push("", "## Row counts that differ", "", "| Table | Tenant | Source | Copy | Meaning |", "|---|---|---:|---:|---|", ...r.diffs.map((d) => `| ${cell(d.table)} | ${cell(d.scope)} | ${cell(d.source)} | ${cell(d.copy)} | ${cell(d.meaning)} |`));
  L.push("", "## Clean-up", "");
  if (r.cleanup?.deleted) L.push(`The drill deleted the branch it created (${cell(r.branchName)}). It deleted nothing else.`);
  else if (r.cleanup?.reason === "no branch was created") L.push("No branch was created, so there was nothing to delete.");
  else L.push(`**The branch ${cell(r.branchName)} was not deleted** (${cell(r.cleanup?.reason)}). Delete it in the Neon console under Branches: it holds a full copy of the data.`);
  if (r.leftovers?.length) L.push("", `Older drill branches were already in the project and were left alone: ${r.leftovers.map(cell).join(", ")}. Delete them in the Neon console if nobody is using them.`);
  L.push("", "## What this does not show", "", "Ledger content is compared through its hash chain. Other tables are compared by row count, which does not show whether a row's content is right. The drill never pointed the app at the copy.", "");
  return scrub.clean(L.join("\n"));
}
