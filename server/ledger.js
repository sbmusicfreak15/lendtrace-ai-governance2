// Verifying a tenant's ledger, in batches so that no statement has to read a whole large ledger.
// Modes: full (everything now), incremental (what is new since the newest good checkpoint, and the newest checkpoints)
// and daily (incremental, then the rolling full pass continues). docs/EVIDENCE.md, section 2, says what each one detects,
// together with the comparison with the write-once archive. Every checkpoint is written by this file or, after an
// investigation, by checkpointReviews.js.
import { withTenant } from "./db.js";
import { safeEqualString, sweepMac } from "./keys.js";
import { readCheckpoints, writeCheckpointOnce } from "./checkpoints.js";

export const ZERO_HASH = "0".repeat(64);
export const BATCH = 10_000;
const FIRST = Object.freeze({ seq: 0, hash: ZERO_HASH });

const headOf = async (c) => {
  const h = (await c.query("SELECT seq, hash FROM lt.ledger_events WHERE tenant_id = lt.current_tenant() ORDER BY seq DESC LIMIT 1")).rows[0];
  return h ? { seq: Number(h.seq), hash: h.hash } : FIRST;
};

async function batch(c, from, to, size = BATCH) {
  const r = (await c.query("SELECT * FROM lt.verify_range($1, $2, $3, $4)", [from.seq, from.hash, to, size])).rows[0];
  return { checked: Number(r.checked), ok: r.ok, firstBadSeq: r.first_bad_seq == null ? null : Number(r.first_bad_seq), reason: r.reason, at: { seq: Number(r.last_seq), hash: r.last_hash } };
}

/** Checks (from, to]. complete is false when the time ran out first; everything up to `at` was then still verified. */
async function walk(c, from, to, deadline, size) {
  let at = from; let checked = 0;
  while (at.seq < to) {
    if (checked && Date.now() > deadline) return { checked, ok: true, firstBadSeq: null, reason: null, at, complete: false };
    const r = await batch(c, at, to, size);
    checked += r.checked; at = r.at;
    if (!r.ok) return { ...r, checked, at, complete: true };
    if (!r.checked) break;
  }
  return { checked, ok: true, firstBadSeq: null, reason: null, at, complete: true };
}

/** Verifies in the caller's tenant transaction. The one definition of "verified"; see the top of this file for the modes. */
export async function verifyLedger(c, tenant, { mode = "full", maxMs = 45_000, batchSize = BATCH } = {}) {
  const deadline = Date.now() + maxMs;
  const head = await headOf(c); // events appended while this runs belong to the next check
  const { checkpoint, bad, checkpoints, good } = await readCheckpoints(c, tenant, { recent: mode !== "full" });
  const from = mode === "full" || !good ? FIRST : { seq: good.seq, hash: good.hash };
  const v = await walk(c, from, head.seq, deadline, batchSize);
  const out = { ...describe({ v, from, mode, bad }), good, checkpoint, checkpoints, fullPass: fullPassOf((await readSweep(c, tenant)).sweep) };
  if (mode === "full" && !out.verification.ok) out.holdAt = await before(c, v.at, bad.length ? bad[0].seq : Infinity);
  return out;
}

// The last verified position in front of a failure: v.at, or earlier if a checkpoint before it failed.
async function before(c, at, badSeq) {
  if (badSeq > at.seq) return at;
  const e = badSeq > 1 ? (await c.query("SELECT seq, hash FROM lt.ledger_events WHERE tenant_id = lt.current_tenant() AND seq = $1", [badSeq - 1])).rows[0] : null;
  return e ? { seq: Number(e.seq), hash: e.hash } : FIRST;
}

const INVALID_SIGNATURE = {
  "another key": "signed checkpoint was signed with a different key", "this key": "signed checkpoint has an altered signature or content",
  unknown: "signed checkpoint has an invalid signature (altered, or signed with a different key)",
};

