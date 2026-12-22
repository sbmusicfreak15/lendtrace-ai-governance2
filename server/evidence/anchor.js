// Keeps proof of each ledger's state outside the database.
//
//   after every write   check what is new and sign a checkpoint of the new end (server/ledger.js, incremental mode), then
//                       store it in the write-once archive
//   at most every 15 minutes while there is activity, and daily   timestamp the newest checkpoint
//   at most every 10 minutes while there is activity, and daily   compare the ledger with the archive's list
//
// Everything runs after the response has been sent, so it adds nothing to the caller's wait. A failure is retried on
// the next write, on the five-minute traffic check, and by the daily duty; an alert opens when it stays behind.
// docs/EVIDENCE.md, section 2, says what each check detects and which gap remains.
import { createHash } from "node:crypto";
import { withTenant } from "../db.js";
import { background } from "../http.js";
import { checkpointMac, CHECKPOINT_KEY_ID, safeEqualString } from "../keys.js";
import { verifyAndCheckpoint } from "../ledger.js";
import { log } from "../log.js";
import { raiseAlert, recoverAlert } from "../ops/alerts.js";
import { noteVerification } from "../ops/conditions.js";
import { ArchiveError, archiveConfig, list, put } from "./archive.js";
import { checkpointFolder, checkpointKey, parseCheckpointKey, statementOf, timestampKey } from "./names.js";
import { readStamp, requestTimestamp, TimestampError, tsaConfig } from "./tsa.js";

export const STAMP_EVERY_MINUTES = 15;
export const COMPARE_EVERY_MINUTES = 10;
export const BEHIND_AFTER_MINUTES = 60;
export const UNSTAMPED_AFTER_HOURS = 26;
export const UNCOMPARED_AFTER_HOURS = 30;
const SIGN_MS = 5000; // a first check of a large ledger continues where this one stopped
const PAUSE_MS = 60_000;
const paused = { archive: 0, tsa: 0 }; // after a failure this instance waits a minute, so an outage elsewhere costs little
export const resumeAnchoring = () => { paused.archive = 0; paused.tsa = 0; }; // used by tests
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

export const evidenceConfigured = () => ({ archive: archiveConfig().state, timestamps: tsaConfig().state });

// ---------------------------------------------------------------- checkpoints
const macValid = (tenant, c) => c.key_id === CHECKPOINT_KEY_ID && safeEqualString(checkpointMac(tenant, Number(c.seq), c.hash), c.mac);

/**
 * Checks the events since the last good checkpoint and signs the new end. Never signs over a failure. A burst of writes
 * becomes one checkpoint per pass. Returns { wrote, problem, result }.
 */
export async function checkpointOnWrite(tenant) {
  const result = await verifyAndCheckpoint(tenant, { write: true, mode: "incremental", maxMs: SIGN_MS });
  const cp = result.failedCheckpoint;
  return { wrote: result.wroteCheckpoint, problem: result.verification.ok ? null : !result.verification.chainOk ? "chain" : !cp.macValid ? "signature" : "mismatch", result };
}

// ---------------------------------------------------------------- archive
// Checkpoints still to be archived: those beyond the last archived one that the ledger still contains. One archived
// checkpoint fixes every event before it, so older ones that were missed (an outage, or a ledger that existed before the
// archive was switched on) add nothing. A checkpoint that the ledger does not contain is left out: archiving it could
// never be undone, and it has its own alert.
// There can be as many checkpoints as writes, so every query here names the tenant and starts from a position ($1, $2).
// A note about another folder than this deployment's is not a copy here.
const lastArchived = async (c, tenant) => (await c.query(`SELECT o.seq FROM lt.evidence_objects o JOIN lt.ledger_events e ON e.tenant_id = $1 AND e.seq = o.seq AND e.hash = o.hash
  WHERE o.tenant_id = $1 AND o.kind = 'checkpoint' AND starts_with(o.object_key, $2) ORDER BY o.seq DESC LIMIT 1`, [tenant, checkpointFolder(tenant)])).rows[0]?.seq ?? 0;
const UNARCHIVED = `lt.ledger_checkpoints c JOIN lt.ledger_events e ON e.tenant_id = $1 AND e.seq = c.seq AND e.hash = c.hash WHERE c.tenant_id = $1 AND c.seq > $2`;
const UNARCHIVED_STAMPS = `lt.evidence_timestamps s WHERE s.tenant_id = $1
  AND NOT EXISTS (SELECT 1 FROM lt.evidence_objects o WHERE o.tenant_id = $1 AND o.kind = 'timestamp' AND o.seq = s.seq AND o.hash = s.hash)`;
