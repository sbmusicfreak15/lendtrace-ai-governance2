// Preview self-test checks for the "ops" track. See server/selftest/index.js for the contract.
import { randomUUID } from "node:crypto";
import { withRole } from "../db.js";
import { claimDue, raiseOn, recordDelivery, recoverOn } from "../ops/alerts.js";
import { decodeCursor, exportPage } from "../ops/export.js";

const TABLES = ["ops_alerts", "ops_alert_events", "ops_job_runs", "ops_dead_letter_reviews"];

export default async function checks({ check, c, as, attempt, inRollback }) {
  const sfx = randomUUID().slice(0, 8); const A = `st_a_${sfx}`, B = `st_b_${sfx}`;
  const tenants = async () => { await as(c, "owner", null); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'selftest A'),($2,'selftest B')", [A, B]); };
  const alert = (tenant, key = "st-alert", detail = "") => raiseOn(c, { tenant, kind: "selftest", key, severity: "warning", title: "Selftest alert", detail });

  await check("Operations: lt_ops logs in without elevated attributes and reaches only operational tables", async () => {
    const r = await withRole("ops", async (x) => (await x.query("SELECT current_user AS u, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb FROM pg_roles r WHERE r.rolname = current_user")).rows[0]);
    const reach = (await c.query(`SELECT t.relname FROM pg_class t WHERE t.relnamespace = 'lt'::regnamespace AND t.relkind = 'r' AND has_table_privilege('lt_ops', t.oid, 'SELECT, INSERT, UPDATE, DELETE') ORDER BY 1`)).rows.map((x) => x.relname);
    // The kill switch adds its line to the administrators' audit trail: adding is all it may do there.
    const trail = (await c.query("SELECT has_table_privilege('lt_ops', 'lt.admin_audit', 'INSERT') AS add, has_table_privilege('lt_ops', 'lt.admin_audit', 'SELECT, UPDATE, DELETE, TRUNCATE') AS more")).rows[0];
    const outside = reach.filter((t) => !t.startsWith("ops_") && t !== "tenants" && !(t === "admin_audit" && trail.add && !trail.more));
    return { ok: r.u === "lt_ops" && !r.rolsuper && !r.rolbypassrls && !r.rolcreaterole && !r.rolcreatedb && outside.length === 0, detail: `tables: ${reach.join(", ")}` };
  });
  await check("Every database function searches pg_temp last, so a caller cannot shadow a type or table", async () => {
    const open = (await c.query(`SELECT p.proname FROM pg_proc p WHERE p.pronamespace = 'lt'::regnamespace
      AND NOT coalesce('search_path=pg_catalog, pg_temp' = ANY (p.proconfig), false) ORDER BY 1`)).rows.map((r) => r.proname);
    return { ok: open.length === 0, detail: open.length ? `not pinned: ${open.join(", ")}` : "all pinned" };
  });
  await check("Operations: a tenant sees neither another tenant's alerts and runs nor platform rows", () => inRollback(c, async () => {
    const forced = (await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'lt'::regnamespace AND relname = ANY($1) AND relrowsecurity AND relforcerowsecurity", [TABLES])).rows[0].n;
    await tenants();
    for (const t of [A, B, null]) { await as(c, "lt_ops", t); await alert(t); await c.query("INSERT INTO lt.ops_job_runs (tenant_id, job, trigger) VALUES ($1,'worker','operator')", [t]); }
    const seen = {};
    for (const [label, t] of [["A", A], ["B", B], ["none", null]]) {
      await as(c, "lt_app", t); const s = new Set();
      for (const tbl of ["ops_alerts", "ops_alert_events", "ops_job_runs"]) for (const r of (await c.query(`SELECT DISTINCT tenant_id FROM lt.${tbl}`)).rows) s.add(r.tenant_id ?? "platform");
      seen[label] = [...s].join(",");
    }
    await as(c, "lt_ops", A);
    const cross = await attempt(c, "INSERT INTO lt.ops_alerts (tenant_id, kind, dedupe_key, severity, title) VALUES ($1,'selftest','st-x','warning','cross')", [B]);
    const platform = await attempt(c, "INSERT INTO lt.ops_alerts (tenant_id, kind, dedupe_key, severity, title) VALUES (NULL,'selftest','st-x','warning','cross')");
    return { ok: forced === TABLES.length && seen.A === A && seen.B === B && seen.none === "platform" && cross.code === "42501" && platform.code === "42501",
      detail: `forced RLS on ${forced}/${TABLES.length}; A sees ${seen.A === A ? "A" : seen.A}; B sees ${seen.B === B ? "B" : seen.B}; no tenant sees ${seen.none}; A writing B: ${cross.code ?? "allowed"}; A writing platform: ${platform.code ?? "allowed"}` };
  }));
  await check("Operations: the app role cannot raise, close or hide alerts; history cannot be edited or forged", () => inRollback(c, async () => {
    await tenants(); await as(c, "lt_ops", A); const { id } = await alert(A);
    const tries = {};
    await as(c, "lt_app", A);
    tries.appInsert = await attempt(c, "INSERT INTO lt.ops_alerts (tenant_id, kind, dedupe_key, severity, title) VALUES ($1,'selftest','st-y','warning','app')", [A]);
    tries.appClose = await attempt(c, "UPDATE lt.ops_alerts SET status = 'recovered', recovered_at = now() WHERE id = $1", [id]);
    tries.appRuns = await attempt(c, "DELETE FROM lt.ops_job_runs");
    await as(c, "lt_ops", A);
    tries.opsDelete = await attempt(c, "DELETE FROM lt.ops_alerts WHERE id = $1", [id]);
    tries.opsRetitle = await attempt(c, "UPDATE lt.ops_alerts SET title = 'changed' WHERE id = $1", [id]);
    tries.opsForge = await attempt(c, "INSERT INTO lt.ops_alert_events (tenant_id, alert_id, event, kind, severity, title) VALUES ($1,$2,'recovered','selftest','warning','x')", [A, id]);
    await recoverOn(c, { key: "st-alert" });
    tries.reopen = await attempt(c, "UPDATE lt.ops_alerts SET status = 'open', recovered_at = NULL WHERE id = $1", [id]);
    await as(c, "owner", A);
    tries.ownerHistory = await attempt(c, "DELETE FROM lt.ops_alert_events WHERE alert_id = $1", [id]);
    const allowed = Object.entries(tries).filter(([, r]) => r.ok).map(([k]) => k);
    return { ok: allowed.length === 0, detail: allowed.length ? `allowed: ${allowed.join(", ")}` : `${Object.keys(tries).length} attempts refused` };
  }));
  await check("Operations: one open alert per condition, one claim per message, recovery recorded once", () => inRollback(c, async () => {
    await tenants(); await as(c, "lt_ops", A);
    const first = await alert(A, "st-alert", "one"); const second = await alert(A, "st-alert", "two");
    const claim = await claimDue(c, 24); const claimAgain = await claimDue(c, 24);
    await recordDelivery(c, claim, { ok: true }); const afterSend = await claimDue(c, 24);
    const closed = await recoverOn(c, { key: "st-alert", note: "ok" }); const closedAgain = await recoverOn(c, { key: "st-alert" });
    const recovery = await claimDue(c, 24); await recordDelivery(c, recovery, { ok: true }); const nothing = await claimDue(c, 24);
    const third = await alert(A);
    const events = (await c.query("SELECT event FROM lt.ops_alert_events WHERE alert_id = $1 ORDER BY id", [first.id])).rows.map((r) => r.event).join(",");
    const ok = first.opened && !second.opened && first.id === second.id && claim && !claimAgain && !afterSend && closed && !closedAgain && recovery?.status === "recovered" && !nothing && third.id !== first.id && events === "opened,notified,recovered,recovery_notified";
    return { ok, detail: `history: ${events}; raised twice, same alert: ${first.id === second.id}; second claim: ${claimAgain ? "granted" : "refused"}; a later failure opens a new alert: ${third.id !== first.id}` };
  }));
  await check("Operations: an alert caused only by the demo is recorded, never due for sending, and cannot be turned into another", () => inRollback(c, async () => {
    await tenants(); await as(c, "lt_ops", A);
    const { id } = await raiseOn(c, { tenant: A, demo: true, kind: "selftest", key: "st-demo", severity: "warning", title: "Selftest demo alert" }); const due = await claimDue(c, 24);
    const flip = await attempt(c, "UPDATE lt.ops_alerts SET demo = false WHERE id = $1", [id]); const sent = await attempt(c, "UPDATE lt.ops_alerts SET notify_count = 1 WHERE id = $1", [id]);
    await alert(A); const real = await claimDue(c, 24); const marked = (await c.query("SELECT bool_and(demo) AS d FROM lt.ops_alert_events WHERE alert_id = $1", [id])).rows[0].d;
    return { ok: !due && !flip.ok && !sent.ok && real && !real.demo && marked, detail: `due: ${due ? "yes" : "no"}; clearing the mark: ${flip.ok ? "allowed" : "refused"}; marking as sent: ${sent.ok ? "allowed" : "refused"}; an ordinary alert beside it is due: ${Boolean(real)}` };
  }));
  await check("Operations: dead letters are reviewed per tenant, requeued jobs go back to the queue, and it is audited", () => inRollback(c, async () => {
    await tenants();
    for (const t of [A, B]) {
      await as(c, "lt_ingest", t);
      await c.query("INSERT INTO lt.connector_jobs (tenant_id, receipt_event_id, subject_ref, loan_ref_enc, status, attempts) VALUES ($1,'st','LP-st','v1.x','dead',5)", [t]);
      await c.query("INSERT INTO lt.dead_letters (tenant_id, job_id, subject_ref, reason, attempts) SELECT $1, id, 'LP-st', 'st', 5 FROM lt.connector_jobs WHERE tenant_id = $1", [t]);
    }
    const open = async (t) => { await as(c, "lt_ops", t); return (await c.query("SELECT lt.ops_open_dead_letters() AS n")).rows[0].n; };
    const before = [await open(A), await open(B)];
    await as(c, "lt_ops", A); const n = (await c.query("SELECT lt.ops_review_dead_letters('requeued','selftest','selftest reason') AS n")).rows[0].n;
    const after = [await open(A), await open(B)];
    await as(c, "lt_app", A);
    const job = (await c.query("SELECT status, attempts FROM lt.connector_jobs")).rows[0];
    const audited = (await c.query("SELECT count(*)::int AS n FROM lt.ingest_audit WHERE channel = 'admin' AND reason LIKE '%requeued%'")).rows[0].n;
    const app = await attempt(c, "SELECT lt.ops_review_dead_letters('acknowledged','app','app reason')");
    return { ok: before.join() === "1,1" && n === 1 && after.join() === "0,1" && job.status === "queued" && job.attempts === 0 && audited === 1 && !app.ok, detail: `open A,B before ${before.join()}, after ${after.join()}; job ${job.status}; audit rows ${audited}; app role: ${app.ok ? "allowed" : "refused"}` };
  }));
  await check("Operations: log export returns one tenant's records, in order, with a working cursor", async () => {
    const q = { stream: "audit", limit: 1000, since: "1970-01-01T00:00:00.000Z", after: "0" };
    const all = (await exportPage("crfcu", q)).records; const other = (await exportPage("hcb", q)).records; const ids = all.map((r) => r.id);
    // Ids are opaque, so order is checked by reading again in smaller pages: the same records in the same order, none twice.
    const limit = Math.max(2, Math.ceil(ids.length / 4)); const read = []; let after = "0"; let more = true; let first = null;
    while (!first || (more && read.length < ids.length)) { const p = await exportPage("crfcu", { ...q, limit, after }); first ??= p; read.push(...p.records.map((r) => r.id)); after = decodeCursor("crfcu", "audit", p.nextCursor); more = p.hasMore; }
    const ok = all.every((r) => r.tenant === "crfcu" && r.schema === "lendtrace.log.v1") && other.every((r) => r.tenant === "hcb") && new Set(ids).size === ids.length
      && read.slice(0, ids.length).join() === ids.join() && first.records.length === Math.min(limit, ids.length) && (ids.length > limit ? first.hasMore : true);
    return { ok, detail: `crfcu ${ids.length} record(s), hcb ${other.length}; read again in pages of ${limit}: ${read.slice(0, ids.length).join() === ids.join() ? "same records, same order" : "different"}` };
  });
}
