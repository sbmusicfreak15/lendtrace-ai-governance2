// Closing failed checkpoints through the signed-review mechanism (migration 012). Both callers connect as the owner:
//   scripts/ops-checkpoint.mjs        a person, after an investigation or a key rotation
//   scripts/preview-checkpoints.mjs   the build of a preview deployment, for checkpoints copied from production
import { checkpointReviewMac } from "./keys.js";
import { readCheckpoints, writeCheckpoint } from "./checkpoints.js";
import { verifyLedger } from "./ledger.js";
import { audit } from "./store.js";

// Closing a checkpoint needs every event verified now, however long that takes: these callers have no request deadline.
export const WHOLE = Object.freeze({ mode: "full", maxMs: Infinity });

/**
 * Signs the current head and records a review of each checkpoint in `failed`. Call it inside a transaction with the tenant
 * set. Refuses if the chain itself does not verify.
 */
export async function closeCheckpoints(c, tenant, failed, { reason, actor }) {
  const { verification: v } = await verifyLedger(c, tenant, WHOLE);
  if (!v.chainOk) throw new Error(`The chain does not verify (first break at sequence ${v.firstBadSeq}: ${v.reason}). Not signing it.`);
  if (v.headSeq === 0) throw new Error("The ledger is empty; there is nothing to sign.");
  const id = await writeCheckpoint(c, tenant, v.headSeq, v.headHash);
  // After a key rotation, or in a preview copy, every checkpoint fails, and there is one for every write.
  for (let i = 0; i < failed.length; i += 5000) {
    const part = failed.slice(i, i + 5000);
    await c.query("INSERT INTO lt.ledger_checkpoint_reviews (tenant_id, checkpoint_id, replaced_by, reason, mac) SELECT $1, x.id, $2, $3, x.mac FROM unnest($4::bigint[], $5::text[]) AS x(id, mac)",
      [tenant, id, reason, part.map((k) => k.id), part.map((k) => checkpointReviewMac(tenant, k.id, id, reason))]);
  }
  await audit(c, { tenant, channel: "admin", decision: "info", reason: `checkpoint re-signed at sequence ${v.headSeq}, ${failed.length} failed checkpoint(s) reviewed: ${reason}`, actor });
  return { seq: v.headSeq, checked: v.checked, closed: failed.length };
}

/** Serializes writers of reviews for one tenant until the transaction ends. */
export const lockReviews = (c, tenant) => c.query("SELECT pg_advisory_xact_lock(hashtextextended('lt.checkpoint-reviews:' || $1, 0))", [tenant]);

export const PREVIEW_REASON = "Preview copy of production: signed with production's key, which this deployment does not have. The checkpoint still matches the chain.";

/**
 * A preview database is a copy of production's, and previews have their own LT_MASTER_KEY, so the copied checkpoints cannot
 * verify there. Records them as reviewed. Does nothing unless VERCEL_ENV is exactly "preview".
 * A checkpoint qualifies only if it still matches the chain and does not claim to be signed with this deployment's key. If
 * a tenant has any other failed checkpoint, or a broken chain, that tenant is left alone and keeps failing.
 */
export async function reviewCopiedCheckpoints(client, { env = process.env } = {}) {
  if (env.VERCEL_ENV !== "preview") return null;
  const out = [];
  for (const { id: tenant } of (await client.query("SELECT id FROM lt.tenants ORDER BY id")).rows) {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('lt.tenant_id', $1, true)", [tenant]);
      await lockReviews(client, tenant); // a concurrent build waits here, then finds nothing left to do
      const { bad } = await readCheckpoints(client, tenant);
      if (bad.length) {
        const copied = bad.every((k) => !k.macValid && k.matchesChain && k.signedWith !== "this key");
        const chainOk = (await verifyLedger(client, tenant, WHOLE)).verification.chainOk;
        if (copied && chainOk) out.push({ tenant, closed: (await closeCheckpoints(client, tenant, bad, { reason: PREVIEW_REASON, actor: "build:preview" })).closed });
        else out.push({ tenant, closed: 0, left: bad.length });
      }
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; }
  }
  return out;
}
