// Deletes records whose retention period has ended (lt.retention_policies), one institution at a time. lt.purge_expired()
// skips everything under an active legal hold and writes each run to lt.deletion_log. Never touches the ledger.
import { withRole, withTenant } from "../../db.js";

export const RETENTION_ACTOR = "job:retention-purge";
// Types with a purge of their own, and the duty that runs it. Any other purgeable type that lt.purge_expired() does not
// know fails this duty, so a new one cannot go unnoticed.
export const PURGED_ELSEWHERE = Object.freeze({ signin_attempt: "sign-in-retention", document_download: "document-queue" });

export const retentionPurge = {
  name: "retention-purge", reserveMs: 4000,
  async run({ tenant, tenants, remainingMs }) {
    const counts = { deleted: 0, held: 0, unassigned: 0 };
    const all = await withRole("app", async (c) => (await c.query("SELECT record_type FROM lt.retention_policies WHERE purgeable AND retain_days IS NOT NULL ORDER BY record_type")).rows.map((r) => r.record_type));
    const types = all.filter((x) => !Object.hasOwn(PURGED_ELSEWHERE, x));
    for (const t of await tenants()) {
      for (const type of types) {
        if (remainingMs() < 3000) throw new Error("ran out of time; the rest is purged by the next run");
        const r = await withTenant("app", t, async (c) => (await c.query("SELECT deleted, held FROM lt.purge_expired($1, $2)", [type, RETENTION_ACTOR])).rows[0]);
        counts.deleted += r.deleted; counts.held += r.held;
      }
    }
    // Rows written before an institution was known belong to nobody, so only the platform's own run deletes them.
    if (!tenant) counts.unassigned = await withRole("app", async (c) => (await c.query("SELECT lt.purge_unassigned_audit($1) AS n", [RETENTION_ACTOR])).rows[0].n);
    return { counts };
  },
};
