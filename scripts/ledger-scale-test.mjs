// How the daily check copes with a large ledger. Local databases only: it fills a throwaway tenant and empties it again.
//   DATABASE_URL=... node scripts/ledger-scale-test.mjs 100000 400000
// Uses the real duty with the real time budget. The first run has no checkpoint, which is the worst case. After it the
// ledger gets a checkpoint for every fourth event, because one is signed after every write.
import { readFileSync } from "node:fs";
import { discardLedgers } from "../tests/helpers/ledger.mjs";
const { hostname } = new URL(process.env.DATABASE_URL ?? "postgres://none");
if (!["localhost", "127.0.0.1", "::1"].includes(hostname)) { console.error("Refusing: DATABASE_URL is not a local database."); process.exit(2); }
const { ownerClient, setTenant, withTenant } = await import("../server/db.js");
const { verifyAndCheckpoint } = await import("../server/ledger.js"); const { appendEvents } = await import("../server/store.js");
const { checkpointOnWrite, pendingWork } = await import("../server/evidence/anchor.js"); const { evidenceStatus } = await import("../server/evidence/status.js"); const { checkpointSigner, CHECKPOINT_KEY_ID } = await import("../server/keys.js");
const { buildPackage } = await import("../server/evidence/package.js");
const { runJob } = await import("../server/jobs/run.js"); const { ledgerVerification } = await import("../server/jobs/duties/ledger.js");
(await import("../server/log.js")).setLogSink(() => {});
const owner = await ownerClient(); await owner.query("SET statement_timeout = 0");
const secs = (t) => ((Date.now() - t) / 1000).toFixed(1).padStart(5) + " s"; let failed = false;
const expect = (ok, what) => { if (!ok) { failed = true; console.log("  FAILED: " + what); } };
const loadAvg = () => readFileSync("/proc/loadavg", "utf8").split(" ")[0];