async function unarchived(tenant, limit) {
  const rows = await withTenant("app", tenant, async (c) => (await c.query(
    `SELECT DISTINCT ON (c.seq, c.hash) c.seq, c.hash, c.mac, c.key_id, c.created_at FROM ${UNARCHIVED} ORDER BY c.seq DESC, c.hash, c.id LIMIT $3`, [tenant, await lastArchived(c, tenant), limit])).rows);
  // Oldest of these first: if a pass is cut off, the later ones still count as missing.
  return rows.reverse().map((r) => toPoint(tenant, r));
}
const toPoint = (tenant, r) => ({ tenant, seq: Number(r.seq), hash: r.hash, mac: r.mac, keyId: r.key_id, createdAt: r.created_at });

export async function recordObject(tenant, kind, { seq, hash }, key, body, stored) {
  await withTenant("app", tenant, (c) => c.query(
    `INSERT INTO lt.evidence_objects (tenant_id, kind, seq, hash, object_key, sha256, bytes, lock_mode, retain_until, version_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (tenant_id, object_key) DO NOTHING`, [tenant, kind, seq, hash, key, sha256(body), body.length, stored.lockMode, stored.retainUntil, stored.versionId]));
}

/** Stores checkpoints without a record of a copy, or the `points` given. */
export async function archiveCheckpoints(tenant, { limit = 20, points = null, remainingMs = () => Infinity } = {}) {
  let stored = 0;
  for (const cp of points ? points.slice(0, limit) : await unarchived(tenant, limit)) {
    if (remainingMs() < 3000) break;
    const body = Buffer.from(JSON.stringify({ format: "lendtrace.checkpoint.v1", statement: statementOf(cp), tenant, seq: cp.seq, hash: cp.hash, mac: cp.mac, keyId: cp.keyId, signedAt: new Date(cp.createdAt).toISOString() }, null, 1) + "\n");
    const key = checkpointKey(cp);
    await recordObject(tenant, "checkpoint", cp, key, body, await put(key, body, "application/json"));
    stored++;
  }
  return stored;
}

// ---------------------------------------------------------------- timestamps
/** Timestamps the newest checkpoint, unless it has one or the last was under 15 minutes ago (force ignores that). */
export async function stampNewest(tenant, { force = false } = {}) {
  const { cp, rows } = await withTenant("app", tenant, async (c) => {
    const n = (await c.query("SELECT seq, hash, mac, key_id FROM lt.ledger_checkpoints WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1", [tenant])).rows[0];
    if (!n || !(await c.query("SELECT 1 FROM lt.ledger_events WHERE tenant_id = $1 AND seq = $2 AND hash = $3", [tenant, n.seq, n.hash])).rowCount) return {};
    return { cp: n, rows: (await c.query(
      `SELECT s.seq, s.hash, s.response FROM lt.evidence_timestamps s WHERE s.tenant_id = $1 AND ((s.seq = $2 AND s.hash = $3) OR (NOT $4 AND s.created_at > now() - make_interval(mins => $5))) ORDER BY s.id DESC LIMIT 20`,
      [tenant, n.seq, n.hash, force, STAMP_EVERY_MINUTES])).rows };
  });
  if (!cp || !macValid(tenant, cp)) return 0;
  const point = { tenant, seq: Number(cp.seq), hash: cp.hash };
  for (const r of rows) if (await readStamp(r, { tenant, seq: Number(r.seq), hash: r.hash })) return 0; // a row that does not verify counts for nothing
  const t = await requestTimestamp(Buffer.from(statementOf(point)));
  await withTenant("app", tenant, (c) => c.query(
    `INSERT INTO lt.evidence_timestamps (tenant_id, seq, hash, provider, gen_time, serial, response) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id, seq, hash, serial) DO NOTHING`,
    [tenant, point.seq, point.hash, t.provider, t.time, t.serial, t.response]));
  return 1;
}
export async function archiveTimestamps(tenant, { limit = 20, remainingMs = () => Infinity } = {}) {
  const rows = await withTenant("app", tenant, async (c) => (await c.query(
    `SELECT s.seq, s.hash, s.response FROM ${UNARCHIVED_STAMPS} ORDER BY s.id DESC LIMIT $2`, [tenant, limit])).rows);
  let stored = 0;
  for (const r of rows) {
    if (remainingMs() < 3000) break;
    const point = { tenant, seq: Number(r.seq), hash: r.hash }; const key = timestampKey(point);
    if (!await readStamp(r, point)) { log("warn", "stored timestamp does not verify", { sequence: point.seq }); continue; } // never lock it away in place of a real one
    await recordObject(tenant, "timestamp", point, key, r.response, await put(key, r.response, "application/timestamp-reply"));
    stored++;
  }
  return stored;
}

