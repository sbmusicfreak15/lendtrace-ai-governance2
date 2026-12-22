// Wires the connector's pure logic to the database, keys and the (mock or live) Encompass client.
import { config, signingKeysFor } from "../config.js";
import { withRole, withTenant } from "../db.js";
import { decryptField, encryptField, mockSigningKey, opaqueId, pseudonymize } from "../keys.js";
import { background } from "../http.js";
import { appendEvents, audit, rateLimit } from "../store.js";
import { createClient } from "./client.js";
import { mockFetch } from "./mock.js";
import { mapLoanEvidence } from "./mapping.js";
import { claimJobs, runJob } from "./worker.js";
import { noteLedgerWrite } from "../evidence/anchor.js";

export function encompassClient() {
  return config().encompass.mode === "mock" ? createClient({ fetchImpl: mockFetch }) : createClient();
}

export async function lookupInstance(instanceId) {
  return withRole("ingest", async (c) => (await c.query(
    "SELECT tenant_id, environment, subscription_id, is_mock FROM lt.encompass_instances WHERE instance_id = $1", [instanceId])).rows[0] ?? null);
}

export async function connectorEnabled(tenant) {
  return withRole("ingest", async (c) => (await c.query("SELECT lt.connector_enabled($1) AS is_on", [tenant])).rows[0].is_on === true);
}

// Receipt + job in one transaction. The receipt's primary key (tenant, eventId) is the idempotency guard.
export async function recordAndEnqueue(r) {
  return withTenant("ingest", r.tenant, async (c) => {
    const ins = await c.query(
      `INSERT INTO lt.webhook_receipts (tenant_id, event_id, instance_id, subscription_id, event_type, resource_type, subject_ref, event_time, source)
       VALUES ($1,$2,$3,$4,$5,'Loan',$6,$7,$8) ON CONFLICT (tenant_id, event_id) DO NOTHING RETURNING event_id`,
      [r.tenant, r.eventId, r.instanceId, r.subscriptionId ?? null, r.eventType, r.subjectRef, r.eventTime, r.source]);
    if (!ins.rowCount) return { duplicate: true };
    const job = await c.query(
      `INSERT INTO lt.connector_jobs (tenant_id, receipt_event_id, subject_ref, loan_ref_enc) VALUES ($1,$2,$3,$4)
       ON CONFLICT (tenant_id, receipt_event_id, kind) DO NOTHING RETURNING id`,
      [r.tenant, r.eventId, r.subjectRef, r.loanRefEnc]);
    return { duplicate: false, jobId: job.rows[0] ? Number(job.rows[0].id) : null };
  });
}

export function webhookDeps({ channel = "webhook", receiptSource = "webhook" } = {}) {
  const cfg = config().encompass;
  return {
    config: cfg, channel, receiptSource,
    signingKeysFor: (sub) => signingKeysFor(sub, mockSigningKey),
    lookupInstance, connectorEnabled, rateLimit, recordAndEnqueue,
    pseudonymize, encrypt: encryptField,
    audit: async (row) => {
      if (row.tenant) await withTenant("ingest", row.tenant, (c) => audit(c, row)).catch(() => {});
      else await withRole("ingest", (c) => audit(c, { ...row, tenant: null })).catch(() => {});
    },
  };
}

export function workerDeps(client = encompassClient()) {
  return {
    decrypt: decryptField,
    fetchEvidence: (guid) => client.fetchLoanEvidence(guid),
    map: (evidence, ctx) => mapLoanEvidence(evidence, { ...ctx, now: Date.now(), eventTime: new Date().toISOString(), pseudonymizeUser: (u) => pseudonymize(ctx.tenant, "user", u) }),
    appendEvents, audit,
    withTenantTx: (tenant, fn) => withTenant("ingest", tenant, fn),
  };
}

// Drains due jobs within a time budget. Tenants are processed one at a time, each in its own RLS context.
export async function runDueJobs({ tenant = null, maxJobs = 10, budgetMs = 8000 } = {}) {
  // The deployment kill switch stops queued work too, not only new notifications.
  if (!config().encompass.enabledByEnv) return [{ skipped: "connector disabled" }];
  const started = Date.now();
  const tenants = tenant ? [tenant] : await withRole("ingest", async (c) => (await c.query("SELECT t FROM lt.due_job_tenants() AS t")).rows.map((r) => r.t));
  const deps = workerDeps();
  const results = [];
  for (const t of tenants) {
    if (!(await connectorEnabled(t))) { results.push({ tenant: t, skipped: "connector paused" }); continue; }
    while (results.length < maxJobs && Date.now() - started < budgetMs) {
      const [job] = await withTenant("ingest", t, (c) => claimJobs(c, 1));
      if (!job) break;
      results.push({ tenant: t, jobId: opaqueId(t, "job", job.id), ...(await runJob(job, deps)) });
    }
    if (results.some((r) => r.tenant === t && r.newEvents > 0)) noteLedgerWrite(t);
  }
  // A new dead letter opens an alert at once, in the background, instead of waiting for the daily check.
  for (const t of new Set(results.filter((r) => r.status === "dead").map((r) => r.tenant))) {
    background(() => import("../ops/conditions.js").then((m) => m.checkDeadLetters(t)));
  }
  return results;
}

// Reconciliation: asks Encompass's webhook event history for recent events and enqueues any never received.
export async function reconcile({ hours = 24, tenant: onlyTenant = null } = {}) {
  const cfg = config().encompass;
  const client = encompassClient();
  const end = new Date(); const start = new Date(end.getTime() - hours * 3600_000);
  const history = await client.eventHistory({ startIso: start.toISOString(), endIso: end.toISOString() });
  let missing = 0, known = 0, skipped = 0;
  for (const e of history) {
    const inst = await lookupInstance(e.instanceId);
    if (!inst || inst.is_mock !== (cfg.mode === "mock") || (cfg.mode === "live" && e.instanceId !== cfg.instanceId)) { skipped++; continue; }
    const tenant = inst.tenant_id;
    if (onlyTenant && tenant !== onlyTenant) { skipped++; continue; }
    if (!(await connectorEnabled(tenant))) { skipped++; continue; }
    const r = await recordAndEnqueue({
      tenant, eventId: e.eventId, instanceId: e.instanceId, subscriptionId: inst.subscription_id, eventType: e.eventType || "change",
      eventTime: e.eventTime, subjectRef: pseudonymize(tenant, "loan", e.loanGuid),
      loanRefEnc: encryptField(e.loanGuid, `${tenant}|connector_jobs|loan_ref`), source: "reconcile",
    });
    if (r.duplicate) known++;
    else {
      missing++;
      await withTenant("ingest", tenant, (c) => audit(c, { tenant, channel: "reconcile", decision: "accepted", reason: "event missing from webhook receipts; enqueued from event history", subjectRef: pseudonymize(tenant, "loan", e.loanGuid), detail: { eventId: e.eventId, jobId: r.jobId } }));
    }
  }
  return { window: { start: start.toISOString(), end: end.toISOString() }, historyEvents: history.length, alreadyReceived: known, enqueued: missing, skipped };
}
