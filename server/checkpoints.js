// Signed checkpoints: writing them, and checking them against the ledger.
//
// A checkpoint is written after every write, so there can be as many checkpoints as there are writes. A check that runs
// after a write or when a page opens therefore reads only the newest ones; a full check, and the rolling daily pass,
// read all of them. What each check proves is in docs/EVIDENCE.md, section 2.
import { checkpointKeyFingerprint, checkpointReviewMac, checkpointSigner, CHECKPOINT_KEY_ID, safeEqualString } from "./keys.js";

export const RECENT = 500;   // how many of the newest checkpoints a quick check looks at
const PAGE = 5000;
const LISTED = 100;          // positions named in an answer; the counts are always complete
const ZERO_HASH = "0".repeat(64);
const COLUMNS = "k.id, k.seq, k.hash, k.mac, k.key_id, k.key_fingerprint, k.created_at";
const WITH_CHAIN = "LEFT JOIN lt.ledger_events e ON e.tenant_id = k.tenant_id AND e.seq = k.seq";

function judge(tenant, rows) {
  const ours = checkpointKeyFingerprint(); const sign = checkpointSigner();
  return rows.map((k) => {
    const seq = Number(k.seq);
    const macValid = k.key_id === CHECKPOINT_KEY_ID && safeEqualString(sign(tenant, seq, k.hash), k.mac);
    return { id: k.id, seq, hash: k.hash, createdAt: k.created_at, macValid, matchesChain: (seq === 0 ? ZERO_HASH : k.chain_hash) === k.hash,
      signedWith: k.key_fingerprint == null ? "unknown" : k.key_fingerprint === ours ? "this key" : "another key" };
  });
}
const isGood = (k) => k.macValid && k.matchesChain;

// A review counts only while its signature is ours and the checkpoint that replaced the failed one is good.
async function closedIds(c, tenant, bad) {
  const closed = new Set();
  for (let i = 0; i < bad.length; i += PAGE) {
    const rows = (await c.query(`SELECT r.checkpoint_id, r.replaced_by, r.reason, r.mac AS review_mac, ${COLUMNS}, e.hash AS chain_hash FROM lt.ledger_checkpoint_reviews r
      JOIN lt.ledger_checkpoints k ON k.tenant_id = r.tenant_id AND k.id = r.replaced_by ${WITH_CHAIN} WHERE r.tenant_id = $1 AND r.checkpoint_id = ANY($2::bigint[])`, [tenant, bad.slice(i, i + PAGE).map((k) => k.id)])).rows;
    judge(tenant, rows).forEach((k, n) => { const r = rows[n]; if (isGood(k) && safeEqualString(checkpointReviewMac(tenant, r.checkpoint_id, r.replaced_by, r.reason), r.review_mac)) closed.add(r.checkpoint_id); });
  }
  return closed;
}

/**
 * Checks signed checkpoints in the caller's tenant transaction. Which ones:
 *   default            all of them
 *   { recent: true }   the newest 500, and every one beyond the end of the ledger
 *   { after, to }      those that sign a position in (after, to]
 * Returns the checkpoint written last, the furthest good one, and those that failed and were not reviewed (`bad`).
 */
export async function readCheckpoints(c, tenant, { recent = false, after = -1, to = null } = {}) {
  let good = null; let latest = null; let checked = 0; const failed = [];
  const take = (rows) => {
    for (const k of judge(tenant, rows)) {
      checked++;
      if (!latest || BigInt(k.id) > BigInt(latest.id)) latest = k;
      if (!isGood(k)) failed.push(k); else if (!good || k.seq > good.seq) good = k;
    }
  };
  if (recent) {
    take((await c.query(`SELECT ${COLUMNS}, e.hash AS chain_hash FROM (
        SELECT * FROM (SELECT * FROM lt.ledger_checkpoints n WHERE n.tenant_id = $1 ORDER BY n.id DESC LIMIT $2) newest
        UNION SELECT * FROM (SELECT * FROM lt.ledger_checkpoints b WHERE b.tenant_id = $1 AND b.seq > coalesce((SELECT max(h.seq) FROM lt.ledger_events h WHERE h.tenant_id = $1), 0) ORDER BY b.seq DESC LIMIT $2) beyond
      ) k ${WITH_CHAIN}`, [tenant, RECENT])).rows);
  } else {
    let from = { seq: after, id: "9223372036854775807" };
    for (;;) {
      const rows = (await c.query(`SELECT ${COLUMNS}, e.hash AS chain_hash FROM lt.ledger_checkpoints k ${WITH_CHAIN}
        WHERE k.tenant_id = $1 AND (k.seq, k.id) > ($2::bigint, $3::bigint) AND ($4::bigint IS NULL OR k.seq <= $4) ORDER BY k.seq, k.id LIMIT $5`, [tenant, from.seq, from.id, to, PAGE])).rows;
      take(rows);
      if (rows.length < PAGE) break;
      from = { seq: rows.at(-1).seq, id: rows.at(-1).id };
    }
  }
  const closed = failed.length ? await closedIds(c, tenant, failed) : new Set();
  const bySeq = (a, b) => a.seq - b.seq || Number(BigInt(a.id) - BigInt(b.id));
  const bad = failed.filter((k) => !closed.has(k.id)).sort(bySeq); const reviewed = failed.filter((k) => closed.has(k.id)).sort(bySeq);
  const { id: _id, ...shown } = latest ?? {};
  return {
    checkpoint: latest && shown, good: good && { seq: good.seq, hash: good.hash }, bad,
    checkpoints: { count: checked, all: recent ? checked < RECENT : after < 0 && to == null, failedCount: bad.length, failed: bad.slice(0, LISTED).map((k) => k.seq), reviewedCount: reviewed.length, reviewed: reviewed.slice(-LISTED).map((k) => k.seq) },
  };
}

/** Signs a position. Returns the checkpoint's id. */
export async function writeCheckpoint(c, tenant, seq, hash) {
  return (await c.query("INSERT INTO lt.ledger_checkpoints (tenant_id, seq, hash, mac, key_id, key_fingerprint) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [tenant, seq, hash, checkpointSigner()(tenant, seq, hash), CHECKPOINT_KEY_ID, checkpointKeyFingerprint()])).rows[0].id;
}

/** As writeCheckpoint, unless another instance has signed this position or a later one meanwhile. Returns true if it wrote. */
export async function writeCheckpointOnce(c, tenant, seq, hash) {
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('lt.checkpoint:' || $1, 0))", [tenant]);
  const later = (await c.query("SELECT k.seq, k.hash, k.mac, k.key_id FROM lt.ledger_checkpoints k WHERE k.tenant_id = $1 AND k.seq >= $2 ORDER BY k.seq DESC LIMIT 1", [tenant, seq])).rows[0];
  if (later && later.key_id === CHECKPOINT_KEY_ID && safeEqualString(checkpointSigner()(tenant, Number(later.seq), later.hash), later.mac)) return false;
  await writeCheckpoint(c, tenant, seq, hash);
  return true;
}
