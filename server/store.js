// Database-backed operations shared by the endpoints. Each function opens the narrowest role it needs.
import { withRole, withTenant } from "./db.js";
import { opaqueId } from "./keys.js";
import { redact, redactString } from "./log.js";
export { readCheckpoints, writeCheckpoint } from "./checkpoints.js";
export { verifyAndCheckpoint, verifyLedger } from "./ledger.js";

// ---------- credentials and rate limits
export async function lookupApiKey(prefix) {
  return withRole("ingest", async (c) => (await c.query("SELECT * FROM lt.auth_api_key($1)", [prefix])).rows[0] ?? null);
}
export async function touchApiKey(keyId) {
  await withRole("ingest", (c) => c.query("SELECT lt.touch_api_key($1)", [keyId])).catch(() => {});
}
// Fixed-window limiter. Fails closed if the database is unreachable.
export async function rateLimit(bucket, limit, windowSeconds) {
  return withRole("ingest", async (c) => (await c.query("SELECT lt.rate_limit_hit($1, $2, $3) AS ok", [bucket.slice(0, 120), limit, windowSeconds])).rows[0].ok === true);
}

// ---------- audit
export async function audit(client, row) {
  await client.query(
    "INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, request_id, actor, subject_ref, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [row.tenant ?? null, row.channel, row.decision, redactString(row.reason).slice(0, 300), row.requestId ?? null, row.actor ? String(row.actor).slice(0, 80) : null, row.subjectRef ?? null, JSON.stringify(redact(row.detail ?? {}))],
  );
}
// Audit rows for requests whose tenant is unknown (or rejected before tenant context).
export async function auditNoTenant(row) {
  await withRole("ingest", (c) => audit(c, { ...row, tenant: null })).catch(() => {});
}
export async function auditTenant(tenant, row) {
  await withTenant("ingest", tenant, (c) => audit(c, { ...row, tenant })).catch(() => {});
}

// ---------- ledger (verification is in server/ledger.js)
export async function appendEvents(client, events) {
  const out = [];
  for (const e of events) {
    const r = (await client.query("SELECT * FROM lt.append_event($1, $2, $3, $4, $5, $6)",
      [e.eventId, e.eventType, e.occurredAt, e.source, e.subjectRef ?? null, JSON.stringify(e.payload)])).rows[0];
    out.push({ eventId: e.eventId, seq: Number(r.out_seq), hash: r.out_hash, duplicate: r.duplicate });
  }
  return out;
}

// ---------- connector kill switch
/**
 * Turns the connector on or off, for one tenant or (tenant null) for everyone. Runs as lt_ops: lt_app, which serves every
 * page, cannot do this. `also` runs in the same transaction, for example to write the administrator's audit row.
 * The caller has already checked who is asking.
 */
export async function setConnectorEnabled(tenant, enabled, actor, also = async () => {}) {
  const run = async (c) => { await c.query("SELECT lt.set_connector_enabled($1, $2, $3)", [tenant ?? "global", enabled, actor]); await also(c); };
  return tenant ? withTenant("ops", tenant, run) : withRole("ops", run);
}

// ---------- connector status for the UI / operators (tenant-scoped, minimized)
export async function connectorStatus(tenant) {
  return withTenant("app", tenant, async (c) => {
    const q = async (sql, p = []) => (await c.query(sql, p)).rows;
    const [enabled] = await q("SELECT lt.connector_enabled($1) AS is_on", [tenant]);
    const jobs = await q("SELECT status, count(*)::int AS n FROM lt.connector_jobs GROUP BY status");
    const [dead] = await q("SELECT count(*)::int AS n FROM lt.dead_letters");
    const [receipts] = await q("SELECT count(*)::int AS n, max(received_at) AS last FROM lt.webhook_receipts");
    const events = await q(`SELECT seq, event_id, event_type, occurred_at, source, subject_ref, payload, hash, prev_hash, recorded_at
                            FROM lt.ledger_events WHERE source <> 'app' ORDER BY seq DESC LIMIT 40`);
    const auditRows = await q(`SELECT at, channel, decision, reason, actor, subject_ref FROM lt.ingest_audit ORDER BY id DESC LIMIT 25`);
    const recentJobs = await q(`SELECT id, receipt_event_id, subject_ref, status, attempts, next_attempt_at, last_error, result, updated_at
                                FROM lt.connector_jobs ORDER BY id DESC LIMIT 15`);
    return {
      enabled: enabled.is_on,
      jobs: Object.fromEntries(jobs.map((r) => [r.status, r.n])),
      deadLetters: dead.n,
      receipts: { count: receipts.n, last: receipts.last },
      events: events.map((e) => ({ seq: Number(e.seq), eventId: e.event_id, type: e.event_type, occurredAt: e.occurred_at, source: e.source, subjectRef: e.subject_ref, payload: e.payload, hash: e.hash, prevHash: e.prev_hash, recordedAt: e.recorded_at })),
      audit: auditRows,
      recentJobs: recentJobs.map((j) => ({ ...j, id: opaqueId(tenant, "job", j.id) })),
    };
  });
}
