// Seeds the synthetic demo dataset into Postgres during the Vercel build, as the database owner.
//  - One transaction per tenant, with lt.tenant_id set, so every row is written for that tenant only.
//  - Skips a tenant whose stored generator version and content digest already match (idempotent, fast).
//  - Skips cleanly when no database is configured (local builds).
// The dataset is synthetic; reseeding replaces it and resets the workspace (recorded actions stay stored).
if (!process.env.DATABASE_URL) {
  console.log("[seed] No DATABASE_URL: skipping dataset seed (local build).");
  process.exit(0);
}
const domain = await import("../server/generated/domain.mjs");
const { ownerClient, setTenant } = await import("../server/db.js");
const { seedPlan, storedSeed } = await import("../server/seedPlan.js");

const client = await ownerClient();
try {
  await client.query("SELECT pg_advisory_lock(hashtextextended('lendtrace.seed', 0))");
  for (const tenant of domain.DEMO_TENANTS) {
    const t0 = Date.now();
    const plan = seedPlan(domain, tenant);
    const cur = await storedSeed(client, tenant).catch(() => null);
    if (cur && cur.generator_version === plan.generatorVersion && cur.content_sha256 === plan.digest) {
      console.log(`[seed] ${tenant}: up to date (${plan.digest.slice(0, 12)}).`);
      continue;
    }
    await client.query("BEGIN");
    try {
      await setTenant(client, tenant);
      for (const st of plan.statements) await client.query(st.sql, st.params ?? (st.json != null ? [st.json] : []));
      // Actions recorded over the previous dataset may not fit the new one: start a fresh workspace epoch.
      const epoch = (await client.query("SELECT lt.start_workspace_epoch('dataset reseeded', 'seed')")).rows[0].start_workspace_epoch;
      if (epoch) console.log(`[seed] ${tenant}: started workspace epoch ${epoch}.`);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw new Error(`seeding ${tenant} failed: ${e.message}`);
    }
    console.log(`[seed] ${tenant}: seeded ${JSON.stringify(plan.counts)} in ${Date.now() - t0} ms (${plan.digest.slice(0, 12)}).`);
  }
} catch (e) {
  console.error("[seed] FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await client.query("SELECT pg_advisory_unlock(hashtextextended('lendtrace.seed', 0))").catch(() => {});
  await client.end().catch(() => {});
}