for (const size of process.argv.slice(2).map(Number)) {
  const T = `rv_scale_${size}_${Date.now().toString(36)}`; await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'scale test')", [T]);
  try {
    let t0 = Date.now();
    for (let done = 0; done < size; done += 20_000) { // the older half as version 1, as an upgraded ledger would be
      await owner.query("BEGIN"); await setTenant(owner, T);
      await owner.query(`DO $$ DECLARE t text := lt.current_tenant(); p text; h text; v int; j jsonb; a timestamptz := '2026-01-01Z'; r timestamptz := now(); BEGIN
        p := coalesce((SELECT hash FROM lt.ledger_events WHERE tenant_id = t AND seq = ${done}), repeat('0', 64));
        FOR i IN ${done + 1}..${Math.min(done + 20_000, size)} LOOP v := CASE WHEN i <= ${size / 2} THEN 1 ELSE 2 END;
          j := jsonb_build_object('type','final_decision','actor','EMP-1','loanId','LN-'||(i/6),'sourceSystem','LOS','sourceRecordId','FD-'||i,'department','Consumer Lending','actorRole','underwriter','finalDecision','declined','reasonCodes','["R01"]'::jsonb,'schema','lendtrace.event.v1','summaryEnc',repeat('x',120));
          h := encode(sha256(convert_to(lt.event_hash_text(v, p, t, i, 'e'||i, 'final_decision', a, 'api', 'LN-'||(i/6), j, r), 'UTF8')), 'hex');
          INSERT INTO lt.ledger_events (tenant_id, seq, event_id, event_type, occurred_at, source, subject_ref, payload, prev_hash, hash, hash_version, recorded_at) VALUES (t, i, 'e'||i, 'final_decision', a, 'api', 'LN-'||(i/6), j, p, h, v, r); p := h;
        END LOOP; END $$`);
      await owner.query("COMMIT");
    }
    console.log(`\n${size.toLocaleString("en-US")} events (loaded in ${secs(t0)}; machine load ${loadAvg()})`);
    const day = async (label) => {
      t0 = Date.now(); const r = await runJob("worker", [ledgerVerification], { tenant: T, actor: "scale-test", requestId: "scale" }); const c = r.response.checkpoints?.[0];
      console.log(`  ${label.padEnd(46)}${secs(t0)}  duty ${r.outcome}, chain ${c?.chainOk ? "ok" : "BROKEN at " + c?.firstBadSeq}, new events finished: ${c?.complete}, full pass: ${c?.sweep ? (c.sweep.passComplete ? "finished" : "at " + c.sweep.position) : "-"}`);
      expect(Date.now() - t0 < 52_000, "the duty took longer than a job may"); expect(r.outcome === "ok", "duty " + r.outcome); return c;
    };
    let c = await day("daily job, first run, no checkpoint"); let runs = 1;
    while (!c.complete && runs < 20) { c = await day(`daily job, run ${++runs}`); }
    const sign = checkpointSigner(); const every = await withTenant("app", T, async (x) => (await x.query("SELECT array_agg(seq::text ORDER BY seq) AS s, array_agg(hash ORDER BY seq) AS h FROM lt.ledger_events WHERE seq % 4 = 0")).rows[0]);
    await withTenant("app", T, (x) => x.query(`INSERT INTO lt.ledger_checkpoints (tenant_id, seq, hash, mac, key_id) SELECT $1, u.s, u.h, u.m, $5 FROM unnest($2::bigint[], $3::text[], $4::text[]) AS u(s, h, m)`, [T, every.s, every.h, every.s.map((s, i) => sign(T, s, every.h[i])), CHECKPOINT_KEY_ID]));
    console.log(`  ${every.s.length.toLocaleString("en-US")} checkpoints added`);
    const timed = async (label, fn) => { t0 = Date.now(); const r = await fn(); console.log(`  ${label.padEnd(46)}${String(Date.now() - t0).padStart(5)} ms`); return r; };
    await withTenant("ingest", T, (x) => appendEvents(x, [{ eventId: "w1", eventType: "human_review", occurredAt: "2026-11-30T00:00:00Z", source: "api", payload: {} }]));
    expect((await timed("check and sign after one write", () => checkpointOnWrite(T))).wrote, "not signed"); await timed("connector page: evidence panel", () => evidenceStatus(T)); await timed("five-minute check: is anything waiting?", () => pendingWork(T)); await timed("evidence package", () => buildPackage(T));
    await withTenant("ingest", T, (x) => appendEvents(x, Array.from({ length: 500 }, (_, i) => ({ eventId: "n" + i, eventType: "human_review", occurredAt: "2026-11-30T00:00:00Z", source: "api", payload: { i } }))));
    c = await day("daily job after 500 new events"); expect(c.wrote, "no checkpoint written");
    for (const mode of ["incremental", "full"]) { t0 = Date.now(); const { verification: v } = await verifyAndCheckpoint(T, { mode }); console.log(`  ${(mode + " check on request").padEnd(46)}${secs(t0)}  ${v.checked.toLocaleString("en-US")} events, ${v.ok ? "ok" : "FAILED"}, complete: ${v.complete}`); expect(v.ok, mode); }
    // A changed LT_MASTER_KEY, or a preview copy: every checkpoint fails and is closed at once. Rolled back afterwards.
    const { closeCheckpoints } = await import("../server/checkpointReviews.js"); const { readCheckpoints } = await import("../server/checkpoints.js"); const key = process.env.LT_MASTER_KEY; await owner.query("BEGIN"); await setTenant(owner, T);
    try { process.env.LT_MASTER_KEY = "scale-test-" + "k".repeat(32); const { bad } = await readCheckpoints(owner, T); const r = await timed(`closing ${bad.length.toLocaleString("en-US")} checkpoints after a key change`, () => closeCheckpoints(owner, T, bad, { reason: "scale test", actor: "scale-test" })); expect(r.closed === bad.length, "not all closed"); }
    finally { process.env.LT_MASTER_KEY = key; await owner.query("ROLLBACK"); await owner.query("VACUUM lt.ledger_checkpoint_reviews"); } // or emptying the tenant below takes minutes
    // An edit in the oldest part, which the incremental check does not see, is found within one pass.
    await owner.query("BEGIN"); await setTenant(owner, T); await owner.query("ALTER TABLE lt.ledger_events DISABLE TRIGGER ledger_no_mutation"); await owner.query("UPDATE lt.ledger_events SET payload = payload || '{\"finalDecision\":\"approved\"}' WHERE tenant_id = $1 AND seq = 5", [T]); await owner.query("ALTER TABLE lt.ledger_events ENABLE TRIGGER ledger_no_mutation"); await owner.query("COMMIT");
    runs = 0; do { c = await day("daily job after an old event was altered"); } while (c.chainOk && ++runs < 20); expect(c.firstBadSeq === 5, "the altered event was not found");
  } finally { await discardLedgers(owner, [T]); }
}
await owner.end(); console.log(failed ? "\nFAILED" : "\nAll expectations met"); process.exit(failed ? 1 : 0);
