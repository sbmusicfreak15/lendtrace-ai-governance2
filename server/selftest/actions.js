// Preview self-test checks for the "actions" track. See server/selftest/index.js for the contract.
import { createHash, randomUUID } from "node:crypto";
import { withRole, withTenant } from "../db.js";
import { makeActions, sessionRef } from "../actions.js";
import { makeDataset } from "../dataset.js";
import { createHandler } from "../../api/actions.js";
import * as domain from "../generated/domain.mjs";

const RECORD = "SELECT * FROM lt.record_action($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10,$11::jsonb,'{}'::jsonb,$12::jsonb)";
const REF = sessionRef({ sessionId: "selftest" });
const args = (over = {}) => {
  const o = { key: randomUUID(), epoch: 1, seq: 1, at: Date.now(), payload: { note: "x" }, ref: REF, source: "app", ...over };
  const id = `JA-${String(o.seq).padStart(5, "0")}-E${o.epoch}`;
  const event = { id: `EV-${id.slice(3)}-1`, type: "user_action", at: o.at, summary: "selftest" };
  return [o.key, createHash("sha256").update("r").digest("hex"), o.epoch, o.seq, id, "incident.note", "EMP-302", "compliance_officer", o.ref, o.at, JSON.stringify(o.payload), JSON.stringify(o.events ?? [event])];
};

