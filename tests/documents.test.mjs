// Documents prepared in the background: request rules and file encryption without a database, then the whole path over
// HTTP and the queue's failure handling against Postgres (skipped without DATABASE_URL).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { Browser, startApp } from "./helpers/app.mjs";
process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789"; process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
const Q = await import("../server/documents/queue.js"); const K = await import("../server/keys.js"); const { setLogSink } = await import("../server/log.js"); const logs = []; setLogSink((l) => logs.push(l));
const results = []; async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.stack?.split("\n").slice(0, 3).join(" | ") ?? e.message]); } }

await t("Requests: known kinds, well-formed names, listed filters only", () => {
  assert.deepEqual(Q.parseRequest({ kind: "report", subject: "board", params: { product: "auto", evil: "x", from: 5 } }), { kind: "report", subject: "board", params: { from: "5", product: "auto" } });
  assert.deepEqual(Q.parseRequest({ kind: "evidence_package", subject: "CMP-2026-0001", params: { product: "auto" } }).params, {});
  for (const b of [{}, { kind: "x", subject: "board" }, { kind: "report", subject: "../x" }, { kind: "evidence_package", subject: "board" }, { kind: "report", subject: ["board"] }, { kind: "report", subject: "board", params: [] }, { kind: "report", subject: "board", params: { product: {} } }, { kind: "report", subject: "board", params: { product: "x".repeat(61) } }]) assert.throws(() => Q.parseRequest(b), (e) => e.status === 400, JSON.stringify(b));
});
await t("Files: AES-256-GCM round trip; another job, tenant or a changed byte is refused", () => {
  const f = Buffer.from("%PDF-1.7 synthetic"); const e = K.encryptBytes(f, "a|document|1"); assert.ok(!e.includes(f)); assert.deepEqual(K.decryptBytes(e, "a|document|1"), f);
  assert.throws(() => K.decryptBytes(e, "a|document|2")); const x = Buffer.from(e); x[x.length - 1] ^= 1; assert.throws(() => K.decryptBytes(x, "a|document|1")); assert.throws(() => K.decryptBytes(e.subarray(0, 20), "a|document|1"));
});

