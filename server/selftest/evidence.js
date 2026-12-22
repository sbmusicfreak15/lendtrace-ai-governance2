// Preview self-test checks for outside evidence. See server/selftest/index.js for the contract.
// The last two call the real timestamp authority and bucket, but only where they are switched on; otherwise they say so.
import { createHash, randomUUID } from "node:crypto";
import { anchor } from "../evidence/anchor.js";
import { archiveConfig, list, put } from "../evidence/archive.js";
import { archivePrefix, checkpointFolder, statementOf } from "../evidence/names.js";
import { buildPackage } from "../evidence/package.js";
import { requestTimestamp, tsaConfig } from "../evidence/tsa.js";
import { ARCHIVE_CHECK, TSA_CHECK } from "./external.js";

const TABLES = ["evidence_timestamps", "evidence_objects", "evidence_checks", "evidence_exceptions"];
const H = "a".repeat(64);

export default async function checks({ check, c, as, attempt, inRollback }) {
  const sfx = randomUUID().slice(0, 8); const A = `st_a_${sfx}`, B = `st_b_${sfx}`;
  const tenants = async () => { await as(c, "owner", null); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'selftest A'),($2,'selftest B')", [A, B]); };

  await check("Evidence: records are per tenant and append-only; the app cannot explain away a difference", () => inRollback(c, async () => {
    const forced = (await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'lt'::regnamespace AND relname = ANY($1) AND relrowsecurity AND relforcerowsecurity", [TABLES])).rows[0].n;
    await tenants();
    for (const t of [A, B]) { await as(c, "lt_app", t); await c.query("INSERT INTO lt.evidence_checks (tenant_id, ok, compared, complete) VALUES ($1, true, 0, true)", [t]); }
    await as(c, "lt_app", A); const seen = (await c.query("SELECT DISTINCT tenant_id FROM lt.evidence_checks")).rows.map((r) => r.tenant_id); const tries = {};
    tries.cross = await attempt(c, "INSERT INTO lt.evidence_checks (tenant_id, ok, compared, complete) VALUES ($1, true, 0, true)", [B]);
    tries.update = await attempt(c, "UPDATE lt.evidence_checks SET ok = false"); tries.delete = await attempt(c, "DELETE FROM lt.evidence_checks");
    tries.explain = await attempt(c, "INSERT INTO lt.evidence_exceptions (tenant_id, seq, hash, reason) VALUES ($1, 1, $2, 'selftest')", [A, H]);
    await as(c, "lt_ingest", A); tries.ingest = await attempt(c, "SELECT 1 FROM lt.evidence_objects");
    await as(c, "owner", A); tries.owner = await attempt(c, "DELETE FROM lt.evidence_checks WHERE tenant_id = $1", [A]);
    const allowed = Object.entries(tries).filter(([, r]) => r.ok).map(([k]) => k);
    return { ok: forced === TABLES.length && seen.join() === A && !allowed.length, detail: `forced RLS on ${forced}/${TABLES.length}; ${allowed.length ? "allowed: " + allowed.join(", ") : `${Object.keys(tries).length} attempts refused`}` };
  }));
  await check("Evidence: verification from a checkpoint agrees with the full check and finds an edited later event", () => inRollback(c, async () => {
    await tenants(); await as(c, "lt_ingest", A);
    for (let i = 1; i <= 4; i++) await c.query("SELECT * FROM lt.append_event($1,'human_review',now(),'selftest',NULL,$2)", ["e" + i, JSON.stringify({ i, text: "Zażółć \"x\"\n" })]);
    await as(c, "lt_app", A); const two = (await c.query("SELECT hash FROM lt.ledger_events WHERE seq = 2")).rows[0].hash;
    const from = async (hash) => (await c.query("SELECT * FROM lt.verify_range(2, $1, 9223372036854775807, NULL)", [hash])).rows[0];
    const full = (await c.query("SELECT * FROM lt.verify_chain()")).rows[0]; const part = await from(two); const wrong = await from(H);
    const lines = (await c.query("SELECT hash, lt.event_hash_text(hash_version, prev_hash, tenant_id, seq, event_id, event_type, occurred_at, source, subject_ref, payload, recorded_at) AS line FROM lt.ledger_events")).rows;
    const same = lines.every((r) => createHash("sha256").update(r.line, "utf8").digest("hex") === r.hash && !r.line.includes("\n"));
    await as(c, "owner", A); await c.query("ALTER TABLE lt.ledger_events DISABLE TRIGGER ledger_no_mutation"); await c.query("UPDATE lt.ledger_events SET payload = '{}' WHERE tenant_id = $1 AND seq = 4", [A]); await c.query("ALTER TABLE lt.ledger_events ENABLE TRIGGER ledger_no_mutation");
    await as(c, "lt_app", A); const edited = await from(two);
    return { ok: full.ok && part.ok && Number(part.checked) === 2 && part.last_hash === full.head_hash && !wrong.ok && !edited.ok && Number(edited.first_bad_seq) === 4 && same, detail: `checked ${part.checked} of ${full.checked}; wrong start refused: ${!wrong.ok}; edit found at ${edited.first_bad_seq}; exported lines hash to the stored values: ${same}` };
  }));
  await check("Evidence: the demo ledger is signed up to its last event and exports as a consistent package", async () => {
    await anchor("crfcu"); let p;
    try { p = await buildPackage("crfcu"); }
    catch (e) { if (e.code === "no_checkpoint") return { ok: true, detail: "NOT TESTED: the demo ledger is empty. The end-to-end check below adds events; run the self-test again" }; throw e; }
    return { ok: p.manifest.firstSequence === 1 && p.manifest.events === p.manifest.lastSequence && p.bytes.length > 1000, detail: `events ${p.manifest.firstSequence} to ${p.manifest.lastSequence}, ${p.bytes.length} bytes, timestamp: ${p.manifest.timestamp ? p.manifest.timestamp.provider : "none"}` };
  });
  await check(TSA_CHECK, async () => {
    const { state } = tsaConfig();
    if (state !== "ready") return { ok: state === "not_configured", detail: state === "not_configured" ? "NOT TESTED: LT_TSA_URL is not set" : "LT_TSA_URL is set but not accepted" };
    try { const s = await requestTimestamp(Buffer.from(statementOf({ tenant: "selftest", seq: 1, hash: createHash("sha256").update(randomUUID()).digest("hex") }))); return { ok: true, detail: `${s.provider}, ${s.time.toISOString()}, ${s.response.length} bytes` }; }
    catch (e) { return { ok: false, detail: `refused: ${e.code ?? "error"}` }; }
  });
  await check(ARCHIVE_CHECK, async () => {
    const { state, mode } = archiveConfig();
    if (state !== "ready") return { ok: state === "not_configured", detail: state === "not_configured" ? "NOT TESTED: LT_EVIDENCE_BUCKET is not set" : "the bucket settings are not accepted" };
    try {
      const key = `${archivePrefix()}/selftest/${randomUUID()}.txt`; const first = await put(key, "selftest\n", "text/plain", { retentionDays: 1 }); const second = await put(key, "other\n", "text/plain", { retentionDays: 1 });
      const l = await list(checkpointFolder("crfcu"));
      return { ok: !first.existed && second.existed, detail: `lock ${mode}${first.retainUntil ? ` until ${first.retainUntil.toISOString()}` : ""}; second write refused: ${second.existed}; ${l.keys.length} checkpoint(s) listed` };
    } catch (e) { return { ok: false, detail: `failed: ${e.code ?? "error"}` }; }
  });
}