// ---------------------------------------------------------------- comparison with the archive
/**
 * Compares the ledger with the checkpoints the archive lists. This is what notices events deleted from the end of the
 * ledger together with their checkpoints, and a chain rewritten by someone who also holds the signing key.
 * The other way round, `absent` holds checkpoints that the database says were stored but the bucket does not list: its
 * own notes are not proof, because a database owner can write them.
 */
export async function compareWithArchive(tenant, { maxPages = 1 } = {}) {
  // Read before listing, so that a checkpoint stored in the meantime is not taken for a missing one.
  const noted = await withTenant("app", tenant, async (c) => (await c.query(
    `SELECT c.* FROM (SELECT DISTINCT o.seq, o.hash FROM lt.evidence_objects o WHERE o.tenant_id = $1 AND o.kind = 'checkpoint' AND starts_with(o.object_key, $2) ORDER BY o.seq DESC, o.hash LIMIT $3) o
     JOIN lt.ledger_events e ON e.tenant_id = $1 AND e.seq = o.seq AND e.hash = o.hash
     JOIN LATERAL (SELECT x.seq, x.hash, x.mac, x.key_id, x.created_at FROM lt.ledger_checkpoints x WHERE x.tenant_id = $1 AND x.seq = o.seq AND x.hash = o.hash ORDER BY x.id LIMIT 1) c ON true ORDER BY c.seq DESC`, [tenant, checkpointFolder(tenant), maxPages * 1000])).rows.map((r) => toPoint(tenant, r)));
  const { keys, hidden, complete } = await list(checkpointFolder(tenant), { maxPages });
  const points = [...new Set([...keys, ...hidden])].map((k) => parseCheckpointKey(k, tenant)).filter(Boolean);
  const listed = new Set([...keys, ...hidden]); const oldest = complete ? 0 : points.reduce((m, p) => Math.min(m, p.seq), Infinity);
  const absent = noted.filter((p) => p.seq > oldest && !listed.has(checkpointKey(p)));
  const { missing, head } = await withTenant("app", tenant, async (c) => ({
    head: Number((await c.query("SELECT coalesce(max(seq), 0) AS n FROM lt.ledger_events WHERE tenant_id = $1", [tenant])).rows[0].n),
    missing: (await c.query(
      `SELECT a.seq FROM unnest($1::bigint[], $2::text[]) AS a(seq, hash)
       WHERE NOT EXISTS (SELECT 1 FROM lt.ledger_events e WHERE e.tenant_id = $3 AND e.seq = a.seq AND e.hash = a.hash)
         AND NOT EXISTS (SELECT 1 FROM lt.evidence_exceptions x WHERE x.tenant_id = $3 AND x.seq = a.seq AND x.hash = a.hash) ORDER BY a.seq`, [points.map((p) => p.seq), points.map((p) => p.hash), tenant])).rows,
  }));
  const newest = points.reduce((m, p) => Math.max(m, p.seq), 0);
  let problem = null;
  if (missing.length) {
    const last = Number(missing.at(-1).seq);
    problem = last > head
      ? `The archive holds a signed checkpoint at sequence ${last}, but the ledger ends at ${head}. Records were removed after they were recorded.`
      : `The ledger no longer matches ${missing.length} archived checkpoint${missing.length === 1 ? "" : "s"}, first at sequence ${Number(missing[0].seq)}. Records were rewritten or replaced.`;
  } else if (hidden.length) problem = `${hidden.length} archived checkpoint${hidden.length === 1 ? " was" : "s were"} hidden with a delete marker in the bucket. The locked copies still exist.`;
  else if (absent.length) problem = `${absent.length} checkpoint${absent.length === 1 ? "" : "s"} noted as stored, newest at sequence ${absent[0].seq}, ${absent.length === 1 ? "is not in the archive and is" : "are not in the archive and are"} being stored again. Check which bucket is configured, and who can change it or the database.`;
  const result = { ok: !problem, compared: points.length, complete, newestSeq: newest || null, problem, absent };
  const deep = complete || maxPages > 1;
  await withTenant("app", tenant, async (c) => {
    // One row per change, and at least one every six hours, rather than one per comparison.
    const p = (await c.query("SELECT ok, newest_seq, problem, complete, at > now() - interval '6 hours' AS recent FROM lt.evidence_checks ORDER BY id DESC LIMIT 1")).rows[0];
    if (p && !p.ok && !problem && !deep) return; // a look at the newest page does not settle what a longer one found
    if (p?.recent && p.ok === result.ok && p.problem === problem && p.complete === complete && Number(p.newest_seq ?? 0) === newest) return;
    await c.query("INSERT INTO lt.evidence_checks (tenant_id, ok, compared, complete, newest_seq, problem) VALUES ($1,$2,$3,$4,$5,$6)", [tenant, result.ok, result.compared, complete, result.newestSeq, problem]);
  });
  if (problem) await raiseAlert({ tenant, kind: "evidence_mismatch", key: "evidence-mismatch", severity: "critical", title: "Ledger differs from the archived copy", detail: problem });
  else if (deep) await recoverAlert({ tenant, key: "evidence-mismatch", note: "Every archived checkpoint listed is in the ledger, or its difference was explained by the owner." });
  return result;
}

