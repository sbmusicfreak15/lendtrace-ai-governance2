// Empties the ledgers that a test damaged on purpose, so that later checks of the whole database (the restore drill, the
// daily job) do not report them. For throwaway tenants of a local test database only: it switches triggers off.
export async function discardLedgers(owner, tenants) {
  if (!tenants.every((t) => /^(st|pt|rv)_/.test(t))) throw new Error("only throwaway test tenants");
  const tables = ["event_origins", "ledger_sweeps", "ledger_checkpoint_reviews", "ledger_checkpoints", "ledger_events"];
  await owner.query("BEGIN");
  for (const t of tables) await owner.query(`ALTER TABLE lt.${t} DISABLE TRIGGER USER`);
  for (const tenant of tenants) {
    await owner.query("SELECT set_config('lt.tenant_id', $1, true)", [tenant]);
    for (const t of tables) await owner.query(`DELETE FROM lt.${t} WHERE tenant_id = $1`, [tenant]);
  }
  for (const t of tables) await owner.query(`ALTER TABLE lt.${t} ENABLE TRIGGER USER`);
  await owner.query("COMMIT");
}
