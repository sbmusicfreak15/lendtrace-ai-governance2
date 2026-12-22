// What the connector page shows next to the ledger: recent checkpoints with their timestamp and archive record.
import { withTenant } from "../db.js";
import { COMPARE_EVERY_MINUTES, pendingWork, STAMP_EVERY_MINUTES } from "./anchor.js";
import { archiveConfig } from "./archive.js";
import { readStamp, tsaConfig } from "./tsa.js";

export async function evidenceStatus(tenant) {
  const archive = archiveConfig(); const tsa = tsaConfig();
  const pending = await pendingWork(tenant);
  const { rows, stamps, check, explained } = await withTenant("app", tenant, async (c) => {
    const rows = (await c.query(
      `SELECT c.seq, c.hash, c.created_at, o.stored_at, o.lock_mode, o.retain_until
       FROM (SELECT DISTINCT ON (seq, hash) id, seq, hash, created_at FROM lt.ledger_checkpoints WHERE tenant_id = $1 ORDER BY seq DESC, hash, id LIMIT 10) c
       LEFT JOIN LATERAL (SELECT * FROM lt.evidence_objects x WHERE x.tenant_id = $1 AND x.kind = 'checkpoint' AND x.seq = c.seq AND x.hash = c.hash ORDER BY x.id DESC LIMIT 1) o ON true ORDER BY c.seq DESC, c.id DESC`, [tenant])).rows;
    const check = (await c.query("SELECT at, ok, compared, complete, newest_seq, problem FROM lt.evidence_checks ORDER BY id DESC LIMIT 1")).rows[0];
    const explained = (await c.query("SELECT count(*)::int AS n FROM lt.evidence_exceptions")).rows[0].n;
    const stamps = (await c.query("SELECT s.seq, s.hash, s.response FROM lt.evidence_timestamps s JOIN unnest($1::bigint[], $2::text[]) AS p(seq, hash) ON p.seq = s.seq AND p.hash = s.hash WHERE s.tenant_id = $3 ORDER BY s.id DESC LIMIT 40", [rows.map((r) => r.seq), rows.map((r) => r.hash), tenant])).rows;
    return { rows, stamps, check, explained };
  });
  const verified = new Map(); // shown only after checking the signature again
  for (const s of stamps) { const v = await readStamp(s, { tenant, seq: Number(s.seq), hash: s.hash }); if (v) verified.set(s.seq + s.hash, { at: v.gen_time, provider: v.provider }); }
  return {
      timestamps: { state: tsa.state, provider: tsa.provider?.name ?? null, everyMinutes: STAMP_EVERY_MINUTES },
      archive: { state: archive.state, lockMode: archive.mode ?? null, retentionDays: archive.mode === "BUCKET_DEFAULT" ? null : archive.days ?? null, compareEveryMinutes: COMPARE_EVERY_MINUTES },
      pending: { events: pending.events, checkpoints: pending.checkpoints, timestamps: pending.timestamps },
      lastComparison: check ? { at: check.at, ok: check.ok, compared: check.compared, complete: check.complete, newestSeq: check.newest_seq == null ? null : Number(check.newest_seq), problem: check.problem } : null,
      explainedDifferences: explained,
      checkpoints: rows.map((r) => ({ seq: Number(r.seq), hash: r.hash, signedAt: r.created_at,
        timestamp: verified.get(r.seq + r.hash) ?? null,
        archived: r.stored_at ? { at: r.stored_at, lockMode: r.lock_mode, retainUntil: r.retain_until } : null })),
  };
}