function describe({ v, from, mode, bad }) {
  const first = bad[0] ?? null;
  return {
    verification: {
      mode, complete: v.complete, fromSeq: from.seq + 1, checked: v.checked, ok: v.ok && !first, chainOk: v.ok,
      firstBadSeq: v.firstBadSeq ?? first?.seq ?? null,
      reason: v.reason ?? (first ? (first.matchesChain ? INVALID_SIGNATURE[first.signedWith] : "signed checkpoint does not match the chain: events were removed or rewritten") : null),
      headSeq: v.at.seq, headHash: v.at.hash,
    },
    failedCheckpoint: first && { seq: first.seq, macValid: first.macValid, matchesChain: first.matchesChain, signedWith: first.signedWith },
  };
}

/**
 * With write, signs the last verified position unless anything failed: a checkpoint over a failure would hide it.
 * If time ran out, what was verified so far is signed, so the next incremental check continues from there.
 * After every write this runs with { write: true, mode: "incremental" } (server/evidence/anchor.js).
 */
export async function verifyAndCheckpoint(tenant, { write = false, mode = "full", maxMs, batchSize } = {}) {
  return withTenant("app", tenant, async (c) => {
    const x = await verifyLedger(c, tenant, { mode, maxMs, batchSize });
    const { ok, headSeq, headHash } = x.verification;
    let wrote = null;
    if (write && ok && headSeq > (x.good?.seq ?? 0) && await writeCheckpointOnce(c, tenant, headSeq, headHash)) wrote = { seq: headSeq, hash: headHash };
    return { ...x, wroteCheckpoint: wrote };
  });
}

// ---------------------------------------------------------------- the rolling full pass
const ms = (d) => (d == null ? null : new Date(d).getTime());
const macOf = (tenant, s) => sweepMac(tenant, [s.startedAt, s.at.seq, s.at.hash, s.completedAt, s.completedSeq]);
const fullPassOf = (s) => (s?.completedAt == null ? null : { completedAt: new Date(s.completedAt).toISOString(), throughSeq: s.completedSeq });

/** The stored progress, if its signature is ours and the ledger still has the hash it stopped at. */
async function readSweep(c, tenant) {
  const r = (await c.query(`SELECT s.*, e.hash AS chain_hash FROM lt.ledger_sweeps s
    LEFT JOIN lt.ledger_events e ON e.tenant_id = s.tenant_id AND e.seq = s.position WHERE s.tenant_id = $1`, [tenant])).rows[0];
  if (!r) return { sweep: null, rejected: false };
  const sweep = { startedAt: ms(r.started_at), at: { seq: Number(r.position), hash: r.position_hash }, completedAt: ms(r.completed_at), completedSeq: r.completed_seq == null ? null : Number(r.completed_seq) };
  if (!safeEqualString(macOf(tenant, sweep), r.mac)) return { sweep: null, rejected: true };
  if ((sweep.at.seq === 0 ? ZERO_HASH : r.chain_hash) !== sweep.at.hash) sweep.at = FIRST;
  return { sweep, rejected: false };
}
async function writeSweep(c, tenant, s) {
  await c.query(`INSERT INTO lt.ledger_sweeps AS w (tenant_id, started_at, position, position_hash, completed_at, completed_seq, mac) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (tenant_id) DO UPDATE SET started_at = excluded.started_at, position = excluded.position, position_hash = excluded.position_hash,
      completed_at = excluded.completed_at, completed_seq = excluded.completed_seq, mac = excluded.mac, updated_at = now()`,
  [tenant, new Date(s.startedAt), s.at.seq, s.at.hash, s.completedAt == null ? null : new Date(s.completedAt), s.completedSeq, macOf(tenant, s)]);
}
const lockSweep = (c, tenant) => c.query("SELECT pg_advisory_xact_lock(hashtextextended('lt.sweep:' || $1, 0))", [tenant]);

/**
 * Continues the pass until `to` or the deadline, saving after every batch, so a run that is cut off loses one batch.
 * Each batch covers the events and every checkpoint that signs one of them. At `to` the pass is complete and the next call
 * starts again at the first event. A failure stops the pass in front of the failing batch or event: every later run meets
 * it again, so the alert cannot close while it is still wrong.
 */
