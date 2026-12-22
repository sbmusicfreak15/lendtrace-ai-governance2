// Follow-ups from the reviews (migration 016): ledger verification modes, versioned hashes, opaque export ids, conflicts,
// retention, limits and status. The database part needs a local DATABASE_URL. Large ledgers: scripts/ledger-scale-test.mjs.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { discardLedgers } from "./helpers/ledger.mjs";

process.env.LT_MASTER_KEY ??= "test-master-key-test-master-key-0123456789";
let host = ""; try { host = new URL(process.env.DATABASE_URL).hostname; } catch { /* not configured */ }
const local = ["localhost", "127.0.0.1", "::1"].includes(host);
if (!local) for (const k of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"]) delete process.env[k];

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); } }
const { setLogSink } = await import("../server/log.js"); setLogSink(() => {});
const { memoryLimit } = await import("../server/limits.js");
const { statusFrom } = await import("../server/ops/status.js");
const { parseExport, encodeCursor } = await import("../server/ops/export.js");
const db = await import("../server/db.js");
async function http(handler, method, url, { headers = {}, body, ip = "203.0.113.1" } = {}) {
  return new Promise((ok, no) => {
    const h = {}; const res = { statusCode: 200, setHeader: (k, v) => { h[k.toLowerCase()] = v; }, end: (b) => ok({ status: res.statusCode, headers: h, text: String(b ?? ""), get body() { return JSON.parse(b); } }) };
    const raw = Buffer.from(body === undefined ? "" : JSON.stringify(body));
    const req = { method, url, headers: { "x-real-ip": ip, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, rawBody: raw, query: Object.fromEntries(new URL(url, "http://x").searchParams) };
    Promise.resolve(handler(req, res)).catch(no);
  });
}

await t("In-memory limit: counts per key, opens again after the window, and cannot grow without bound", () => {
  const l = memoryLimit({ limit: 2, windowMs: 1000 });
  assert.deepEqual([l.hit("a", 0), l.hit("a", 1), l.hit("a", 2), l.hit("b", 2)], [0, 0, 1, 0]); assert.equal(l.waiting("a", 500), 1); assert.equal(l.hit("a", 1001), 0);
  for (let i = 0; i < 20_000; i++) l.hit("k" + i, 2000); assert.equal(l.hit("k19999", 2001), 0);
});
await t("Jobs: a flood of wrong keys is cut off before the database, and Vercel Cron still gets in", async () => {
  const { authorizeOperatorLimited, REFUSED_PER_MINUTE } = await import("../server/operator.js");
  const req = (token) => ({ headers: { "x-real-ip": "198.18.7.7", authorization: "Bearer " + token } });
  process.env.CRON_SECRET = "c".repeat(24); const codes = [];
  try {
    for (let i = 0; i < REFUSED_PER_MINUTE + 5; i++) codes.push((await authorizeOperatorLimited(req("not-a-key-" + i))).status);
    assert.deepEqual([...new Set(codes.slice(0, REFUSED_PER_MINUTE))], [401]); assert.deepEqual([...new Set(codes.slice(REFUSED_PER_MINUTE))], [429]);
    assert.equal((await authorizeOperatorLimited(req("c".repeat(24)))).actor, "cron");
  } finally { delete process.env.CRON_SECRET; }
});
await t("Health: one address is limited, and many callers cause one database read", async () => {
  const health = await import("../api/health.js"); let reads = 0;
  const read = async () => { reads++; return { role: "lt_app", head: "x" }; };
  await Promise.all(Array.from({ length: 50 }, () => health.databaseState({ hasDatabase: true, hasMasterKey: true }, 1e12, read))); assert.equal(reads, 1);
  await health.databaseState({ hasDatabase: true, hasMasterKey: true }, 1e12 + 10_001, read); assert.equal(reads, 2);
  const st = []; for (let i = 0; i < 65; i++) st.push((await http(health.default, "GET", "/api/health", { ip: "198.18.7.8" })).status);
  assert.equal(st.filter((s) => s === 200).length, 60); assert.equal(st.at(-1), 429); assert.equal((await http(health.default, "GET", "/api/health", { ip: "198.18.7.9" })).status, 200);
});
await t("Status: an outage is reported only when the database does not answer", () => {
  const by = (s) => Object.fromEntries(s.components.map((c) => [c.id, c.status]));
  const busy = statusFrom({ databaseOk: true, monitoringOk: false }); assert.equal(busy.status, "degraded"); assert.equal(by(busy).database, "operational"); assert.equal(by(busy).jobs, "unknown");
  assert.equal(by(statusFrom({ databaseOk: false, databaseAnswers: true })).database, "degraded"); assert.equal(statusFrom({ databaseOk: false, databaseAnswers: true }).status, "degraded");
  assert.equal(by(statusFrom({ databaseOk: false })).database, "outage");
});
await t("Export cursor: works only for its own institution and stream, and its length says nothing", () => {
  const c = encodeCursor("t_a", "audit", "42"); assert.equal(parseExport({ stream: "audit", cursor: c }, "t_a").after, "42");
  assert.equal(c.length, encodeCursor("t_a", "audit", "9000000000000").length); assert.ok(c.length <= 120, "fits the query limit of /api/ops");
  for (const [q, x] of [[{ stream: "audit", cursor: c }, "t_b"], [{ stream: "alerts", cursor: c }, "t_a"], [{ stream: "audit", cursor: c.slice(0, -2) + "AA" }, "t_a"], [{ stream: "audit", cursor: Buffer.from("1:audit:42").toString("base64url") }, "t_a"]]) assert.throws(() => parseExport(q, x), (e) => e.code === "invalid_cursor");
});
await t("Kill switch: no code uses it as lt_app", () => {
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "generated" ? [] : walk(d + "/" + e.name)) : [d + "/" + e.name]));
  // Everything goes through setConnectorEnabled() in server/store.js, which runs as lt_ops. lt_app is refused by the database.
  const users = [...walk("server"), ...walk("api")].filter((f) => f.endsWith(".js") && readFileSync(f, "utf8").includes("lt.set_connector_enabled"));
  assert.deepEqual(users.sort(), ["server/selftest.js", "server/store.js"], "use setConnectorEnabled(tenant, enabled, actor, also)");
});