export default async function checks({ check, c, as, attempt, inRollback }) {
  const A = "st_act_" + randomUUID().slice(0, 8), B = A + "b";
  const setup = async () => { await as(c, "owner", null); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'selftest'),($2,'selftest')", [A, B]); };
  const one = async (sql, p) => (await c.query(sql, p)).rows[0];

  await check("Actions: lt_actions logs in without elevated attributes and can only record", async () => {
    const attrs = await withRole("actions", async (x) => (await x.query("SELECT current_user AS u, rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb AS elevated FROM pg_roles WHERE rolname = current_user")).rows[0]);
    const out = await inRollback(c, async () => {
      await setup(); await as(c, "lt_actions", A);
      const r = {
        insertAction: await attempt(c, "INSERT INTO lt.actions (tenant_id) VALUES ($1)", [A]), insertLedger: await attempt(c, "INSERT INTO lt.ledger_events (tenant_id) VALUES ($1)", [A]),
        insertEpoch: await attempt(c, "INSERT INTO lt.workspace_epochs (tenant_id) VALUES ($1)", [A]), core: await attempt(c, "SELECT * FROM lt.append_event_core('x','user_action',now(),'app',NULL,'{}')"),
        append: await attempt(c, "SELECT * FROM lt.append_event('x','user_action',now(),'api',NULL,'{}')"), dataset: await attempt(c, "SELECT 1 FROM lt.ds_applications"),
        monitoring: await attempt(c, "SELECT 1 FROM lt.ds_monitoring"), ledger: await attempt(c, "SELECT 1 FROM lt.ledger_events"),
      };
      await as(c, "lt_ingest", A); r.ingestRecord = await attempt(c, RECORD, args()); r.ingestForge = await attempt(c, "SELECT * FROM lt.append_event('x','user_action',now(),'app',NULL,'{}')");
      await as(c, "lt_app", A); r.appRecord = await attempt(c, RECORD, args()); r.appReset = await attempt(c, "SELECT lt.start_workspace_epoch('x','x')");
      return r;
    });
    const allowed = Object.entries(out).filter(([, r]) => r.ok).map(([k]) => k);
    return { ok: attrs.u === "lt_actions" && !attrs.elevated && !allowed.length, detail: `login ${attrs.u}, elevated: ${attrs.elevated}; ${Object.keys(out).length} forbidden operations tried, allowed: ${allowed.join(", ") || "none"}` };
  });
  await check("Actions: forced RLS and append-only triggers on lt.actions and lt.workspace_epochs", () => inRollback(c, async () => {
    const t = (await c.query("SELECT relname FROM pg_class WHERE relnamespace = 'lt'::regnamespace AND relname IN ('actions','workspace_epochs') AND relrowsecurity AND relforcerowsecurity")).rows.length;
    await setup(); await as(c, "lt_actions", A); await c.query(RECORD, args());
    await as(c, "lt_app", B); const other = (await one("SELECT count(*)::int AS n FROM lt.actions")).n;
    await as(c, "lt_app", null); const none = (await one("SELECT count(*)::int AS n FROM lt.actions")).n;
    await as(c, "owner", A);
    const r = [await attempt(c, "UPDATE lt.actions SET payload = '{}' WHERE tenant_id = $1", [A]), await attempt(c, "DELETE FROM lt.actions WHERE tenant_id = $1", [A]), await attempt(c, "TRUNCATE lt.actions")];
    return { ok: t === 2 && other === 0 && none === 0 && r.every((x) => !x.ok && /append-only/.test(x.message)), detail: `forced RLS tables: ${t}; visible to another tenant: ${other}, without tenant: ${none}; owner update/delete/truncate: ${r.map((x) => (x.ok ? "allowed" : "rejected")).join("/")}` };
  }));
  await check("Actions: out-of-order, back-dated, repeated and oversized actions are refused; limits hold for synthetic workspaces", () => inRollback(c, async () => {
    await setup(); await as(c, "lt_actions", A);
    const key = randomUUID(); await c.query(RECORD, args({ key }));
    const bad = { gap: await attempt(c, RECORD, args({ seq: 3 })), epoch: await attempt(c, RECORD, args({ seq: 2, epoch: 2 })), old: await attempt(c, RECORD, args({ seq: 2, at: Date.now() - 3600_000 })), key: await attempt(c, RECORD, args({ seq: 2, key })), noEvents: await attempt(c, RECORD, args({ seq: 2, events: [] })), big: await attempt(c, RECORD, args({ seq: 2, payload: { x: "y".repeat(1_100_000) } })), reset: await attempt(c, "SELECT lt.start_workspace_epoch('x','x')") };
    await as(c, "owner", A);
    await c.query("INSERT INTO lt.ds_meta (tenant_id, generator_version, content_sha256, counts) VALUES ($1,'st',repeat('0',64),'{}')", [A]);
    await c.query("CREATE OR REPLACE FUNCTION lt.action_limits() RETURNS TABLE (per_epoch int, per_session int, events_per_epoch int) LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$ SELECT 3, 2, 10 $$");
    await as(c, "lt_actions", A);
    await c.query(RECORD, args({ seq: 2 })); const session = await attempt(c, RECORD, args({ seq: 3 }));
    await c.query(RECORD, args({ seq: 3, ref: sessionRef({ sessionId: "b" }) })); const epoch = await attempt(c, RECORD, args({ seq: 4, ref: sessionRef({ sessionId: "b" }) }));
    const e = (await one("SELECT lt.start_workspace_epoch('selftest','selftest') AS e")).e; await c.query(RECORD, args({ epoch: 2 }));
    await as(c, "lt_app", A); const kept = (await one("SELECT count(*)::int AS n FROM lt.actions")).n; const v = await one("SELECT ok FROM lt.verify_actions()"); const ch = await one("SELECT ok FROM lt.verify_chain()");
    const wrong = Object.entries(bad).filter(([, r]) => r.ok).map(([k]) => k);
    return { ok: !wrong.length && session.code === "54000" && epoch.code === "54000" && e === 2 && kept === 4 && v.ok && ch.ok, detail: `accepted by mistake: ${wrong.join(", ") || "none"}; session limit ${session.code}; workspace limit ${epoch.code}; after a reset ${kept} actions remain stored, chain ok=${ch.ok}, actions ok=${v.ok}` };
  }));
  await check("Actions: editing or removing a stored action behind the triggers is detected from the ledger", () => inRollback(c, async () => {
    await setup(); await as(c, "lt_actions", A); await c.query(RECORD, args()); await c.query(RECORD, args({ seq: 2 }));
    await as(c, "lt_app", A); const before = await one("SELECT * FROM lt.verify_actions()");
    await as(c, "owner", A); await c.query("ALTER TABLE lt.actions DISABLE TRIGGER actions_no_mutation");
    await c.query("UPDATE lt.actions SET payload = '{\"note\":\"changed\"}' WHERE tenant_id = $1 AND seq = 1", [A]);
    await as(c, "lt_app", A); const edited = await one("SELECT * FROM lt.verify_actions()");
    await as(c, "owner", A); await c.query("DELETE FROM lt.actions WHERE tenant_id = $1", [A]);
    await as(c, "lt_app", A); const removed = await one("SELECT * FROM lt.verify_actions()"); const chain = await one("SELECT ok FROM lt.verify_chain()");
    return { ok: before.ok && !edited.ok && !removed.ok && chain.ok, detail: `before ok=${before.ok}; edited: ${edited.reason}; removed: ${removed.reason}` };
  }));
  await check("Actions: second approvals: the database refuses self-approval, the wrong person, a second answer, an expired proposal and a false origin", () => inRollback(c, async () => {
    await setup(); await as(c, "lt_actions", A); const other = sessionRef({ sessionId: "other" });
    let seq = 0; const step = (type, user, role, payload, o = {}) => { const id = `JA-${String(seq + 1).padStart(5, "0")}-E1`; const at = Date.now();
      return ["SELECT * FROM lt.record_action($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,'{}'::jsonb,$12::jsonb)", [randomUUID(), createHash("sha256").update("r").digest("hex"), seq + 1, id, type, user, role, o.ref ?? REF, o.demo ?? true, at, JSON.stringify(payload), JSON.stringify([{ id: `EV-${id.slice(3)}-1`, type: "user_action", at, summary: "selftest" }])]]; };
    const ok = async (...x) => { await c.query(...step(...x)); seq++; return `PRP-${String(seq).padStart(5, "0")}-E1`; };
    const no = async (...x) => attempt(c, ...step(...x)); const LM = "lending_manager"; const same = { origin: "demo_same_visit" };
    const bad = { self: await no("decision.review", "EMP-201", LM, { secondApprover: "EMP-201" }) };
    const id = await ok("decision.review", "EMP-101", "underwriter", { secondApprover: "EMP-201" });
    Object.assign(bad, { own: await no("proposal.confirm", "EMP-101", LM, { id, ...same }), unnamed: await no("proposal.confirm", "EMP-202", LM, { id, ...same }), role: await no("proposal.confirm", "EMP-201", "underwriter", { id, ...same }),
      falseOrigin: await no("proposal.confirm", "EMP-201", LM, { id, origin: "signed_in" }), hidesVisit: await no("proposal.confirm", "EMP-201", LM, { id, origin: "demo_separate_visits" }), noOrigin: await no("proposal.confirm", "EMP-201", LM, { id }), wrongVisit: await no("proposal.confirm", "EMP-201", LM, { id, ...same }, { ref: other }),
      mixed: await no("proposal.confirm", "EMP-201", LM, { id, origin: "signed_in" }, { demo: false, ref: other }), withdraw: await no("proposal.withdraw", "EMP-201", LM, { id }), missing: await no("proposal.confirm", "EMP-201", LM, { id: "PRP-00099-E1", ...same }) });
    await as(c, "owner", A); await c.query("CREATE OR REPLACE FUNCTION lt.second_approval_window() RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$ SELECT interval '-1 hour' $$");
    await as(c, "lt_actions", A); bad.expired = await no("proposal.confirm", "EMP-201", LM, { id, ...same });
    await as(c, "owner", A); await c.query("CREATE OR REPLACE FUNCTION lt.second_approval_window() RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$ SELECT interval '48 hours' $$");
    await as(c, "lt_actions", A); await ok("proposal.confirm", "EMP-201", LM, { id, ...same }); bad.again = await no("proposal.decline", "EMP-201", LM, { id, ...same });
    const wrong = Object.entries(bad).filter(([, r]) => r.ok || r.code !== "23514").map(([k, r]) => `${k} (${r.ok ? "accepted" : r.code})`);
    return { ok: !wrong.length, detail: `${Object.keys(bad).length} forbidden answers tried, not refused as expected: ${wrong.join(", ") || "none"}; the named approver's answer was recorded once` };
  }));
  await check("Actions: a real action is recorded, chained, replayed on a cold instance, and refused without an identity", async () => {
    // Commits one synthetic note to the hcb demo workspace (it disappears from view at the next nightly reset).
    const tenant = "hcb"; const dataset = makeDataset({ domain }); const actions = makeActions({ dataset, domain });
    const who = { tenant, role: "compliance_officer", user: "EMP-302", isDemo: true, sessionId: randomUUID() };
    const body = { type: "complaint.note", payload: { id: (await dataset.state(tenant)).state.complaints[0].id, text: "Self-test note" }, key: randomUUID() };
    const r = await actions.record(who, body); const again = await actions.record(who, body);
    dataset._cache.clear(); const { state } = await makeDataset({ domain }).state(tenant);
    const seen = state.complaints.find((x) => x.id === body.payload.id).notes.some((n) => n.text === "Self-test note");
    const v = await dataset.databaseVerification(tenant);
    let status = 0; await createHandler({ limiter: async () => true })({ method: "POST", headers: { "content-type": "application/json", host: "localhost", origin: `${process.env.VERCEL || process.env.VERCEL_ENV ? "https" : "http"}://localhost`, "x-lt-request": "1", "x-lt-role": "system_admin" }, rawBody: Buffer.from(JSON.stringify(body)) }, { set statusCode(x) { status = x; }, get statusCode() { return status; }, setHeader() {}, end() {} });
    const n = await withTenant("app", tenant, async (x) => (await x.query("SELECT count(*)::int AS n FROM lt.actions WHERE action_key = $1", [body.key])).rows[0].n);
    return { ok: r.status === 201 && again.body.duplicate === true && n === 1 && seen && v.ok && status === 401, detail: `recorded ${r.body.id} as ledger seq ${r.body.ledger[0].seq}; repeat stored ${n} row; visible after a cold load: ${seen}; chain ok=${v.ok}; without identity: ${status}` };
  });
}