if (!process.env.DATABASE_URL) console.log("SKIP  document tests against Postgres (no DATABASE_URL)");
else {
  const { ownerClient } = await import("../server/db.js"); const owner = await ownerClient(); const clean = () => owner.query("DELETE FROM lt.rate_limits WHERE bucket ~ '^(auth-|data:|documents:)'"); await clean();
  await owner.query("SELECT set_config('lt.tenant_id', 'crfcu', false)");
  const app = await startApp({ LT_DEMO_MODE: "on", LT_ENCOMPASS_MODE: "mock" });
  const ask = (b, body, opts) => b.fetch("/api/data?op=document", { method: "POST", body, ...opts }); const status = (b, id) => b.fetch(`/api/data?op=document&id=${id}`); const file = (b, id, part = 0) => b.fetch(`/api/data?op=document-file&id=${id}&part=${part}`);
  const finish = async (b, id) => { for (let i = 0; i < 200; i++) { const d = (await status(b, id)).body.document; if (!["queued", "processing"].includes(d.status)) return d; await new Promise((r) => setTimeout(r, 150)); } throw new Error("never finished"); };
  const who = async (role, tenant) => { await clean(); const b = new Browser(app); await b.demo(role, tenant); return b; };
  // Jobs for the queue tests: made directly, for a person nobody signs in as.
  const add = async (over = {}) => { const j = { subject: "board", status: "queued", attempts: 0, locked: null, role: "risk_manager", age: "10 seconds", ...over };
    return (await owner.query(`INSERT INTO lt.document_jobs (tenant_id, requested_by, requested_name, requested_role, is_demo, kind, subject, fingerprint, status, attempts, locked_until, created_at, expires_at) VALUES ('crfcu','TEST-QUEUE','Test',$1,false,'report',$2,$3,$4,$5, now() + $6::interval, now() - $7::interval, now() + interval '1 hour') RETURNING id`, [j.role, j.subject, createHash("sha256").update(randomUUID()).digest("hex"), j.status, j.attempts, j.locked, j.age])).rows[0].id; };
  const row = async (id) => (await owner.query("SELECT * FROM lt.document_jobs WHERE id = $1", [id])).rows[0];
  try {
    await t("A report is requested, prepared, checked against its hash and downloaded; the file is stored encrypted", async () => {
      const b = await who("risk_manager"); const r = await ask(b, { kind: "report", subject: "board", params: { product: "auto" } }); assert.equal(r.status, 202, r.text); assert.ok(["queued", "processing"].includes(r.body.document.status));
      const d = await finish(b, r.body.document.id); assert.equal(d.status, "ready", d.error); const res = await fetch(app.origin + `/api/data?op=document-file&id=${d.id}`, { headers: { cookie: "lt_session_dev=" + b.token } }); const bytes = Buffer.from(await res.arrayBuffer());
      assert.equal(res.headers.get("content-type"), "application/pdf"); assert.match(res.headers.get("content-disposition"), /attachment; filename="LendTrace_report_board_/); assert.equal(res.headers.get("x-lt-sha256"), createHash("sha256").update(bytes).digest("hex")); assert.equal(bytes.length, d.bytes); assert.ok((await PDFDocument.load(bytes)).getPageCount() >= 2);
      const stored = (await owner.query("SELECT body_enc FROM lt.document_contents WHERE job_id = $1", [d.id])).rows[0].body_enc; assert.ok(!stored.includes(Buffer.from("%PDF"))); assert.equal((await owner.query("SELECT count(*)::int AS n FROM lt.document_downloads WHERE job_id = $1", [d.id])).rows[0].n, 1); assert.equal((await file(b, d.id, 1)).status, 404);
      const ttl = (Date.parse(d.expiresAt) - Date.parse(d.createdAt)) / 60000; assert.equal(Math.round(ttl), 60, "demo documents last an hour");
    });
    await t("An evidence package is built for its complaint; one that does not exist fails with a reason", async () => {
      const b = await who("compliance_officer"); const d = await finish(b, (await ask(b, { kind: "evidence_package", subject: "CMP-2026-0001" })).body.document.id); assert.equal(d.status, "ready", d.error);
      const no = await finish(b, (await ask(b, { kind: "evidence_package", subject: "CMP-1999-0001" })).body.document.id); assert.equal(no.status, "failed"); assert.equal(no.error, "not_found"); assert.equal((await file(b, no.id)).status, 409);
    });
    await t("Only the person who asked, in that role and visit, can see or fetch a document", async () => {
      const b = await who("compliance_officer"); const id = (await ask(b, { kind: "report", subject: "fair_lending" })).body.document.id; assert.equal((await finish(b, id)).status, "ready");
      for (const [role, tenant] of [["compliance_officer", "crfcu"], ["system_admin", "crfcu"], ["compliance_officer", "hcb"]]) { const o = await who(role, tenant); assert.equal((await status(o, id)).status, 404); assert.equal((await file(o, id)).status, 404); assert.ok(!(await o.fetch("/api/data?op=documents")).text.includes(id)); }
      await b.demo("internal_auditor"); assert.equal((await file(b, id)).status, 404, "same visitor, another role"); await b.demo("compliance_officer"); assert.equal((await file(b, id)).status, 200); await b.post("logout"); assert.equal((await file(b, id)).status, 401);
    });
    await t("Permission is checked again at download: a package withdrawn from the examiner can no longer be fetched", async () => {
      const b = await who("external_examiner"); assert.equal((await ask(b, { kind: "report", subject: "board" })).status, 403); const id = (await ask(b, { kind: "report", subject: "integrity" })).body.document.id; assert.equal((await finish(b, id)).status, "ready"); assert.equal((await file(b, id)).status, 200);
      const ds = (await import("../server/dataset.js")); const { withTenant } = await import("../server/db.js"); const domain = await import("../server/generated/domain.mjs"); const entry = await ds.makeDataset({ domain }).state("crfcu"); const keep = entry.state.examPackages; entry.state.examPackages = keep.map((p) => ({ ...p, sharedWithExaminer: false }));
      const s = await b.me(); const family = (await owner.query("SELECT family_id FROM lt.auth_sessions WHERE id = $1", [s.sessionId])).rows[0].family_id; void withTenant;
      try { await assert.rejects(Q.readDocument({ ...s, familyId: family }, id, 0), (e) => e.status === 403); } finally { entry.state.examPackages = keep; }
      assert.ok((await Q.readDocument({ ...s, familyId: family }, id, 0)).body.length > 1000);
    });
    await t("Asking twice while it is being prepared gives one job; cross-site and malformed requests are refused", async () => {
      const b = await who("system_admin"); const first = (await ask(b, { kind: "report", subject: "exam" })).body.document.id; await finish(b, first);
      // A copy of that request that somebody is still working on.
      const busy = (await owner.query(`INSERT INTO lt.document_jobs (tenant_id, requested_by, requested_name, requested_role, is_demo, family_id, kind, subject, fingerprint, status, attempts, locked_until, expires_at)
        SELECT tenant_id, requested_by, requested_name, requested_role, is_demo, family_id, kind, subject, fingerprint, 'processing', 1, now() + interval '1 minute', now() + interval '1 hour' FROM lt.document_jobs WHERE id = $1 RETURNING id`, [first])).rows[0].id;
      const again = await Promise.all([1, 2, 3].map(() => ask(b, { kind: "report", subject: "exam" }))); assert.deepEqual(again.map((r) => r.body.document.id), [busy, busy, busy]);
      await owner.query("UPDATE lt.document_jobs SET status = 'failed', error_code = 'error' WHERE id = $1", [busy]); assert.notEqual((await ask(b, { kind: "report", subject: "exam" })).body.document.id, busy, "a finished job is not reused");
      assert.equal((await ask(b, { kind: "report", subject: "exam" }, { headers: { origin: "https://evil.example" } })).status, 403); assert.equal((await ask(b, { kind: "report", subject: "no_such" })).status, 403); assert.equal((await ask(b, { kind: "zip" })).status, 400); assert.equal((await b.fetch("/api/data?op=view&name=overview", { method: "POST", body: {} })).status, 405); assert.equal((await status(b, "x")).status, 400);
    });
    await t("Queue: a failure is retried, the third is final, and the error text is not stored", async () => {
      const id = await add(); const make = async () => { throw new Error("secret detail"); }; assert.equal(await Q.processDocument("crfcu", id, { make }), "retry"); assert.equal((await row(id)).status, "queued"); assert.equal(await Q.processDocument("crfcu", id, { make }), "retry"); assert.equal(await Q.processDocument("crfcu", id, { make }), "failed");
      const r = await row(id); assert.equal(r.status, "failed"); assert.equal(r.error_code, "error"); assert.ok(!JSON.stringify(r).includes("secret")); assert.equal(await Q.processDocument("crfcu", id, { make }), null);
    });
    await t("Queue: one worker at a time; an abandoned job is taken over and the late first worker cannot overwrite it", async () => {
      const id = await add(); let release; const slow = Q.processDocument("crfcu", id, { make: () => new Promise((r) => { release = () => r(Buffer.from("first worker, too late")); }) }); while (!release) await new Promise((r) => setTimeout(r, 20));
      assert.equal(await Q.processDocument("crfcu", id), null, "locked"); await owner.query("UPDATE lt.document_jobs SET locked_until = now() - interval '1 second' WHERE id = $1", [id]);
      assert.equal(await Q.processDocument("crfcu", id, { make: async () => Buffer.from("second worker") }), "ready"); release(); assert.equal(await slow, null); const r = await row(id); assert.equal(r.bytes, "second worker".length); assert.equal(r.attempts, 2);
      const lost = await add({ status: "processing", attempts: 3, locked: "-1 second" }); assert.equal(await Q.processDocument("crfcu", lost), null); assert.equal((await row(lost)).error_code, "interrupted");
    });
    await t("Queue: permission is checked when the document is built", async () => { const id = await add({ role: "underwriter" }); assert.equal(await Q.processDocument("crfcu", id), "failed"); assert.equal((await row(id)).error_code, "no_longer_permitted"); });
    await t("Safety net: the daily duty prepares what was left behind and deletes expired files", async () => {
      const { documentQueue } = await import("../server/jobs/duties/documents.js"); const id = await add(); const run = (ms = 40_000) => documentQueue.run({ tenants: async () => ["crfcu", "hcb"], remainingMs: () => ms }); await run(5000); assert.equal((await row(id)).status, "queued", "no time left: nothing started");
      assert.ok((await run()).counts.ready >= 1); assert.equal((await row(id)).status, "ready");
      await owner.query("ALTER TABLE lt.document_jobs DISABLE TRIGGER document_job_guard"); try { await owner.query("UPDATE lt.document_jobs SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE id = $1", [id]); } finally { await owner.query("ALTER TABLE lt.document_jobs ENABLE TRIGGER document_job_guard"); }
      await assert.rejects(Q.readDocument({ tenant: "crfcu", user: "TEST-QUEUE", role: "risk_manager", isDemo: false }, id, 0), (e) => e.status === 410, "refused at once, before the daily job"); assert.ok((await run()).counts.expired >= 1); assert.equal((await owner.query("SELECT count(*)::int AS n FROM lt.document_contents WHERE job_id = $1", [id])).rows[0].n, 0); assert.equal((await row(id)).status, "expired");
    });
  } finally { await owner.query("DELETE FROM lt.document_jobs WHERE requested_by = 'TEST-QUEUE'").catch(() => {}); await clean().catch(() => {}); await owner.end(); await app.stop(); }
}
let fail = 0; for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} document tests passed`); process.exit(fail ? 1 : 0);