if (local) {
  const { ownerClient, setTenant, withTenant, withRole, probeDatabase } = db;
  const ledger = await import("../server/ledger.js"); const { appendEvents } = await import("../server/store.js");
  const { exportPage } = await import("../server/ops/export.js"); const { noteVerification } = await import("../server/ops/conditions.js");
  const owner = await ownerClient(); const sfx = Date.now().toString(36); const made = [];
  const tenant = async (n) => { const id = `rv_${n}_${sfx}`; await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'follow-up test')", [id]); made.push(id); return id; };
  const as = async (T, fn) => { await owner.query("BEGIN"); try { await setTenant(owner, T); const r = await fn(owner); await owner.query("COMMIT"); return r; } catch (e) { await owner.query("ROLLBACK"); throw e; } };
  const add = (T, from, n) => withTenant("ingest", T, (c) => appendEvents(c, Array.from({ length: n }, (_, i) => ({ eventId: `E${from + i}`, eventType: "human_review", occurredAt: "2026-11-30T18:00:00Z", source: "api", subjectRef: "S", payload: { n: from + i } }))));
  const tamper = (T, sql, params = []) => as(T, async (c) => { await c.query("ALTER TABLE lt.ledger_events DISABLE TRIGGER ledger_no_mutation"); await c.query(sql, [T, ...params]); await c.query("ALTER TABLE lt.ledger_events ENABLE TRIGGER ledger_no_mutation"); });
  const daily = async (T) => (await ledger.verifyDaily([T], { deadline: Date.now() + 10_000 })).get(T);
  const openAlerts = (T) => as(T, async (c) => (await c.query("SELECT kind FROM lt.ops_alerts WHERE tenant_id = $1 AND status = 'open'", [T])).rows.map((r) => r.kind));
  const create = async (T, role) => (await owner.query("SELECT lt.create_api_key($1, $2, 'follow-up test') AS k", [T, role])).rows[0].k;
  try {
    await t("Verification: each mode covers what it says, and an old altered event keeps the alert open until it is repaired", async () => {
      const T = await tenant("modes"); await add(T, 1, 6);
      assert.equal((await ledger.verifyAndCheckpoint(T, { write: true })).wroteCheckpoint.seq, 6); await add(T, 7, 3);
      const inc = await ledger.verifyAndCheckpoint(T, { mode: "incremental" }); assert.deepEqual([inc.verification.ok, inc.verification.fromSeq, inc.verification.checked, inc.verification.headSeq], [true, 7, 3, 9]);
      const d = await daily(T); assert.equal(d.verification.ok, true); assert.equal(d.wroteCheckpoint.seq, 9); assert.equal(d.fullPass.throughSeq, 9);
      await tamper(T, "UPDATE lt.ledger_events SET payload = '{\"n\": 99}' WHERE tenant_id = $1 AND seq = 2");
      assert.equal((await ledger.verifyAndCheckpoint(T, { mode: "incremental" })).verification.ok, true, "documented limit of the incremental mode");
      const full = await ledger.verifyAndCheckpoint(T); assert.deepEqual([full.verification.ok, full.verification.firstBadSeq, full.verification.headSeq], [false, 2, 1]);
      await noteVerification(T, full, { force: true }); assert.deepEqual(await openAlerts(T), ["ledger_verification"]);
      await noteVerification(T, await ledger.verifyAndCheckpoint(T, { mode: "incremental" }), { force: true }); assert.deepEqual(await openAlerts(T), ["ledger_verification"], "an incremental pass closed the alert");
      for (let i = 0; i < 2; i++) { const again = await daily(T); assert.deepEqual([again.verification.ok, again.verification.firstBadSeq], [false, 2]); await noteVerification(T, again, { force: true }); }
      assert.deepEqual(await openAlerts(T), ["ledger_verification"]);
      await tamper(T, "UPDATE lt.ledger_events SET payload = '{\"n\": 2}' WHERE tenant_id = $1 AND seq = 2");
      const fixed = await daily(T); assert.equal(fixed.verification.ok, true); await noteVerification(T, fixed, { force: true }); assert.deepEqual(await openAlerts(T), []);
    });
    await t("Verification: a gap, a broken link and removed newest events are found in every mode", async () => {
      const cases = [["DELETE FROM lt.ledger_events WHERE tenant_id = $1 AND seq = 8", 9, "sequence gap"], ["UPDATE lt.ledger_events SET prev_hash = repeat('a', 64) WHERE tenant_id = $1 AND seq = 8", 8, "previous-hash link broken"], ["DELETE FROM lt.ledger_events WHERE tenant_id = $1 AND seq >= 6", 6, null]];
      for (const [i, [sql, bad, reason]] of cases.entries()) {
        const T = await tenant("bad" + i); await add(T, 1, 6); await ledger.verifyAndCheckpoint(T, { write: true }); await add(T, 7, 4); await tamper(T, sql);
        for (const mode of ["full", "incremental"]) { const { verification: v } = await ledger.verifyAndCheckpoint(T, { mode }); assert.equal(v.ok, false, `${mode} ${i}`); assert.equal(v.firstBadSeq, bad); if (reason) assert.equal(v.reason, reason); }
        assert.equal((await daily(T)).wroteCheckpoint, null, "a checkpoint covered up the failure");
      }
    });
    await t("Verification: a check that runs out of time says so, signs what it did verify, and the next one continues there", async () => {
      const T = await tenant("slow"); await add(T, 1, 25); const step = { write: true, mode: "incremental", maxMs: -1, batchSize: 10 }; const seen = [];
      for (let i = 0; i < 3; i++) { const r = await ledger.verifyAndCheckpoint(T, step); seen.push([r.verification.fromSeq, r.verification.complete, r.wroteCheckpoint?.seq]); }
      assert.deepEqual(seen, [[1, false, 10], [11, false, 20], [21, true, 25]]);
      const partial = await ledger.verifyAndCheckpoint(T, { maxMs: -1, batchSize: 10 }); assert.equal(partial.verification.complete, false);
      await tamper(T, "UPDATE lt.ledger_events SET payload = '{}' WHERE tenant_id = $1 AND seq = 24"); await noteVerification(T, await ledger.verifyAndCheckpoint(T), { force: true });
      await noteVerification(T, partial, { force: true }); assert.deepEqual(await openAlerts(T), ["ledger_verification"], "an unfinished check closed the alert");
    });
    await t("Verification: progress of the full pass that was not signed by the application is not believed", async () => {
      const T = await tenant("sweep"); await add(T, 1, 3); await daily(T);
      await as(T, (c) => c.query("UPDATE lt.ledger_sweeps SET completed_at = now() + interval '1 year' WHERE tenant_id = $1", [T]));
      assert.equal((await ledger.verifyAndCheckpoint(T, { mode: "incremental" })).fullPass, null); assert.ok((await daily(T)).fullPass, "the next run starts over");
    });
    await t("Event hash: new events cover recorded_at, version 1 events still verify, and the version cannot be lowered", async () => {
      const T = await tenant("hash");
      // An event as migration 001 stored it.
      await as(T, (c) => c.query(`INSERT INTO lt.ledger_events (tenant_id, seq, event_id, event_type, occurred_at, source, subject_ref, payload, prev_hash, hash, hash_version)
        VALUES ($1, 1, 'OLD', 'human_review', '2026-01-01Z', 'api', NULL, '{"a": 1}', repeat('0', 64),
          encode(sha256(convert_to(jsonb_build_array(repeat('0', 64), $1::text, 1, 'OLD', 'human_review', '2026-01-01T00:00:00.000000Z', 'api', NULL::text, '{"a": 1}'::jsonb)::text, 'UTF8')), 'hex'), 1)`, [T]));
      await add(T, 2, 3); const ok = async () => (await ledger.verifyAndCheckpoint(T)).verification; assert.equal((await ok()).ok, true);
      const rows = await withTenant("app", T, async (c) => (await c.query("SELECT seq, hash_version, lt.event_hash(prev_hash, tenant_id, seq, event_id, event_type, occurred_at, source, subject_ref, payload) = hash AS same FROM lt.ledger_events ORDER BY seq")).rows);
      assert.deepEqual(rows.map((r) => [r.hash_version, r.same]), [[1, true], [2, true], [2, true], [2, true]]);
      await tamper(T, "UPDATE lt.ledger_events SET recorded_at = recorded_at - interval '1 day' WHERE tenant_id = $1 AND seq = 3"); assert.deepEqual([(await ok()).ok, (await ok()).firstBadSeq], [false, 3]);
      await tamper(T, "UPDATE lt.ledger_events SET recorded_at = recorded_at + interval '1 day' WHERE tenant_id = $1 AND seq = 3"); assert.equal((await ok()).ok, true);
      await tamper(T, `UPDATE lt.ledger_events e SET hash_version = 1, hash = encode(sha256(convert_to(lt.event_hash_text(1, prev_hash, tenant_id, seq, event_id, event_type, occurred_at, source, subject_ref, payload, recorded_at), 'UTF8')), 'hex') WHERE tenant_id = $1 AND seq = 4`);
      assert.equal((await ok()).reason, "older hash version after a newer one");
    });
    await t("Export: ids and cursors do not show how busy other institutions are; nothing is lost or repeated", async () => {
      const [T, U] = [await tenant("exp"), await tenant("noise")];
      const audit = (x, n) => as(x, (c) => c.query("INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, at) SELECT $1, 'api', 'info', 'row ' || g, now() - interval '2 minutes' FROM generate_series(1, $2) g", [x, n]));
      await audit(T, 2); await audit(U, 137); await audit(T, 3);
      const ids = []; let after = "0"; let raw;
      do { raw = await exportPage(T, { stream: "audit", limit: 2, since: "1970-01-01T00:00:00Z", after }); ids.push(...raw.records.map((r) => r.id)); after = parseExport({ stream: "audit", cursor: raw.nextCursor }, T).after; } while (raw.hasMore);
      assert.equal(ids.length, 5); assert.equal(new Set(ids).size, 5); assert.ok(ids.every((x) => /^audit-[0-9a-f]{24}$/.test(x)));
      const again = await exportPage(T, { stream: "audit", limit: 100, since: "1970-01-01T00:00:00Z", after: "0" }); assert.deepEqual(again.records.map((r) => r.id), ids, "ids are permanent");
      const real = (await as(T, (c) => c.query("SELECT id FROM lt.ingest_audit WHERE tenant_id = $1", [T]))).rows.map((r) => r.id); assert.ok(!real.some((id) => again.records.some((r) => JSON.stringify(r).includes(`-${id}"`)) || raw.nextCursor.includes(id.padStart(19, "0"))));
      await add(U, 1, 4); await add(T, 1, 2); await tamper(T, "UPDATE lt.ledger_events SET recorded_at = recorded_at - interval '2 minutes' WHERE tenant_id = $1");
      assert.deepEqual((await exportPage(T, { stream: "ledger", limit: 10, since: "1970-01-01T00:00:00Z", after: "0" })).records.map((r) => [r.id, r.data.seq, r.data.hashVersion]), [["ledger-1", 1, 2], ["ledger-2", 2, 2]]);
      await tamper(T, "UPDATE lt.ledger_events SET recorded_at = recorded_at + interval '2 minutes' WHERE tenant_id = $1");
    });
    await t("Repeated event ids: a conflict is reported on both endpoints, but a write-only key cannot probe events it did not send", async () => {
      const T = await tenant("conflict"); const ingest = (await import("../api/ingest.js")).default; const v1 = (await import("../server/publicApi.js")).createHandler();
      const [sender, stranger, admin] = [await create(T, "integration"), await create(T, "integration"), await create(T, "system_admin")]; let n = 0;
      const ev = (final, id = "X1") => ({ eventId: id, eventType: "final_decision", occurredAt: "2026-11-30T18:22:00Z", sourceSystem: "LOS", sourceRecordId: id, actor: "EMP-1", actorRole: "underwriter", department: "Lending", loanId: "LN-1", finalDecision: final });
      const post = (h, url, key, events) => http(h, "POST", url, { headers: { authorization: "Bearer " + key }, body: { events }, ip: `198.18.8.${++n}` });
      assert.equal((await post(ingest, "/api/ingest", sender, [ev("declined")])).status, 202);
      const same = await post(ingest, "/api/ingest", sender, [ev("declined")]); assert.deepEqual([same.status, same.body.duplicates, same.body.conflicts], [202, 1, 0]);
      const mine = await post(ingest, "/api/ingest", sender, [ev("approved")]); assert.equal(mine.status, 409); assert.deepEqual([mine.body.duplicates, mine.body.conflicts, mine.body.results.conflicts[0].sourceEventId], [0, 1, "X1"]);
      const mixed = await post(ingest, "/api/ingest", sender, [ev("approved"), ev("approved", "X2")]); assert.deepEqual([mixed.status, mixed.body.accepted, mixed.body.conflicts], [202, 1, 1]);
      const v = await post(v1, "/v1/events", sender, [ev("approved")]); assert.equal(v.body.results.accepted[0].matchesStored, false);
      for (const [h, url] of [[ingest, "/api/ingest"], [v1, "/v1/events"]]) {
        const [a, b] = [await post(h, url, stranger, [ev("declined")]), await post(h, url, stranger, [ev("approved")])];
        const strip = (r) => { const { requestId, ...x } = r.body; return JSON.stringify([r.status, x]); };
        assert.equal(strip(a), strip(b), `${url}: right and wrong guesses must look the same`); assert.ok(!/matchesStored|"hash"|conflicts":1/.test(a.text), a.text);
      }
      assert.equal((await post(v1, "/v1/events", admin, [ev("approved")])).body.results.accepted[0].matchesStored, false, "a key that may read events is told");
      const trail = (await as(T, (c) => c.query("SELECT reason FROM lt.ingest_audit WHERE tenant_id = $1 ORDER BY id", [T]))).rows.map((r) => r.reason); assert.equal(trail.filter((r) => /came with different content/.test(r)).length, 6);
    });
    await t("Retention: the daily duty purges expired records, keeps those under a legal hold, and covers rows without an institution", async () => {
      const T = await tenant("ret"); const { retentionPurge } = await import("../server/jobs/duties/retention.js");
      const old = "now() - interval '5 years'"; const tag = "ret-" + sfx;
      await as(T, async (c) => { for (const s of ["LP-HELD", "LP-FREE"]) await c.query(`INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, subject_ref, at) VALUES ($1, 'api', 'info', 'old', $2, ${old})`, [T, s]);
        await c.query("INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason) VALUES ($1, 'api', 'info', 'recent')", [T]); await c.query("INSERT INTO lt.legal_holds (tenant_id, subject_ref, reason, created_by) VALUES ($1, 'LP-HELD', 'test', 'test')", [T]); });
      await owner.query(`INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, actor, at) SELECT NULL, 'api', 'rejected', 'x', $1, a FROM (VALUES (${old}), (now())) v(a)`, [tag]);
      const left = async () => (await as(T, (c) => c.query("SELECT coalesce(subject_ref, reason) AS s FROM lt.ingest_audit WHERE tenant_id = $1 ORDER BY id", [T]))).rows.map((r) => r.s);
      const unassigned = async () => (await owner.query("SELECT count(*)::int AS n FROM lt.ingest_audit WHERE tenant_id IS NULL AND actor = $1", [tag])).rows[0].n;
      const ctx = (own) => ({ tenant: own, tenants: async () => [T], remainingMs: () => 30_000 });
      const mine = (await retentionPurge.run(ctx(T))).counts; assert.deepEqual([mine.deleted, mine.held, mine.unassigned], [1, 1, 0]); assert.deepEqual(await left(), ["LP-HELD", "recent"]); assert.equal(await unassigned(), 2, "an institution's own key deleted rows that are not its own");
      assert.ok((await retentionPurge.run(ctx(null))).counts.unassigned >= 1); assert.equal(await unassigned(), 1);
      assert.ok((await as(T, (c) => c.query("SELECT count(*)::int AS n FROM lt.deletion_log WHERE tenant_id = $1 AND deleted_count = 1 AND held_count = 1", [T]))).rows[0].n === 1);
      const { PURGED_ELSEWHERE } = await import("../server/jobs/duties/retention.js"); const { JOBS } = await import("../server/jobs/registry.js"); for (const duty of Object.values(PURGED_ELSEWHERE)) assert.ok(JOBS.worker.some((d) => d.name === duty), duty);
      await assert.rejects(withTenant("app", T, (c) => c.query("DELETE FROM lt.ingest_audit")), /permission denied/);
      assert.equal((await withRole("app", (c) => c.query("SELECT count(*)::int AS n FROM lt.ingest_audit WHERE tenant_id IS NULL"))).rows[0].n, 0, "lt_app still cannot read them");
    });
    await t("API keys: rotation cannot pass the limit of 50, and a leaked key can still be replaced at once", async () => {
      const T = await tenant("keys"); const { rotateKey, listKeys } = await import("../server/apiKeysAdmin.js"); const actor = { tenant: T, role: "system_admin", user: "test" };
      for (let i = 0; i < 49; i++) await create(T, "reader"); const active = async () => (await listKeys(actor)).keys.filter((k) => ["active", "retiring"].includes(k.status)); let id = (await active())[0].keyId;
      id = (await rotateKey(actor, id, {})).key.keyId; assert.equal((await active()).length, 50);
      await assert.rejects(rotateKey(actor, id, {}), (e) => e.status === 409 && e.code === "key_limit_reached"); await rotateKey(actor, id, { overlapSeconds: 0 }); assert.equal((await active()).length, 50);
    });
    await t("Demo sender: stops for the day at the limit for one address", async () => {
      process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock"; const { default: send, DAILY } = await import("../api/encompass/mock-send.js"); const ip = "rv-" + sfx;
      const { createSession } = await import("../server/session.js"); const { token } = await createSession({ tenant: "crfcu", role: "system_admin", user: "EMP-TEST", userName: "Test", isDemo: true });
      const headers = { host: "localhost", origin: "http://localhost", "x-lt-request": "1", cookie: "lt_session_dev=" + token };
      await withRole("ingest", async (c) => { for (let i = 0; i < DAILY.perAddress; i++) await c.query("SELECT lt.rate_limit_hit($1, 1, 86400)", ["mock-send-day:" + ip]); });
      const r = await http(send, "POST", "/api/encompass/mock-send", { ip, headers, body: {} }); assert.equal(r.status, 429); assert.equal(r.body.error, "daily_limit_reached"); assert.ok(Number(r.headers["retry-after"]) <= 86_400);
    });
    await t("Kill switch: a signed-in administrator can use it, recorded in the same transaction; without elevation nothing happens", async () => {
      Object.assign(process.env, { LT_WEBAUTHN_RP_ID: "localhost", LT_WEBAUTHN_ORIGIN: "http://localhost" }); // this role needs a passkey session
      const T = await tenant("switch"); const { default: connector } = await import("../api/connector.js"); const { createSession } = await import("../server/session.js"); const { token } = await createSession({ tenant: T, role: "system_admin", user: "EMP-TEST", userName: "Test", isDemo: false, authMethod: "passkey", strongMfa: true });
      const flip = () => http(connector, "POST", "/api/connector", { headers: { host: "localhost", origin: "http://localhost", "x-lt-request": "1", cookie: "lt_session_dev=" + token }, body: { enabled: false } });
      const state = () => as(T, async (c) => [(await c.query("SELECT lt.connector_enabled($1) AS v", [T])).rows[0].v, ...(await c.query("SELECT outcome FROM lt.admin_audit WHERE tenant_id = $1 AND action = 'connector.switch' ORDER BY id", [T])).rows.map((r) => r.outcome)]);
      const [before] = await state(); assert.equal((await flip()).status, 403); assert.deepEqual(await state(), [before, "refused"]);
      await as(T, (c) => c.query("UPDATE lt.auth_sessions SET elevated_until = now() + interval '5 minutes' WHERE tenant_id = $1", [T])); const r = await flip(); assert.equal(r.status, 200, r.text); assert.deepEqual(await state(), [false, "refused", "allowed"]);
    });
    await t("Status probe: tells a working, a refusing and an absent database apart", async () => {
      assert.equal(await probeDatabase("app"), "ok"); const [url, key] = [process.env.DATABASE_URL, process.env.LT_MASTER_KEY];
      try { process.env.LT_MASTER_KEY = "another-master-key-another-master-key-1"; assert.equal(await probeDatabase("app"), "answers"); process.env.LT_MASTER_KEY = key; const u = new URL(url); u.port = "1"; process.env.DATABASE_URL = u.href; assert.equal(await probeDatabase("app"), "down"); }
      finally { process.env.DATABASE_URL = url; process.env.LT_MASTER_KEY = key; }
    });
  } finally { await discardLedgers(owner, made).catch((e) => console.error("cleanup:", e.message)); await owner.end(); }
} else console.log("SKIP  database checks (no local DATABASE_URL)");

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  - " + msg}`); if (!ok) fail++; }
console.log(`${results.length - fail}/${results.length} follow-up tests passed`);
process.exit(fail ? 1 : 0);