// ---------------------------------------------------------------- is anything behind?
const COUNTED = 1000; // more than this is reported as this many
export async function pendingWork(tenant) {
  return withTenant("app", tenant, async (c) => {
    const count = async (at, from, order, p) => (await c.query(`SELECT count(*)::int AS n, coalesce(bool_or(x.at < now() - make_interval(mins => ${BEHIND_AFTER_MINUTES})), false) AS late FROM (SELECT ${at} AS at FROM ${from} ORDER BY ${order} LIMIT ${COUNTED}) x`, p)).rows[0];
    const last = (await c.query("SELECT seq, hash, created_at < now() - make_interval(hours => $2) AS old FROM lt.ledger_checkpoints WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1", [tenant, UNSTAMPED_AFTER_HOURS])).rows[0];
    const signed = (await c.query("SELECT coalesce(max(seq), 0) AS n FROM lt.ledger_checkpoints WHERE tenant_id = $1", [tenant])).rows[0].n;
    const cp = await count("c.created_at", UNARCHIVED, "c.seq", [tenant, await lastArchived(c, tenant)]);
    const ts = await count("s.created_at", UNARCHIVED_STAMPS, "s.id", [tenant]);
    const ev = await count("e.recorded_at", "lt.ledger_events e WHERE e.tenant_id = $1 AND e.seq > $2", "e.seq", [tenant, signed]);
    const unstamped = Boolean(last?.old) && !(await c.query("SELECT 1 FROM lt.evidence_timestamps WHERE tenant_id = $1 AND seq = $2 AND hash = $3", [tenant, last.seq, last.hash])).rowCount;
    const compared = (await c.query("SELECT at > now() - make_interval(hours => $2) AS recent FROM lt.evidence_checks WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1", [tenant, UNCOMPARED_AFTER_HOURS])).rows[0]?.recent;
    const first = (await c.query("SELECT created_at < now() - make_interval(hours => $2) AS old FROM lt.ledger_checkpoints WHERE tenant_id = $1 ORDER BY id LIMIT 1", [tenant, UNCOMPARED_AFTER_HOURS])).rows[0];
    return { checkpoints: cp.n, checkpoints_late: cp.late, timestamps: ts.n, timestamps_late: ts.late, events: ev.n, events_late: ev.late, unstamped_late: unstamped, uncompared_late: !compared && Boolean(first?.old) };
  });
}
export async function noteBehind(tenant) {
  const cfg = evidenceConfigured();
  if (cfg.archive === "not_configured" && cfg.timestamps === "not_configured") {
    await recoverAlert({ tenant, key: "evidence-behind", note: "Timestamps and the archive are switched off." });
    return null;
  }
  const p = await pendingWork(tenant); const late = [];
  if (p.events_late) late.push(`${p.events} event${p.events === 1 ? "" : "s"} without a signed checkpoint`);
  if (cfg.archive !== "not_configured" && p.checkpoints_late) late.push(`${p.checkpoints} checkpoint${p.checkpoints === 1 ? "" : "s"} not archived`);
  if (cfg.archive !== "not_configured" && p.timestamps_late) late.push(`${p.timestamps} timestamp${p.timestamps === 1 ? "" : "s"} not archived`);
  if (cfg.timestamps !== "not_configured" && p.unstamped_late) late.push("the newest checkpoint has no timestamp");
  if (cfg.archive !== "not_configured" && p.uncompared_late) late.push(`a comparison with the archive, for more than ${UNCOMPARED_AFTER_HOURS} hours`);
  if (late.length) await raiseAlert({ tenant, kind: "evidence_behind", key: "evidence-behind", severity: "warning", title: "Evidence copies are behind", detail: `Waiting: ${late.join("; ")}. The ledger itself is not affected. Check the archive and timestamp settings.` });
  else await recoverAlert({ tenant, key: "evidence-behind", note: "Every checkpoint is archived and compared and the newest one is timestamped, as far as each is switched on." });
  return late.length ? late : null;
}

