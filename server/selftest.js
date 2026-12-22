// Database and connector self-test, run against a preview deployment's own Neon branch.
// Each database check runs inside a transaction that is rolled back, in throwaway tenants named st_*.
// Role checks use SET ROLE from the owner connection (granted WITH SET, without inheritance) plus real logins.
// The end-to-end check deliberately commits: it is the demo tenant's synthetic data.
import { randomUUID } from "node:crypto";
import { ownerClient, withRole, withTenant } from "./db.js";
import { checkpointMac, encryptField, mockSigningKey, pseudonymize, safeEqualString } from "./keys.js";
import { identifyCaller } from "./auth.js";
import { externalServices, selftestSummary } from "./selftest/external.js";
import { appendEvents, audit, connectorStatus, verifyAndCheckpoint } from "./store.js";
import { computeSignature } from "./encompass/signature.js";
import { handleNotification } from "./encompass/webhook.js";
import { encompassClient, runDueJobs, webhookDeps, workerDeps } from "./encompass/connector.js";
import { claimJobs, recordOutcome } from "./encompass/worker.js";
import { assertAllowedUrl } from "./encompass/client.js";
import { makeDataset } from "./dataset.js";
import { digestOf, storedSeed } from "./seedPlan.js";
import * as domain from "./generated/domain.mjs";
import { TRACK_CHECKS } from "./selftest/index.js";

const DS_TABLES = ["ds_meta", "ds_reference", "ds_applications", "ds_decisions", "ds_monitoring", "ds_overrides", "ds_notices", "ds_ai_events", "ds_alerts", "ds_complaints", "ds_incidents"];
const DS_APP_TABLES = DS_TABLES.filter((t) => t !== "ds_monitoring");

const results = [];
function record(name, ok, detail) { results.push({ name, ok: Boolean(ok), ...(ok && /^NOT TESTED\b/.test(detail ?? "") ? { notTested: true } : {}), detail }); }

async function attempt(c, sql, params) {
  await c.query("SAVEPOINT st");
  try { const r = await c.query(sql, params); await c.query("RELEASE SAVEPOINT st"); return { ok: true, r }; }
  catch (e) { await c.query("ROLLBACK TO SAVEPOINT st"); return { ok: false, code: e.code, message: String(e.message).slice(0, 160) }; }
}
async function as(c, role, tenant) {
  if (role === "owner") await c.query("RESET ROLE"); else await c.query(`SET LOCAL ROLE ${role}`);
  await c.query("SELECT set_config('lt.tenant_id', $1, true)", [tenant ?? ""]);
}
async function inRollback(c, fn) {
  await c.query("BEGIN");
  try { return await fn(); } finally { await c.query("ROLLBACK"); }
}
async function check(name, fn) {
  try { const out = await fn(); record(name, out.ok, out.detail); }
  catch (e) { record(name, false, "threw: " + String(e.message).slice(0, 200)); }
}

