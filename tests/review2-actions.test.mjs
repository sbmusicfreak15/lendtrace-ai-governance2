// Regression tests for the second independent review (actions). Each one failed against the code as reviewed.
// Database checks run only when DATABASE_URL is set.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789";
process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }
const domain = await import("../server/generated/domain.mjs");
if (process.env.DATABASE_URL) {
  const { ownerClient } = await import("../server/db.js");
  const c = await ownerClient();
  const T = "st_rev2_" + randomUUID().slice(0, 8);
  // Everything in a transaction that is rolled back, in a throwaway institution.
  const rolledBack = async (fn) => { await c.query("BEGIN"); try { await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'review')", [T]); await c.query("SELECT set_config('lt.tenant_id', $1, true)", [T]); await fn(); } finally { await c.query("ROLLBACK"); } };
  const record = (seq, events, payload) => c.query("SELECT * FROM lt.record_action($1, $2, 1, $3, $4, 'import.batch', 'EMP-701', 'system_admin', $2, true, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint, $5::jsonb, '{\"ok\":true}'::jsonb, $6::jsonb)",
    [randomUUID(), "a".repeat(64), seq, `JA-${String(seq).padStart(5, "0")}-E1`, JSON.stringify(payload), JSON.stringify(Array.from({ length: events }, (_, i) => ({ id: `EV-${seq}-${i}`, type: "human_review", at: Date.now() })))]);
  const verify = async () => (await c.query("SELECT * FROM lt.verify_actions()")).rows[0];

  await t("Stored actions: changing when, for whom or with what result an action was recorded is detected", () => rolledBack(async () => {
    await record(1, 2, { a: 1 }); await record(2, 1, { a: 2 });
    assert.equal((await verify()).ok, true);
    await c.query("ALTER TABLE lt.actions DISABLE TRIGGER USER");
    for (const change of ["at = at - interval '400 days'", "is_demo = false", "result = '{\"ok\":false}'", "actor_user = 'EMP-101'", "payload = '{}'"]) {
      await c.query("SAVEPOINT s"); await c.query(`UPDATE lt.actions SET ${change} WHERE tenant_id = $1 AND seq = 1`, [T]);
      assert.equal((await verify()).ok, false, change); await c.query("ROLLBACK TO SAVEPOINT s");
    }
    assert.equal((await verify()).ok, true);
  }));
  await t("Stored actions: verification stays fast with many large imports", () => rolledBack(async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ row: i, summary: "x".repeat(400) }));
    for (let seq = 1; seq <= 12; seq++) await record(seq, 200, { rows });
    await c.query("SET LOCAL statement_timeout = '1500ms'"); // runtime roles stop at 10 s; the old form grew with events x payload
    assert.equal((await verify()).ok, true);
  }));
  await c.end();
} else console.log("SKIP  database checks (no DATABASE_URL)");

await t("Segregation of duties: nobody verifies their own work by naming someone else as owner", () => {
  const store = new domain.Store("hcb"); const me = { user: "EMP-302", role: "compliance_officer" }, other = { user: "EMP-301", role: "compliance_officer" };
  const refused = (type, payload) => assert.throws(() => store.dispatch(type, payload, me), /someone other than/, type);
  const { id } = store.dispatch("incident.create", { type: "Policy inconsistency", title: "Test incident", owner: other.user }, me);
  store.dispatch("incident.transition", { id, to: "investigating" }, me); store.dispatch("incident.transition", { id, to: "remediating", rootCause: "Found it" }, me);
  store.dispatch("incident.remediation", { id, action: "Remediation recorded by me" }, me); store.dispatch("incident.transition", { id, to: "verification" }, me);
  refused("incident.transition", { id, to: "closed" });
  const cmp = store.dispatch("complaint.create", { source: "CFPB", type: "t", allegation: "An allegation long enough.", investigator: other.user }, me).id;
  store.dispatch("complaint.finding", { id: cmp, classification: "dismissed", summary: "My own finding, written by me." }, me);
  while (store.s.complaints.find((x) => x.id === cmp).stage < 7) store.dispatch("complaint.advance", { id: cmp }, me);
  refused("complaint.advance", { id: cmp });
  const action = store.dispatch("complaint.action", { id: cmp, action: "Corrective action by me", owner: other.user }, me).id;
  refused("complaint.actionStatus", { id: cmp, actionId: action, status: "verified" });
  store.dispatch("incident.transition", { id, to: "closed" }, { user: "EMP-402", role: "risk_manager" });
});
await t("Text check: a card number is found wherever it stands, without flagging ordinary references", () => {
  const card = ["4111", "1111", "1111", "1111"];
  for (const s of [card.join(" "), card.join("-"), card.join(""), "ref 1000000000000 then card, " + card.join(" "), "room 12 " + card.join(" "), card.join(" ") + " 09 27"]) assert.ok(domain.textProblem(s), s);
  for (const s of ["LN-2026-101690 and LN-2026-101691", "EV-0001001, seq 17033", "2026-11-30 18:22:00", "Called 555 0100 twice"]) assert.equal(domain.textProblem(s), null, s);
});
await t("Shared demo: one address cannot fill the workspace with imports, whatever session it uses", async () => {
  const { createHandler } = await import("../api/actions.js"); const { DatasetError } = await import("../server/dataset.js");
  const hits = new Map(); let session = 0; let isDemo = true;
  const limiter = async (bucket, max) => { if (/^act:(ip|s|t):/.test(bucket)) return true; hits.set(bucket, (hits.get(bucket) ?? 0) + 1); return hits.get(bucket) <= max; };
  const h = createHandler({ limiter, session: async () => ({ tenant: "crfcu", role: "system_admin", user: isDemo ? "EMP-701" : "SSO-1", isDemo, sessionId: "s" + ++session }), dataset: () => ({ state: async () => { throw new DatasetError(503, "reached", "reached the write path"); } }) });
  const post = async (from) => { const res = { setHeader() {}, end() {} }; await h({ method: "POST", headers: { "content-type": "application/json", host: "localhost", origin: "http://localhost", "x-lt-request": "1", "x-real-ip": from }, rawBody: Buffer.from(JSON.stringify({ key: randomUUID(), type: "import.batch", payload: { format: "json", rows: [] } })) }, res); return res.statusCode; };
  const answers = []; for (let i = 0; i < 40; i++) answers.push(await post("203.0.113.5"));
  assert.equal(answers.filter((x) => x === 503).length, domain.DEMO_DAY_LIMITS.imports); assert.equal(answers.at(-1), 429);
  assert.ok(domain.DEMO_DAY_LIMITS.imports * domain.LIMITS.importRows <= domain.WORKSPACE_LIMITS.events / 3);
  assert.equal(await post("203.0.113.6"), 503, "other visitors are unaffected");
  isDemo = false; assert.equal(await post("203.0.113.5"), 503, "staff are not subject to the demo limit");
});

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} second-review tests passed`);
process.exit(fail ? 1 : 0);
