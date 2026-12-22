// Signs a new ledger checkpoint after a failed one has been investigated (docs/RUNBOOK.md, incidents 1 and 4).
// The daily job never signs over a failed checkpoint, because that would hide a rewritten chain. This is the deliberate
// way past it: after LT_MASTER_KEY was rotated, or once an investigation is closed.
//   node scripts/ops-checkpoint.mjs <tenant> "<reason>"
// It refuses if the chain itself does not verify. The old checkpoint is kept, and the reason goes in the audit trail.
const [tenant, reason] = process.argv.slice(2);
if (!/^[a-z0-9_-]{2,40}$/.test(tenant ?? "") || (reason ?? "").trim().length < 5) { console.error('Usage: node scripts/ops-checkpoint.mjs <tenant> "<reason>"'); process.exit(2); }
const { withTenant } = await import("../server/db.js");
const { checkpointMac, CHECKPOINT_KEY_ID } = await import("../server/keys.js");
const { audit } = await import("../server/store.js");
const out = await withTenant("app", tenant, async (c) => {
  const v = (await c.query("SELECT * FROM lt.verify_chain()")).rows[0];
  if (!v.ok) throw new Error(`The chain does not verify (first break at sequence ${v.first_bad_seq}: ${v.reason}). Not signing it.`);
  if (Number(v.head_seq) === 0) throw new Error("The ledger is empty; there is nothing to sign.");
  await c.query("INSERT INTO lt.ledger_checkpoints (tenant_id, seq, hash, mac, key_id) VALUES ($1,$2,$3,$4,$5)", [tenant, v.head_seq, v.head_hash, checkpointMac(tenant, Number(v.head_seq), v.head_hash), CHECKPOINT_KEY_ID]);
  await audit(c, { tenant, channel: "admin", decision: "info", reason: `checkpoint re-signed at sequence ${v.head_seq}: ${reason.trim()}`, actor: "owner:script" });
  return v;
}).catch((e) => { console.error(e.message); process.exit(1); });
console.log(`Signed a checkpoint for ${tenant} at sequence ${out.head_seq} (${out.checked} events verified).`);
process.exit(0);
