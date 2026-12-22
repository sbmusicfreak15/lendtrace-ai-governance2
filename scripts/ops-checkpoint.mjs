// Closes failed ledger checkpoints after an investigation (docs/RUNBOOK.md, incidents 1 and 4), or after LT_MASTER_KEY was
// rotated. A checkpoint that no longer matches keeps verification failing for good, and the daily job never signs over it,
// because that would hide a rewritten chain. This is the deliberate way past it. As the database owner, it signs the
// current head and records a signed review of each failed checkpoint (migration 012).
//   node scripts/ops-checkpoint.mjs <tenant> "<reason>"
// It refuses if the chain itself does not verify. Nothing is deleted, and the reason goes in the audit trail.
const [tenant, given] = process.argv.slice(2);
const reason = (given ?? "").trim();
if (!/^[a-z0-9_-]{2,40}$/.test(tenant ?? "") || reason.length < 5 || reason.length > 300) { console.error('Usage: node scripts/ops-checkpoint.mjs <tenant> "<reason, 5 to 300 characters>"'); process.exit(2); }
const { ownerClient, setTenant } = await import("../server/db.js");
const { readCheckpoints, verifyLedger } = await import("../server/store.js");
const { closeCheckpoints, lockReviews, WHOLE } = await import("../server/checkpointReviews.js");
const c = await ownerClient();
try {
  await c.query("BEGIN");
  await setTenant(c, tenant);
  await lockReviews(c, tenant);
  const { bad } = await readCheckpoints(c, tenant);
  const r = await closeCheckpoints(c, tenant, bad, { reason, actor: "owner:script" });
  if (!(await verifyLedger(c, tenant, WHOLE)).verification.ok) throw new Error("Verification still fails after signing; nothing was changed.");
  await c.query("COMMIT");
  console.log(`Signed a checkpoint for ${tenant} at sequence ${r.seq} (${r.checked} events verified) and closed ${r.closed} failed checkpoint(s).`);
} catch (e) { await c.query("ROLLBACK").catch(() => {}); console.error(e.message); process.exitCode = 1; }
finally { await c.end(); }