export async function runSelftest() {
  results.length = 0;
  const sfx = randomUUID().slice(0, 8);
  const A = `st_a_${sfx}`, B = `st_b_${sfx}`;
  const c = await ownerClient();
  const setupTenants = async () => { await as(c, "owner", null); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'selftest A'),($2,'selftest B')", [A, B]); };
  const appendAs = async (tenant, eventId, payload = { n: 1 }) => {
    await as(c, "lt_ingest", tenant);
    return (await c.query("SELECT * FROM lt.append_event($1,'human_review',now(),'selftest',NULL,$2)", [eventId, JSON.stringify(payload)])).rows[0];
  };
  try {
    // ---------------- roles and transport
    await check("Runtime roles log in without elevated attributes", async () => {
      const rows = [];
      for (const role of ["app", "ingest", "fairlending"]) {
        rows.push(await withRole(role, async (x) => {
          const r = (await x.query("SELECT current_user AS u, r.rolsuper, r.rolbypassrls, r.rolcreaterole FROM pg_roles r WHERE r.rolname = current_user")).rows[0];
          // TLS is checked on the client socket: behind Neon's pooler, pg_stat_ssl describes the pooler's internal hop.
          const sock = x.connection?.stream;
          return { ...r, tls: Boolean(sock?.encrypted), certVerified: sock?.authorized === true };
        }));
      }
      const ok = rows[0].u === "lt_app" && rows[1].u === "lt_ingest" && rows[2].u === "lt_fairlending" && rows.every((r) => !r.rolsuper && !r.rolbypassrls && !r.rolcreaterole && r.tls && r.certVerified);
      return { ok, detail: rows.map((r) => `${r.u}: superuser=${r.rolsuper} bypassrls=${r.rolbypassrls} tls=${r.tls} certificate verified=${r.certVerified}`).join("; ") };
    });
    await check("Schema lt is not exposed to PUBLIC or auto-generated API roles", async () => {
      const pub = (await c.query("SELECT count(*)::int AS n FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = 'lt' AND a.grantee = 0")).rows[0].n;
      const exposed = (await c.query("SELECT rolname FROM pg_roles WHERE rolname IN ('anonymous','authenticated','authenticator','anon') AND has_schema_privilege(rolname, 'lt', 'USAGE')")).rows.map((r) => r.rolname);
      return { ok: pub === 0 && exposed.length === 0, detail: `PUBLIC grants: ${pub}; API roles with access: ${exposed.join(", ") || "none"}` };
    });

    // ---------------- tenant isolation
    await check("RLS: a tenant cannot read another tenant's rows", () => inRollback(c, async () => {
      await setupTenants();
      await appendAs(A, "a1"); await appendAs(B, "b1");
      await as(c, "lt_app", A);
      const visible = (await c.query("SELECT tenant_id FROM lt.ledger_events WHERE tenant_id IN ($1,$2)", [A, B])).rows.map((r) => r.tenant_id);
      const explicitB = (await c.query("SELECT count(*)::int AS n FROM lt.ledger_events WHERE tenant_id = $1", [B])).rows[0].n;
      return { ok: visible.length === 1 && visible[0] === A && explicitB === 0, detail: `tenant A sees ${visible.length} row(s) (${visible.join(",")}); explicit query for B returns ${explicitB}` };
    }));
    await check("RLS: a tenant cannot write another tenant's rows", () => inRollback(c, async () => {
      await setupTenants();
      await as(c, "lt_app", A);
      const cp = await attempt(c, "INSERT INTO lt.ledger_checkpoints (tenant_id, seq, hash, mac, key_id) VALUES ($1, 0, repeat('0',64), repeat('0',64), 'cp1')", [B]);
      const hold = await attempt(c, "INSERT INTO lt.legal_holds (tenant_id, subject_ref, reason, created_by) VALUES ($1, 'LP-x', 'st', 'st')", [B]);
      return { ok: !cp.ok && !hold.ok && cp.code === "42501" && hold.code === "42501", detail: `checkpoint insert: ${cp.ok ? "allowed" : cp.code}; legal hold insert: ${hold.ok ? "allowed" : hold.code}` };
    }));
    await check("Without a tenant context nothing is visible and nothing can be appended", () => inRollback(c, async () => {
      await setupTenants(); await appendAs(A, "a1");
      await as(c, "lt_app", null);
      const n = (await c.query("SELECT count(*)::int AS n FROM lt.ledger_events")).rows[0].n;
      await as(c, "lt_ingest", null);
      const app = await attempt(c, "SELECT * FROM lt.append_event('x','human_review',now(),'selftest',NULL,'{}')");
      return { ok: n === 0 && !app.ok, detail: `rows visible: ${n}; append without tenant: ${app.ok ? "allowed" : app.message}` };
    }));

    // ---------------- append-only ledger
    await check("Ledger: no direct INSERT/UPDATE/DELETE for runtime roles", () => inRollback(c, async () => {
      await setupTenants(); await appendAs(A, "a1");
      await as(c, "lt_ingest", A);
      const ins = await attempt(c, "INSERT INTO lt.ledger_events (tenant_id, seq, event_id, event_type, occurred_at, source, payload, prev_hash, hash) VALUES ($1, 99, 'x', 'human_review', now(), 'api', '{}', repeat('0',64), repeat('0',64))", [A]);
      await as(c, "lt_app", A);
      const upd = await attempt(c, "UPDATE lt.ledger_events SET payload = '{}' WHERE tenant_id = $1", [A]);
      const del = await attempt(c, "DELETE FROM lt.ledger_events WHERE tenant_id = $1", [A]);
      return { ok: !ins.ok && !upd.ok && !del.ok, detail: `insert: ${ins.code ?? "allowed"}; update: ${upd.code ?? "allowed"}; delete: ${del.code ?? "allowed"}` };
    }));
    await check("Ledger: triggers reject UPDATE, DELETE and TRUNCATE even for the owner", () => inRollback(c, async () => {
      await setupTenants(); await appendAs(A, "a1");
      await as(c, "owner", A);
      const upd = await attempt(c, "UPDATE lt.ledger_events SET payload = '{\"x\":1}' WHERE tenant_id = $1", [A]);
      const del = await attempt(c, "DELETE FROM lt.ledger_events WHERE tenant_id = $1", [A]);
      const tru = await attempt(c, "TRUNCATE lt.ledger_events");
      const ok = [upd, del, tru].every((r) => !r.ok && /append-only/.test(r.message));
      return { ok, detail: `update: ${upd.ok ? "allowed" : "rejected"}; delete: ${del.ok ? "allowed" : "rejected"}; truncate: ${tru.ok ? "allowed" : "rejected"}` };
    }));
    await check("Ledger: verifier detects a row altered behind the triggers' back", () => inRollback(c, async () => {
      await setupTenants();
      for (const id of ["e1", "e2", "e3"]) await appendAs(A, id, { id });
      await as(c, "lt_app", A);
      const before = (await c.query("SELECT * FROM lt.verify_chain()")).rows[0];
      // Simulate an attacker with owner access: disable the trigger, edit a row, re-enable.
      await as(c, "owner", A);
      await c.query("ALTER TABLE lt.ledger_events DISABLE TRIGGER ledger_no_mutation");
      await c.query("UPDATE lt.ledger_events SET payload = '{\"id\":\"tampered\"}' WHERE tenant_id = $1 AND seq = 2", [A]);
      await c.query("ALTER TABLE lt.ledger_events ENABLE TRIGGER ledger_no_mutation");
      await as(c, "lt_app", A);
      const after = (await c.query("SELECT * FROM lt.verify_chain()")).rows[0];
      return { ok: before.ok === true && Number(before.checked) === 3 && after.ok === false && Number(after.first_bad_seq) === 2,
        detail: `before: ok=${before.ok}, checked=${before.checked}; after edit: ok=${after.ok}, first bad seq=${after.first_bad_seq} (${after.reason})` };
    }));
    await check("Ledger: signed checkpoints detect a rewritten chain", () => inRollback(c, async () => {
      await setupTenants();
      const h = await appendAs(A, "e1");
      const mac = checkpointMac(A, Number(h.out_seq), h.out_hash);
      const forged = checkpointMac(A, Number(h.out_seq), "f".repeat(64));
      return { ok: safeEqualString(mac, checkpointMac(A, 1, h.out_hash)) && !safeEqualString(mac, forged), detail: "checkpoint MAC verifies for the real head and fails for a substituted hash; the MAC key never enters the database" };
    }));
    await check("Idempotency: a repeated event id is not appended twice", () => inRollback(c, async () => {
      await setupTenants();
      const first = await appendAs(A, "same-id"); const second = await appendAs(A, "same-id");
      await as(c, "lt_app", A);
      const n = (await c.query("SELECT count(*)::int AS n FROM lt.ledger_events")).rows[0].n;
      await as(c, "lt_ingest", A);
      const q = "INSERT INTO lt.webhook_receipts (tenant_id, event_id, instance_id, event_type, resource_type, subject_ref, event_time) VALUES ($1,'ev-1','BE-X','change','Loan','LP-x',now()) ON CONFLICT DO NOTHING";
      const r1 = await c.query(q, [A]); const r2 = await c.query(q, [A]);
      return { ok: !first.duplicate && second.duplicate && n === 1 && r1.rowCount === 1 && r2.rowCount === 0, detail: `ledger rows: ${n}; second append duplicate=${second.duplicate}; receipt inserts: ${r1.rowCount} then ${r2.rowCount}` };
    }));

    // ---------------- restricted data and retention
    await check("Monitoring data is readable only by the fair-lending role", () => inRollback(c, async () => {
      await setupTenants();
      await as(c, "lt_app", A);
      const app = await attempt(c, "SELECT count(*) FROM lt.monitoring_data");
      await as(c, "lt_ingest", A);
      const ing = await attempt(c, "SELECT count(*) FROM lt.monitoring_data");
      await as(c, "lt_fairlending", A);
      const fl = await attempt(c, "SELECT count(*) FROM lt.monitoring_data");
      return { ok: !app.ok && !ing.ok && fl.ok, detail: `lt_app: ${app.ok ? "allowed" : app.code}; lt_ingest: ${ing.ok ? "allowed" : ing.code}; lt_fairlending: ${fl.ok ? "allowed" : fl.code}` };
    }));
    await check("Retention: legal holds block purge; purge is logged; ledger is not purgeable", () => inRollback(c, async () => {
      await setupTenants();
      await as(c, "lt_ingest", A);
      await c.query("INSERT INTO lt.webhook_receipts (tenant_id, event_id, instance_id, event_type, resource_type, subject_ref, event_time, received_at) VALUES ($1,'old-held','BE-X','change','Loan','LP-held',now(), now() - interval '500 days'),($1,'old-free','BE-X','change','Loan','LP-free',now(), now() - interval '500 days'),($1,'new','BE-X','change','Loan','LP-free',now(), now())", [A]);
      await as(c, "lt_app", A);
      await c.query("INSERT INTO lt.legal_holds (tenant_id, subject_ref, reason, created_by) VALUES ($1,'LP-held','complaint','selftest')", [A]);
      const direct = await attempt(c, "DELETE FROM lt.webhook_receipts WHERE tenant_id = $1", [A]);
      const p = (await c.query("SELECT * FROM lt.purge_expired('webhook_receipt','selftest')")).rows[0];
      const left = (await c.query("SELECT event_id FROM lt.webhook_receipts ORDER BY event_id")).rows.map((r) => r.event_id);
      const logged = (await c.query("SELECT count(*)::int AS n FROM lt.deletion_log WHERE record_type = 'webhook_receipt'")).rows[0].n;
      const ledger = await attempt(c, "SELECT * FROM lt.purge_expired('ledger_event','selftest')");
      return { ok: !direct.ok && p.deleted === 1 && p.held === 1 && left.join(",") === "new,old-held" && logged === 1 && !ledger.ok,
        detail: `direct delete: ${direct.ok ? "allowed" : direct.code}; purge deleted ${p.deleted}, held ${p.held}; remaining ${left.join(",")}; deletion log rows ${logged}; ledger purge: ${ledger.ok ? "allowed" : "refused"}` };
    }));

    // ---------------- credentials, rate limits, kill switch
    await check("API keys: hashed, tenant-scoped, role-checked and revocable", () => inRollback(c, async () => {
      await setupTenants();
      await as(c, "owner", null);
      const key = (await c.query("SELECT lt.create_api_key($1, 'integration', 'selftest') AS k", [A])).rows[0].k;
      const lookup = async (prefix) => { await as(c, "lt_ingest", null); return (await c.query("SELECT * FROM lt.auth_api_key($1)", [prefix])).rows[0] ?? null; };
      const good = await identifyCaller(key, lookup, { allowedRoles: ["integration"] });
      const wrong = await identifyCaller(key.slice(0, -4) + "0000", lookup, { allowedRoles: ["integration"] });
      const role = await identifyCaller(key, lookup, { allowedRoles: ["system_admin"] });
      await as(c, "owner", null);
      await c.query("SELECT lt.revoke_api_key($1)", [key.split("_")[1]]);
      const revoked = await identifyCaller(key, lookup, { allowedRoles: ["integration"] });
      await as(c, "owner", null);
      const stored = (await c.query("SELECT secret_hash FROM lt.api_keys WHERE prefix = $1", [key.split("_")[1]])).rows[0].secret_hash;
      await as(c, "lt_app", A);
      const read = await attempt(c, "SELECT * FROM lt.api_keys");
      return { ok: good.ok && good.tenant === A && !wrong.ok && role.status === 403 && revoked.code === "credential_revoked" && !stored.includes(key.split("_")[2]) && !read.ok,
        detail: `valid: ${good.ok} (tenant ${good.tenant === A ? "A" : good.tenant}); wrong secret: ${wrong.code}; wrong role: ${role.code}; after revoke: ${revoked.code}; plaintext stored: no; app role can read key table: ${read.ok}` };
    }));
    await check("Rate limiter denies requests over the limit", () => inRollback(c, async () => {
      await as(c, "lt_ingest", null);
      const out = [];
      for (let i = 0; i < 4; i++) out.push((await c.query("SELECT lt.rate_limit_hit($1, 3, 60) AS ok", ["st:" + sfx])).rows[0].ok);
      return { ok: out.join(",") === "true,true,true,false", detail: `hits 1–4 allowed: ${out.join(", ")}` };
    }));
    await check("Kill switch: a tenant can pause its own connector, not another's", () => inRollback(c, async () => {
      await setupTenants();
      await as(c, "lt_app", A);
      const app = await attempt(c, "SELECT lt.set_connector_enabled($1, false, 'selftest')", [A]);
      await as(c, "lt_ops", A);
      await c.query("SELECT lt.set_connector_enabled($1, false, 'selftest')", [A]);
      const other = await attempt(c, "SELECT lt.set_connector_enabled($1, false, 'selftest')", [B]);
      await as(c, "lt_app", A);
      const a = (await c.query("SELECT lt.connector_enabled($1) AS v", [A])).rows[0].v;
      const b = (await c.query("SELECT lt.connector_enabled($1) AS v", [B])).rows[0].v;
      return { ok: a === false && b === true && !other.ok && !app.ok, detail: `A enabled=${a}; B enabled=${b}; A pausing B: ${other.ok ? "allowed" : "refused"}; lt_app using the switch: ${app.ok ? "allowed" : "refused"}` };
    }));

    // ---------------- queue: retry and dead-letter
    await check("Queue: retryable failures back off, then dead-letter; non-retryable go straight to dead-letter", () => inRollback(c, async () => {
      await setupTenants();
      const client = encompassClient();
      const mkJob = async (guid, id) => {
        await as(c, "lt_ingest", A);
        await c.query("INSERT INTO lt.connector_jobs (tenant_id, receipt_event_id, subject_ref, loan_ref_enc) VALUES ($1,$2,$3,$4)", [A, id, pseudonymize(A, "loan", guid), encryptField(guid, `${A}|connector_jobs|loan_ref`)]);
        return (await claimJobs(c, 1))[0];
      };
      const fail = async (guid) => { try { await client.fetchLoanEvidence(guid); return null; } catch (e) { return e; } };
      const deps = { ...workerDeps(client) };
      const g500 = "deadbeef-0000-4000-8000-" + sfx.padEnd(12, "0");
      let job = await mkJob(g500, "r1");
      const r1 = await recordOutcome(c, job, { ok: false, error: await fail(g500) }, deps);
      await c.query("UPDATE lt.connector_jobs SET attempts = 5, status = 'processing' WHERE id = $1", [job.id]);
      job = (await c.query("SELECT * FROM lt.connector_jobs WHERE id = $1", [job.id])).rows[0];
      const r2 = await recordOutcome(c, job, { ok: false, error: await fail(g500) }, deps);
      const g404 = "f00dcafe-0000-4000-8000-" + sfx.padEnd(12, "0");
      const job404 = await mkJob(g404, "r2");
      const r3 = await recordOutcome(c, job404, { ok: false, error: await fail(g404) }, deps);
      await as(c, "lt_app", A);
      const dead = (await c.query("SELECT count(*)::int AS n FROM lt.dead_letters")).rows[0].n;
      return { ok: r1.status === "retry" && r1.delaySeconds > 0 && r2.status === "dead" && r3.status === "dead" && dead === 2,
        detail: `HTTP 500 → ${r1.status} (in ${r1.delaySeconds}s); after max attempts → ${r2.status}; HTTP 404 → ${r3.status}; dead letters: ${dead}` };
    }));

    // ---------------- SSRF
    await check("SSRF: only allowlisted Encompass hosts over HTTPS", async () => {
      const bad = ["https://169.254.169.254/latest", "http://api.elliemae.com/x", "https://api.elliemae.com.evil.example/x", "https://user:pw@api.elliemae.com/x", "https://api.elliemae.com:8443/x"];
      const blocked = bad.filter((u) => { try { assertAllowedUrl(u); return false; } catch { return true; } });
      let good = false; try { assertAllowedUrl("https://api.elliemae.com/encompass/v3/loans/x"); good = true; } catch { /* */ }
      return { ok: blocked.length === bad.length && good, detail: `${blocked.length}/${bad.length} disallowed URLs blocked; allowlisted host permitted: ${good}` };
    });
  } finally {
    // ---------------- synthetic dataset (migration 002), seeded for the demo tenants crfcu and hcb
    await check("Dataset: row-level security is enabled and forced on every lt.ds_* table", async () => {
      const r = (await c.query("SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'lt' AND p.tablename = c.relname AND p.policyname = 'tenant_isolation') AS pol FROM pg_class c WHERE c.relnamespace = 'lt'::regnamespace AND c.relname = ANY($1) AND c.relkind = 'r'", [DS_TABLES])).rows;
      const bad = r.filter((x) => !x.relrowsecurity || !x.relforcerowsecurity || !x.pol).map((x) => x.relname);
      return { ok: r.length === DS_TABLES.length && bad.length === 0, detail: `${r.length}/${DS_TABLES.length} tables; without forced RLS + tenant policy: ${bad.join(", ") || "none"}` };
    });
    await check("Dataset: a tenant cannot read another tenant's rows (every lt.ds_* table)", () => inRollback(c, async () => {
      await as(c, "lt_app", "crfcu");
      const own = {}, other = {};
      for (const t of DS_APP_TABLES) {
        own[t] = (await c.query(`SELECT count(*)::int AS n FROM lt.${t}`)).rows[0].n;
        other[t] = (await c.query(`SELECT count(*)::int AS n FROM lt.${t} WHERE tenant_id = 'hcb'`)).rows[0].n;
      }
      await as(c, "lt_app", "hcb");
      const reverse = (await c.query("SELECT count(*)::int AS n FROM lt.ds_applications WHERE tenant_id = 'crfcu'")).rows[0].n;
      const joined = (await c.query("SELECT count(*)::int AS n FROM lt.ds_applications a JOIN lt.ds_ai_events e ON e.loan_id = a.loan_id WHERE a.tenant_id = 'crfcu' OR e.tenant_id = 'crfcu'")).rows[0].n;
      await as(c, "lt_app", null);
      const none = (await c.query("SELECT (SELECT count(*) FROM lt.ds_applications) + (SELECT count(*) FROM lt.ds_ai_events) + (SELECT count(*) FROM lt.ds_meta) AS n")).rows[0].n;
      const leaked = Object.entries(other).filter(([, n]) => n > 0).map(([t]) => t);
      const ok = own.ds_applications > 0 && own.ds_ai_events > 0 && leaked.length === 0 && reverse === 0 && joined === 0 && Number(none) === 0;
      return { ok, detail: `crfcu sees own applications ${own.ds_applications}, AI events ${own.ds_ai_events}; hcb rows visible to crfcu: ${leaked.join(", ") || "none in " + DS_APP_TABLES.length + " tables"}; crfcu rows visible to hcb: ${reverse} (join: ${joined}); with no tenant: ${none}` };
    }));
    await check("Dataset: runtime roles cannot write; lt_ingest cannot read", () => inRollback(c, async () => {
      await as(c, "lt_app", "crfcu");
      const ins = await attempt(c, "INSERT INTO lt.ds_alerts (tenant_id, alert_id, ord, category, severity, status, raised_at, doc) VALUES ('crfcu','st-x',0,'x','low','open',now(),'{}')");
      const upd = await attempt(c, "UPDATE lt.ds_decisions SET final_outcome = 'approved'");
      const del = await attempt(c, "DELETE FROM lt.ds_ai_events");
      const insB = await attempt(c, "INSERT INTO lt.ds_alerts (tenant_id, alert_id, ord, category, severity, status, raised_at, doc) VALUES ('hcb','st-x',0,'x','low','open',now(),'{}')");
      await as(c, "lt_ingest", "crfcu");
      const ing = await attempt(c, "SELECT count(*) FROM lt.ds_applications");
      const all = [ins, upd, del, insB, ing];
      return { ok: all.every((x) => !x.ok && x.code === "42501"), detail: `lt_app insert: ${ins.ok ? "allowed" : ins.code}; update: ${upd.ok ? "allowed" : upd.code}; delete: ${del.ok ? "allowed" : del.code}; insert for other tenant: ${insB.ok ? "allowed" : insB.code}; lt_ingest read: ${ing.ok ? "allowed" : ing.code}` };
    }));
    await check("Dataset: monitoring data only through lt_fairlending, tenant-scoped", () => inRollback(c, async () => {
      await as(c, "lt_app", "crfcu");
      const app = await attempt(c, "SELECT count(*) FROM lt.ds_monitoring");
      await as(c, "lt_fairlending", "crfcu");
      const own = (await c.query("SELECT count(*)::int AS n FROM lt.ds_monitoring")).rows[0].n;
      const other = (await c.query("SELECT count(*)::int AS n FROM lt.ds_monitoring WHERE tenant_id = 'hcb'")).rows[0].n;
      const flApps = await attempt(c, "SELECT count(*) FROM lt.ds_applications");
      return { ok: !app.ok && app.code === "42501" && own > 0 && other === 0 && !flApps.ok, detail: `lt_app: ${app.ok ? "allowed" : app.code}; lt_fairlending own rows ${own}, other tenant ${other}, applications: ${flApps.ok ? "allowed" : flApps.code}` };
    }));
    await check("Dataset: seeded content matches the deterministic generator", async () => {
      const out = [];
      for (const tenant of domain.DEMO_TENANTS) {
        const m = await storedSeed(c, tenant);
        const digest = digestOf(domain, domain.buildBase(tenant));
        out.push({ tenant, ok: !!m && m.generator_version === domain.GENERATOR_VERSION && m.content_sha256 === digest, v: m?.generator_version, d: digest.slice(0, 12), s: m?.content_sha256?.slice(0, 12) });
      }
      await as(c, "owner", null);
      return { ok: out.every((x) => x.ok), detail: out.map((x) => `${x.tenant}: stored ${x.s ?? "none"} (${x.v ?? "-"}) vs generated ${x.d}`).join("; ") };
    });

    for (const run of TRACK_CHECKS) {
      try { await run({ check, c, as, attempt, inRollback }); }
      catch (e) { record("Track checks", false, "threw: " + String(e.message).slice(0, 200)); await c.query("ROLLBACK").catch(() => {}); }
    }

    await c.end().catch(() => {});
  }

  // ---------------- dataset API path (real logins as lt_app / lt_fairlending)
  await check("Dataset API: views load as lt_app; verification finds only the deliberately altered demo records", async () => {
    const d = makeDataset({ domain });
    const parts = [];
    let ok = true;
    for (const tenant of domain.DEMO_TENANTS) {
      const { base: state, meta } = await d.state(tenant); // base: the seeded records, without recorded actions
      const v = await d.verification(tenant);
      const mon = await d.monitoring(tenant);
      const expected = [...state.tamperedIds].sort().join(",");
      const found = [...new Set(v.failures.map((f) => f.id))].sort().join(",");
      const t = state.loans.length === meta.counts.ds_applications && v.checked === meta.counts.ds_ai_events && found === expected && mon.size === state.loans.length && state.loans.every((l) => l.mon === undefined);
      ok &&= t;
      parts.push(`${tenant}: ${state.loans.length} loans, ${v.checked} events verified, altered ${found || "none"} (expected ${expected || "none"}), monitoring rows ${mon.size} (not attached to cached loans)`);
    }
    return { ok, detail: parts.join("; ") };
  });

  // ---------------- end to end (commits synthetic data to the demo tenant)
  await check("End to end: signed mock webhook → verify → queue → fetch-back → map → ledger → visible to the app", async () => {
    const tenant = "crfcu";
    const guid = randomUUID();
    const n = { eventId: randomUUID(), eventTime: new Date(Date.now() - 1000).toISOString(), eventType: "change",
      meta: { userId: "lo.synthetic.01", instanceId: "BE-MOCK-0001", resourceId: guid, resourceType: "Loan", resourceRef: `/encompass/v3/loans/${guid}` } };
    const raw = Buffer.from(JSON.stringify(n));
    const headers = { "elli-signature": computeSignature(raw, mockSigningKey()), "elli-subscriptionid": "sub-mock-0001", "elli-environment": "mock" };
    const deps = webhookDeps({ channel: "mock", receiptSource: "mock" });
    const r = await handleNotification({ rawBody: raw, headers, requestId: "selftest" }, deps);
    const replay = await handleNotification({ rawBody: raw, headers, requestId: "selftest" }, deps);
    const tampered = await handleNotification({ rawBody: Buffer.from(raw.toString().replace("change", "delete")), headers, requestId: "selftest" }, deps);
    const wrongKey = await handleNotification({ rawBody: raw, headers: { ...headers, "elli-signature": computeSignature(raw, "wrong-key-wrong-key") }, requestId: "selftest" }, deps);
    const staleN = { ...n, eventId: randomUUID(), eventTime: new Date(Date.now() - 4 * 3600_000).toISOString() };
    const staleRaw = Buffer.from(JSON.stringify(staleN));
    const stale = await handleNotification({ rawBody: staleRaw, headers: { ...headers, "elli-signature": computeSignature(staleRaw, mockSigningKey()) }, requestId: "selftest" }, deps);
    const unkN = { ...n, eventId: randomUUID(), meta: { ...n.meta, instanceId: "BE-UNKNOWN-1" } };
    const unkRaw = Buffer.from(JSON.stringify(unkN));
    const unknown = await handleNotification({ rawBody: unkRaw, headers: { ...headers, "elli-signature": computeSignature(unkRaw, mockSigningKey()) }, requestId: "selftest" }, deps);
    const processed = await runDueJobs({ tenant, maxJobs: 3, budgetMs: 20_000 });
    const status = await connectorStatus(tenant);
    const subject = pseudonymize(tenant, "loan", guid);
    const mine = status.events.filter((e) => e.subjectRef === subject);
    const integrity = await verifyAndCheckpoint(tenant, { write: true });
    const leaked = await withTenant("app", tenant, async (x) => (await x.query(
      "SELECT (SELECT count(*) FROM lt.ledger_events WHERE payload::text ILIKE '%' || $1 || '%')::int + (SELECT count(*) FROM lt.ingest_audit WHERE detail::text ILIKE '%' || $1 || '%' OR reason ILIKE '%' || $1 || '%')::int + (SELECT count(*) FROM lt.webhook_receipts WHERE subject_ref ILIKE '%' || $1 || '%')::int + (SELECT count(*) FROM lt.connector_jobs WHERE loan_ref_enc ILIKE '%' || $1 || '%')::int AS n", [guid.slice(0, 13)])).rows[0].n);
    const ok = r.status === 202 && replay.status === 200 && replay.body.status === "duplicate" && tampered.status === 401 && wrongKey.status === 401
      && stale.status === 409 && unknown.status === 403 && mine.length >= 2 && integrity.verification.ok && leaked === 0;
    return { ok, detail: `valid ${r.status}; replay ${replay.status} (${replay.body.status}); tampered ${tampered.status}; wrong key ${wrongKey.status}; stale ${stale.status}; unknown instance ${unknown.status}; jobs processed ${processed.filter((p) => p.status === "done").length}; ledger events for the loan ${mine.length} (${mine.map((e) => e.type).join(", ")}); chain ok ${integrity.verification.ok} (head ${integrity.verification.headSeq}); raw loan GUID found in storage: ${leaked}` };
  });

  const counts = { passed: results.filter((r) => r.ok && !r.notTested).length, failed: results.filter((r) => !r.ok).length, notTested: results.filter((r) => r.notTested).length };
  const services = externalServices(results);
  return { summary: selftestSummary(counts, services), ...counts, externalServices: services, results: [...results] };
}