export async function continueSweep(tenant, { to, deadline }) {
  let checked = 0;
  for (;;) {
    const step = await withTenant("app", tenant, async (c) => {
      await lockSweep(c, tenant);
      const s = (await readSweep(c, tenant)).sweep ?? { startedAt: Date.now(), at: FIRST, completedAt: null, completedSeq: null };
      const r = await batch(c, s.at, to); let bad = [];
      if (r.ok && r.checked) ({ bad } = await readCheckpoints(c, tenant, { after: s.at.seq || -1, to: r.at.seq }));
      if (bad.length) Object.assign(r, { ok: false, at: s.at, cpBad: bad });
      const next = { ...s, at: r.at };
      const done = r.ok && r.at.seq >= to;
      if (done) Object.assign(next, { startedAt: Date.now(), at: FIRST, completedAt: Date.now(), completedSeq: r.at.seq });
      await writeSweep(c, tenant, next);
      return { ...r, finished: done, stop: done || !r.checked, sweep: next };
    });
    checked += step.checked;
    if (!step.ok || step.stop || Date.now() > deadline) return { ok: step.ok, checked, firstBadSeq: step.firstBadSeq, reason: step.reason, badCheckpoints: step.cpBad ?? [], at: step.at, passComplete: step.finished, sweep: step.sweep };
  }
}

/** After a full check failed: puts the rolling pass in front of the failure, so the daily check keeps reporting it. */
export async function holdSweepAt(tenant, at) {
  await withTenant("app", tenant, async (c) => {
    await lockSweep(c, tenant);
    const s = (await readSweep(c, tenant)).sweep;
    await writeSweep(c, tenant, { startedAt: s?.startedAt ?? Date.now(), completedAt: s?.completedAt ?? null, completedSeq: s?.completedSeq ?? null, at });
  });
}

/**
 * The scheduled check of several ledgers within one time budget: first what is new in every ledger, then the rolling
 * full passes, the ledger that has waited longest first. Returns one result per tenant, shaped like verifyAndCheckpoint().
 */
export async function verifyDaily(tenants, { deadline }) {
  const results = new Map();
  for (const [i, t] of tenants.entries()) {
    // Each ledger may use an equal share of what is left, and half of the total stays for the full passes.
    const share = Math.max(1000, (deadline - Date.now()) / 2 / (tenants.length - i));
    results.set(t, await verifyAndCheckpoint(t, { write: true, mode: "incremental", maxMs: share }));
  }
  const waiting = [...results].filter(([, r]) => r.verification.ok && r.verification.headSeq > 0)
    .sort(([, a], [, b]) => Date.parse(a.fullPass?.completedAt ?? 0) - Date.parse(b.fullPass?.completedAt ?? 0));
  for (const [i, [t, r]] of waiting.entries()) {
    const now = Date.now(); if (now > deadline) break;
    const s = await continueSweep(t, { to: r.verification.headSeq, deadline: now + (deadline - now) / (waiting.length - i) });
    r.fullPass = fullPassOf(s.sweep); r.sweep = { checked: s.checked, position: s.at.seq, passComplete: s.passComplete, startedAt: new Date(s.sweep.startedAt).toISOString() };
    if (s.badCheckpoints.length) { const d = describe({ v: { complete: true, checked: 0, ok: true, at: s.at }, from: FIRST, bad: s.badCheckpoints }); r.failedCheckpoint = d.failedCheckpoint; Object.assign(r.verification, { ok: false, firstBadSeq: d.verification.firstBadSeq, reason: d.verification.reason }); }
    else if (!s.ok) Object.assign(r.verification, { ok: false, chainOk: false, firstBadSeq: s.firstBadSeq, reason: s.reason, headSeq: s.at.seq, headHash: s.at.hash });
  }
  for (const r of results.values()) r.verification.mode = "daily";
  return results;
}
