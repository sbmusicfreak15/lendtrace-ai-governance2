// Database-backed operations shared by the endpoints. Each function opens the narrowest role it needs.
import { withRole, withTenant } from "./db.js";
import { checkpointMac, CHECKPOINT_KEY_ID, safeEqualString } from "./keys.js";
import { redact, redactString } from "./log.js";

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

// ---------- ledger
export async function appendEvents(client, events) {
  const out = [];
  for (const e of events) {
    const r = (await client.query("SELECT * FROM lt.append_event($1, $2, $3, $4, $5, $6)",
      [e.eventId, e.eventType, e.occurredAt, e.source, e.subjectRef ?? null, JSON.stringify(e.payload)])).rows[0];
    out.push({ eventId: e.eventId, seq: Number(r.out_seq), hash: r.out_hash, duplicate: r.duplicate });
  }
  return out;
}

export async function verifyAndCheckpoint(tenant, { write = false } = {}) {
  return withTenant("app", tenant, async (c) => {
    const v = (await c.query("SELECT * FROM lt.verify_chain()")).rows[0];
    const last = (await c.query("SELECT seq, hash, mac, key_id, created_at FROM lt.ledger_checkpoints ORDER BY id DESC LIMIT 1")).rows[0] ?? null;
    let checkpoint = null;
    if (last) {
      const expected = checkpointMac(tenant, Number(last.seq), last.hash);
      const macOk = last.key_id === CHECKPOINT_KEY_ID && safeEqualString(expected, last.mac);
      // The chain must still reproduce the checkpointed hash at that sequence number.
      const at = Number(last.seq) === 0 ? { hash: "0".repeat(64) } : (await c.query("SELECT hash FROM lt.ledger_events WHERE seq = $1", [last.seq])).rows[0];
      checkpoint = { seq: Number(last.seq), hash: last.hash, createdAt: last.created_at, macValid: macOk, matchesChain: Boolean(at && at.hash === last.hash) };
    }
    let wrote = null;
    // Never checkpoint over a failed checkpoint: that would sign a rewritten chain and hide the evidence.
    const checkpointOk = !checkpoint || (checkpoint.macValid && checkpoint.matchesChain);
    if (write && v.ok && checkpointOk && Number(v.head_seq) > 0 && (!last || Number(last.seq) < Number(v.head_seq))) {
      const mac = checkpointMac(tenant, Number(v.head_seq), v.head_hash);
      await c.query("INSERT INTO lt.ledger_checkpoints (tenant_id, seq, hash, mac, key_id) VALUES ($1,$2,$3,$4,$5)", [tenant, v.head_seq, v.head_hash, mac, CHECKPOINT_KEY_ID]);
      wrote = { seq: Number(v.head_seq), hash: v.head_hash };
    }
    return {
      verification: { checked: Number(v.checked), ok: v.ok, firstBadSeq: v.first_bad_seq == null ? null : Number(v.first_bad_seq), reason: v.reason, headSeq: Number(v.head_seq), headHash: v.head_hash },
      checkpoint, wroteCheckpoint: wrote,
    };
  });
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
                            FROM lt.ledger_events ORDER BY seq DESC LIMIT 40`);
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
      recentJobs: recentJobs.map((j) => ({ ...j, id: Number(j.id) })),
    };
  });
}
