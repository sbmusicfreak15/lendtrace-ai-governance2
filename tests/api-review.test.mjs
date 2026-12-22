// Independent review of the public API: one check per confirmed finding. Needs a local DATABASE_URL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
let host = ""; try { host = new URL(process.env.DATABASE_URL).hostname; } catch { /* not configured */ }
if (!["localhost", "127.0.0.1", "::1"].includes(host)) { console.log("SKIP  API review tests (no local DATABASE_URL)"); process.exit(0); }
const { createHandler } = await import("../server/publicApi.js");
const { ownerClient, withTenant } = await import("../server/db.js");
const { setLogSink } = await import("../server/log.js"); setLogSink(() => {});

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); } }
const owner = await ownerClient(); const handler = createHandler();
const sfx = randomUUID().slice(0, 8); let n = 0;
const api = (method, url, key, body, headers = {}) => new Promise((ok, no) => {
  const h = {}; const res = { setHeader: (k, v) => { h[k.toLowerCase()] = v; }, end(b) { ok({ status: this.statusCode, headers: h, text: b, body: JSON.parse(b) }); } };
  handler({ method, url, headers: { "x-real-ip": `rv-${sfx}-${n++}`, ...(key ? { authorization: "Bearer " + key } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, rawBody: Buffer.from(body === undefined ? "" : JSON.stringify(body)) }, res).catch(no);
});
const tenant = async (name) => { const id = `rv_${name}_${sfx}`; await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'API review test')", [id]); return id; };
const key = async (t, role) => (await owner.query("SELECT lt.create_api_key($1, $2, 'review') AS k", [t, role])).rows[0].k;
const ev = (id, o = {}) => ({ eventId: id, eventType: "final_decision", occurredAt: "2026-11-30T18:22:00Z", sourceSystem: "LOS", sourceRecordId: id, actor: "EMP-1", actorRole: "underwriter", department: "Consumer Lending", loanId: "LN-1", finalDecision: "declined", ...o });
// Limits use fixed one-minute windows: start with enough of the minute left.
const freshWindow = async (need = 25) => { const left = 60 - (Date.now() / 1000) % 60; if (left < need) await new Promise((r) => setTimeout(r, left * 1000 + 300)); };

try {
  await t("Costly reads: new keys do not buy an institution more full-ledger verifications", async () => {
    const T = await tenant("heavy"); const admin = await key(T, "system_admin"); await freshWindow();
    let served = 0;
    for (let k = 0; k < 3; k++) {
      const { secret } = (await api("POST", "/v1/keys", admin, { role: "reader", label: "k" + k })).body;
      for (let i = 0; i < 6; i++) if ((await api("GET", "/v1/chain/verification", secret)).status === 200) served++;
    }
    assert.equal(served, 10);
    const other = await key(await tenant("other"), "reader"); assert.equal((await api("GET", "/v1/chain/verification", other)).status, 200, "another institution is unaffected");
  });
  await t("Rejected events: a request full of unknown fields gets a bounded answer, with or without an Idempotency-Key", async () => {
    const T = await tenant("errors"); const w = await key(T, "integration");
    const junk = Object.fromEntries(Array.from({ length: 900 }, (_, i) => ["k" + i.toString(36), 1]));
    const body = (id) => ({ events: [ev(id), ...Array.from({ length: 60 }, () => junk)] });
    const plain = await api("POST", "/v1/events", w, body("E1")); assert.equal(plain.status, 202); assert.ok(plain.text.length < 200_000, `${plain.text.length} bytes for a ${JSON.stringify(body("E1")).length} byte request`);
    const errors = plain.body.results.rejected[0].errors; assert.equal(errors.length, 10); assert.match(errors.at(-1).message, /891 more/);
    const keyed = await api("POST", "/v1/events", w, body("E2"), { "idempotency-key": "k" }); assert.equal(keyed.status, 202, keyed.text.slice(0, 200)); assert.equal(keyed.body.appended, 1);
  });
  await t("Evidence: a package that is large in bytes is cut short and says so, and stays under the platform's 4.5 MB limit", async () => {
    const T = await tenant("evidence"); const w = await key(T, "integration"), r = await key(T, "reader"); const wide = (len) => "\u4e2d".repeat(len);
    const big = (i) => ev("B" + i, { loanId: "LN-BIG", confidence: 1, confidenceDefinition: wide(500), reasonCodes: Array.from({ length: 50 }, () => wide(100)), actor: wide(200) });
    for (let i = 0; i < 280; i += 28) assert.equal((await api("POST", "/v1/events", w, { events: Array.from({ length: 28 }, (_, k) => big(i + k)) })).status, 202);
    const e = await api("GET", "/v1/subjects/LN-BIG/evidence", r); const p = e.body.package; assert.equal(e.status, 200);
    assert.ok(Buffer.byteLength(e.text) < 4_000_000, `${Buffer.byteLength(e.text)} bytes`); assert.equal(p.eventCount, 280); assert.equal(p.truncated, true); assert.ok(p.events.length > 100 && p.events.length < 280);
    assert.deepEqual(p.events.map((x) => x.sequence), p.events.map((_, i) => i + 1), "the oldest events, without gaps");
  });
  await t("Costly reads: one institution runs one at a time, so it cannot hold every database connection", async () => {
    const T = await tenant("busy"); const r = await key(T, "reader"), w = await key(T, "integration"); const other = await key(await tenant("calm"), "reader"); await api("POST", "/v1/events", w, { events: [ev("C1")] });
    let release; const held = new Promise((ok) => { release = ok; }); // stands for a verification of a large ledger in progress
    const running = withTenant("app", T, async (c) => { await c.query("SELECT pg_advisory_xact_lock(hashtextextended('lt.costly:' || $1, 0))", [T]); await held; });
    try {
      await new Promise((ok) => setTimeout(ok, 200));
      for (const p of ["/v1/chain/verification", "/v1/subjects/LN-1/evidence"]) { const x = await api("GET", p, r); assert.equal(x.status, 429, p); assert.equal(x.body.error.code, "rate_limited"); assert.ok(Number(x.headers["retry-after"]) >= 1); }
      assert.equal((await api("GET", "/v1/events", r)).status, 200, "ordinary reads go on"); assert.equal((await api("GET", "/v1/chain/verification", other)).status, 200, "another institution goes on");
    } finally { release(); await running; }
    assert.equal((await api("GET", "/v1/chain/verification", r)).status, 200);
  });
  await t("Refused keys: calls without a valid key cannot fill the audit table", async () => {
    // Rows without an institution are outside every retention purge, so their number has to be bounded when written.
    const addr = "rv-anon-" + sfx; const rows = async () => (await owner.query("SELECT count(*)::int AS n FROM lt.ingest_audit WHERE actor = $1", ["ip:" + addr])).rows[0].n; await freshWindow();
    for (let i = 0; i < 30; i++) assert.equal((await api("GET", "/v1/key", `lt_${"0".repeat(12)}_${"0".repeat(64)}`, undefined, { "x-real-ip": addr })).status, 401);
    assert.equal(await rows(), 20);
    await api("GET", "/v1/key", `lt_${"0".repeat(12)}_${"0".repeat(64)}`, undefined, { "x-real-ip": addr + "b" }); assert.equal((await owner.query("SELECT count(*)::int AS n FROM lt.ingest_audit WHERE actor = $1", [`ip:${addr}b`])).rows[0].n, 1, "each address is counted separately");
  });
  // CHECKS
} finally { await owner.end(); }

let fail = 0;
for (const [name, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  - " + msg}`); if (!ok) fail++; }
console.log(`${results.length - fail}/${results.length} API review tests passed`);
process.exit(fail ? 1 : 0);
