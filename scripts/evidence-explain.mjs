// Records why the ledger differs from archived checkpoints, so that the alert "Ledger differs from the archived copy"
// can close (docs/RUNBOOK.md, incident 1). Archived checkpoints are locked and never go away, so after a database
// restore the difference would otherwise be reported forever. Use it only after an investigation.
//   node scripts/evidence-explain.mjs <tenant> "<reason>"           lists the differences, changes nothing
//   node scripts/evidence-explain.mjs <tenant> "<reason>" --record  records them
// Needs the database owner's connection and the archive settings. The record is permanent and shown on the connector page.
const [tenant, reason, flag] = process.argv.slice(2);
if (!/^[a-z0-9_-]{2,40}$/.test(tenant ?? "") || (reason ?? "").trim().length < 5 || (flag && flag !== "--record")) { console.error('Usage: node scripts/evidence-explain.mjs <tenant> "<reason>" [--record]'); process.exit(2); }
const { ownerClient, setTenant } = await import("../server/db.js");
const { list } = await import("../server/evidence/archive.js");
const { checkpointFolder, parseCheckpointKey } = await import("../server/evidence/names.js");
const { audit } = await import("../server/store.js");
let client;
try {
  const { keys, hidden, complete } = await list(checkpointFolder(tenant), { maxPages: 100 });
  if (!complete) throw new Error("the archive lists more checkpoints than this script reads");
  const points = [...new Set([...keys, ...hidden])].map((k) => parseCheckpointKey(k, tenant)).filter(Boolean);
  client = await ownerClient();
  await client.query("BEGIN"); await setTenant(client, tenant);
  const { rows } = await client.query(
    `SELECT a.seq, a.hash FROM unnest($1::bigint[], $2::text[]) AS a(seq, hash)
     WHERE NOT EXISTS (SELECT 1 FROM lt.ledger_events e WHERE e.tenant_id = $3 AND e.seq = a.seq AND e.hash = a.hash)
       AND NOT EXISTS (SELECT 1 FROM lt.evidence_exceptions x WHERE x.tenant_id = $3 AND x.seq = a.seq AND x.hash = a.hash) ORDER BY a.seq`, [points.map((p) => p.seq), points.map((p) => p.hash), tenant]);
  for (const r of rows) console.log(`sequence ${Number(r.seq)}  ${r.hash.slice(0, 16)}`);
  console.log(`${rows.length} archived checkpoint(s) are not in the ledger and not yet explained.`);
  if (rows.length && flag) {
    for (const r of rows) await client.query("INSERT INTO lt.evidence_exceptions (tenant_id, seq, hash, reason) VALUES ($1,$2,$3,$4)", [tenant, r.seq, r.hash, reason.trim().slice(0, 300)]);
    await audit(client, { tenant, channel: "admin", decision: "info", reason: `${rows.length} archive difference(s) explained: ${reason.trim()}`, actor: "owner:script" });
    await client.query("COMMIT"); console.log("Recorded. The alert closes at the next full comparison: the next one if the bucket lists under 1,000 checkpoints, otherwise the daily one.");
  } else await client.query("ROLLBACK");
} catch (e) { console.error(`Failed: ${e.code ?? "error"} ${JSON.stringify(String(e.message).slice(0, 200))}`); process.exitCode = 1; }
finally { await client?.end().catch(() => {}); }