// ---------------------------------------------------------------- putting it together
const codeOf = (e) => (e instanceof ArchiveError || e instanceof TimestampError ? e.code : "error");

/** One pass for a tenant. `daily` ignores the pauses and intervals, and compares with the whole list. */
export async function anchor(tenant, { daily = false, remainingMs = () => Infinity } = {}) {
  const cfg = evidenceConfigured(); const out = { checkpoint: null, archived: 0, stamped: 0, failures: [] };
  const signed = await checkpointOnWrite(tenant); out.checkpoint = signed.wrote ?? null;
  if (signed.problem) {
    out.failures.push({ what: "checkpoint", code: signed.problem }); log("warn", "checkpoint refused", { code: signed.problem });
    await noteVerification(tenant, signed.result).catch((e) => log("warn", "verification alert could not be recorded", { error: e }));
  }
  const attempt = async (service, what, fn) => {
    if (cfg[service === "tsa" ? "timestamps" : "archive"] === "not_configured" || (!daily && Date.now() < paused[service]) || remainingMs() < 3000) return;
    try { out[what] += await fn(); }
    catch (e) { paused[service] = Date.now() + PAUSE_MS; out.failures.push({ what, code: codeOf(e) }); log("warn", "evidence copy failed", { step: what, code: codeOf(e), ...(codeOf(e) === "error" ? { error: e } : {}) }); }
  };
  // Compare before archiving: after records were deleted, the first new checkpoint must not pass unnoticed.
  if (cfg.archive === "ready" && !(!daily && Date.now() < paused.archive)) {
    try {
      const due = daily || await withTenant("app", tenant, async (c) => (await c.query("SELECT lt.rate_limit_hit($1, 1, $2) AS ok", ["evidence-compare:" + tenant, COMPARE_EVERY_MINUTES * 60])).rows[0].ok);
      if (due) out.comparison = await compareWithArchive(tenant, { maxPages: daily ? 20 : 1 });
    } catch (e) { out.failures.push({ what: "compared", code: codeOf(e) }); log("warn", "evidence comparison failed", { code: codeOf(e), ...(codeOf(e) === "error" ? { error: e } : {}) }); }
  }
  const limit = daily ? 200 : 20;
  if (out.comparison?.absent.length) await attempt("archive", "archived", () => archiveCheckpoints(tenant, { points: out.comparison.absent, limit, remainingMs }));
  await attempt("archive", "archived", () => archiveCheckpoints(tenant, { limit, remainingMs }));
  await attempt("tsa", "stamped", () => stampNewest(tenant, { force: daily }));
  await attempt("archive", "archived", () => archiveTimestamps(tenant, { limit, remainingMs }));
  return out;
}

/** For the five-minute traffic check: finishes what a background task did not, then opens or closes the alert. */
export async function maintain(tenant) {
  const cfg = evidenceConfigured();
  if (cfg.archive === "ready" || cfg.timestamps === "ready" || (await pendingWork(tenant)).events) await anchor(tenant);
  await noteBehind(tenant);
}

// While one pass runs for a tenant, further writes on this instance ask for one more pass instead of starting another.
const active = new Map();
/** Call after a transaction that appended to a tenant's ledger has committed. Returns at once; never throws. */
export function noteLedgerWrite(tenant) {
  const running = active.get(tenant);
  if (running) { running.again = true; return; }
  const state = { again: false }; active.set(tenant, state);
  background(async () => {
    try { do { state.again = false; await anchor(tenant); } while (state.again); }
    catch (e) { log("warn", "evidence copy failed", { step: "write", error: e }); }
    finally { active.delete(tenant); }
  });
}
export const settled = async () => { while (active.size) await new Promise((r) => setTimeout(r, 20)); }; // used by tests
