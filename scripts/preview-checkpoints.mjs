// Build step for preview deployments only: records checkpoints copied from production as reviewed (see
// server/checkpointReviews.js for the conditions). On production, in CI and locally it does nothing.
if (process.env.VERCEL_ENV !== "preview" || !process.env.DATABASE_URL) {
  console.log("[preview-checkpoints] Not a preview deployment with a database: nothing to do.");
  process.exit(0);
}
const { ownerClient } = await import("../server/db.js");
const { reviewCopiedCheckpoints } = await import("../server/checkpointReviews.js");
const client = await ownerClient();
try {
  const done = await reviewCopiedCheckpoints(client);
  if (!done.length) console.log("[preview-checkpoints] No copied checkpoints to review.");
  for (const r of done) console.log(r.left ? `[preview-checkpoints] ${r.tenant}: ${r.left} failed checkpoint(s) left failing; they do not qualify as copies.` : `[preview-checkpoints] ${r.tenant}: ${r.closed} checkpoint(s) copied from production recorded as reviewed.`);
} catch (e) { console.error("[preview-checkpoints] FAILED:", e.message); process.exitCode = 1; }
finally { await client.end().catch(() => {}); }
