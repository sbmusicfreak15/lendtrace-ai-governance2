// Database access for the public API. Each function opens the narrowest role it needs, scoped to the key's tenant:
//   lt_ingest  key lookup, rate limits, idempotency records, appends
//   lt_app     reads of the ledger, checkpoints and connector state
import { withRole, withTenant } from "./db.js";
import { audit, auditNoTenant, auditTenant, readCheckpoints, touchApiKey, verifyLedger } from "./store.js";
import { noteLedgerWrite } from "./evidence/anchor.js";
import { appendSummary, appendValidatedChecked } from "./ingest.js";
import { HttpError, background } from "./http.js";
import { noteVerification } from "./ops/conditions.js";

export const IDEMPOTENCY_TTL_SECONDS = 24 * 3600;
export const EVIDENCE_MAX_EVENTS = 500;
// Vercel refuses responses over 4.5 MB. An event can be tens of kilobytes, so the package is also limited by size.
export const EVIDENCE_MAX_EVENT_BYTES = 3_000_000;

const iso = (d) => (d == null ? null : new Date(d).toISOString());

const head = (e) => ({
  id: e.event_id, sequence: Number(e.seq), type: e.event_type, occurredAt: iso(e.occurred_at), recordedAt: iso(e.recorded_at),
  source: e.source, subjectRef: e.subject_ref, previousHash: e.prev_hash, hash: e.hash, hashVersion: e.hash_version,
});
/** A ledger row as the API returns it. Encrypted free text is named, not returned. */
export function eventView(e) {
  const payload = {}; const encryptedFields = [];
  // What people wrote in the app is subject to their colleagues' roles, which a key does not have: the event is listed with
  // its hashes, without its content.
  if (e.source === "app") { const { action, reset } = e.payload; return { ...head(e), payload: { ...(action ? { action } : {}), ...(reset ? { reset } : {}), contentWithheld: Boolean(e.payload.event) }, encryptedFields }; }
  for (const [k, v] of Object.entries(e.payload)) if (k.endsWith("Enc")) encryptedFields.push(k.slice(0, -3)); else payload[k] = v;
  return { ...head(e), payload, encryptedFields };
}
const EVENT_COLS = "seq, event_id, event_type, occurred_at, recorded_at, source, subject_ref, payload, prev_hash, hash, hash_version";
const checkpointView = (c) => c && { sequence: c.seq, hash: c.hash, createdAt: iso(c.createdAt), signatureValid: c.macValid, matchesChain: c.matchesChain };
const verificationView = (v) => ({
  ok: v.ok, mode: v.mode, fromSequence: v.fromSeq, eventsChecked: v.checked, headSequence: v.headSeq, headHash: v.headHash, firstBadSequence: v.firstBadSeq, reason: v.reason,
});
const fullPassView = (p) => p && { completedAt: p.completedAt, throughSequence: p.throughSeq };
const integrityView = (r) => ({ verification: verificationView(r.verification), lastFullPass: fullPassView(r.fullPass), checkpoint: checkpointView(r.checkpoint), checkpoints: r.checkpoints });

// A chain or checkpoint problem found by a caller opens the same alert as the daily check, in the background.
const note = (tenant, result) => background(() => noteVerification(tenant, result));

// Verifying a large ledger can take seconds. One at a time per institution: otherwise parallel requests from one could
// hold every connection of an instance's small pool, and other institutions' requests would wait or fail.
async function oneCostlyRead(c) {
  const { got } = (await c.query("SELECT pg_try_advisory_xact_lock(hashtextextended('lt.costly:' || lt.current_tenant(), 0)) AS got")).rows[0];
  if (!got) throw Object.assign(new HttpError(429, "rate_limited", "Your institution already has a verification or evidence package running. Wait for it to finish"), { retryAfter: 5 });
}

// Part of the 60 seconds a function may run. A check that did not get to the end must not be reported as a pass.
const COSTLY_MS = 40_000;
function finished(r) {
  if (!r.verification.complete) throw Object.assign(new HttpError(503, "ledger_too_large", "The whole ledger could not be verified in the time one request may take. Use GET /v1/chain/verification?mode=incremental, and lastFullPass for the latest complete check"), { retryAfter: 60 });
  return r;
}

export const store = {
  lookupKey: (prefix) => withRole("ingest", async (c) => (await c.query("SELECT * FROM lt.auth_api_key_v1($1)", [prefix])).rows[0] ?? null),
  take: (bucket, limit, windowSeconds) => withRole("ingest", async (c) => {
    const r = (await c.query("SELECT * FROM lt.rate_limit_take($1,$2,$3)", [bucket.slice(0, 120), limit, windowSeconds])).rows[0];
    return { allowed: r.allowed === true, limit, remaining: r.remaining, resetSeconds: r.reset_seconds };
  }),
  touchKey: touchApiKey,
  auditNoTenant, auditTenant,

  /**
   * Appends a validated batch. With an idempotency key, the completed response is stored in the same transaction as the
   * events, under a lock on the key, so parallel retries produce one write and identical responses.
   * respond(appended) builds { status, body }; only 2xx responses are remembered.
   */
  async ingest({ tenant, keyId, ok, rejected, idempotency, respond, requestId, actor }) {
    let added = false;
    const out = await withTenant("ingest", tenant, async (c) => {
      if (idempotency) {
        const prior = (await c.query("SELECT * FROM lt.idempotency_begin($1,$2)", [idempotency.family, idempotency.keyHash])).rows[0];
        if (prior) {
          if (prior.request_hash !== idempotency.requestHash) throw new HttpError(409, "idempotency_key_reused", "This Idempotency-Key was already used with a different request body");
          return { status: prior.response_status, raw: prior.response_body, replayed: true };
        }
      }
      const appended = await appendValidatedChecked(c, tenant, ok, keyId);
      added = appended.some((a) => !a.duplicate);
      await audit(c, { tenant, channel: "api", decision: appended.length ? "accepted" : "rejected", reason: appendSummary(appended, rejected), requestId, actor });
      const { status, body } = respond(appended);
      const raw = JSON.stringify(body);
      if (idempotency && status < 300) {
        await c.query("SELECT lt.idempotency_complete($1,$2,$3,$4,$5,$6)", [idempotency.family, idempotency.keyHash, idempotency.requestHash, status, raw, IDEMPOTENCY_TTL_SECONDS]);
      }
      return { status, raw, replayed: false };
    });
    if (added) noteLedgerWrite(tenant); // committed: sign, archive and timestamp after the response
    return out;
  },

  /** One page in sequence order. The sequence is assigned under a per-tenant lock, so rows never appear behind a cursor. */
  async listEvents(tenant, { type, source, subjectRef, occurredFrom, occurredTo, order, after, limit }) {
    const where = ["tenant_id = lt.current_tenant()"]; const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replace("?", "$" + params.length)); };
    if (type) add("event_type = ?", type);
    if (source) add("source = ?", source);
    if (subjectRef) add("subject_ref = ?", subjectRef);
    if (occurredFrom) add("occurred_at >= ?", occurredFrom);
    if (occurredTo) add("occurred_at < ?", occurredTo);
    if (after != null) add(order === "asc" ? "seq > ?" : "seq < ?", after);
    params.push(limit + 1);
    const rows = await withTenant("app", tenant, async (c) => (await c.query(
      `SELECT ${EVENT_COLS} FROM lt.ledger_events WHERE ${where.join(" AND ")} ORDER BY seq ${order === "asc" ? "ASC" : "DESC"} LIMIT $${params.length}`, params)).rows);
    return { events: rows.slice(0, limit).map(eventView), hasMore: rows.length > limit };
  },

  getEvent: (tenant, eventId) => withTenant("app", tenant, async (c) => {
    const e = (await c.query(`SELECT ${EVENT_COLS} FROM lt.ledger_events WHERE tenant_id = lt.current_tenant() AND event_id = $1`, [eventId])).rows[0];
    return e ? eventView(e) : null;
  }),

  async verification(tenant, mode = "full") {
    const r = finished(await withTenant("app", tenant, async (c) => { await oneCostlyRead(c); return verifyLedger(c, tenant, { mode, maxMs: COSTLY_MS }); }));
    note(tenant, r);
    return integrityView(r);
  },

  checkpoint: (tenant) => withTenant("app", tenant, async (c) => {
    const { checkpoint, checkpoints } = await readCheckpoints(c, tenant, { recent: true });
    const head = Number((await c.query("SELECT coalesce(max(seq), 0) AS n FROM lt.ledger_events WHERE tenant_id = lt.current_tenant()")).rows[0].n);
    // Never negative: after events are removed from the end, the checkpoint is ahead of the ledger (and fails).
    return { checkpoint: checkpointView(checkpoint), checkpoints, headSequence: head, eventsSinceCheckpoint: Math.max(0, head - (checkpoint?.seq ?? 0)) };
  }),

  /** Everything recorded about one subject, read as of one chain head. Null when nothing is recorded. The export is audited. */
  evidence: (tenant, subjectRef, { requestId, actor }) => withTenant("app", tenant, async (c) => {
    const q = async (sql, p = [subjectRef]) => (await c.query(sql, p)).rows;
    await oneCostlyRead(c);
    const integrity = finished(await verifyLedger(c, tenant, { maxMs: COSTLY_MS }));
    // A broken chain stops the verifier early, so the head comes from the table; later appends stay out of this package.
    const head = Number((await q("SELECT coalesce(max(seq), 0) AS n FROM lt.ledger_events WHERE tenant_id = lt.current_tenant()", []))[0].n);
    const [{ n }] = await q("SELECT count(*)::int AS n FROM lt.ledger_events WHERE tenant_id = lt.current_tenant() AND subject_ref = $1 AND seq <= $2", [subjectRef, head]);
    const events = await q(`SELECT ${EVENT_COLS} FROM lt.ledger_events WHERE tenant_id = lt.current_tenant() AND subject_ref = $1 AND seq <= $2 ORDER BY seq LIMIT ${EVIDENCE_MAX_EVENTS}`, [subjectRef, head]);
    const included = []; let bytes = 0;
    for (const e of events) {
      const v = eventView(e); bytes += Buffer.byteLength(JSON.stringify(v));
      if (bytes > EVIDENCE_MAX_EVENT_BYTES) break;
      included.push(v);
    }
    const receipts = await q("SELECT event_id, event_type, event_time, received_at, source FROM lt.webhook_receipts WHERE tenant_id = lt.current_tenant() AND subject_ref = $1 ORDER BY received_at, event_id LIMIT 200");
    const jobs = await q("SELECT receipt_event_id, status, attempts, updated_at, result FROM lt.connector_jobs WHERE tenant_id = lt.current_tenant() AND subject_ref = $1 ORDER BY id LIMIT 200");
    if (!n && !receipts.length && !jobs.length) return null;
    const decisions = await q("SELECT at, channel, decision, reason FROM lt.ingest_audit WHERE tenant_id = lt.current_tenant() AND subject_ref = $1 ORDER BY id LIMIT 200");
    const [hold] = await q("SELECT count(*)::int AS n, min(created_at) AS since FROM lt.legal_holds WHERE tenant_id = lt.current_tenant() AND subject_ref = $1 AND released_at IS NULL");
    note(tenant, integrity);
    await audit(c, { tenant, channel: "api", decision: "info", reason: "evidence package exported", requestId, actor, subjectRef });
    return {
      asOfSequence: head, eventCount: n, truncated: n > included.length, events: included,
      integrity: integrityView(integrity),
      connector: {
        receipts: receipts.map((r) => ({ eventId: r.event_id, type: r.event_type, eventTime: iso(r.event_time), receivedAt: iso(r.received_at), source: r.source })),
        jobs: jobs.map((j) => ({ receiptEventId: j.receipt_event_id, status: j.status, attempts: j.attempts, updatedAt: iso(j.updated_at),
          gaps: (Array.isArray(j.result?.gaps) ? j.result.gaps : []).map((g) => ({ field: String(g.field), message: String(g.message) })) })),
      },
      auditTrail: decisions.map((a) => ({ at: iso(a.at), channel: a.channel, decision: a.decision, reason: a.reason })),
      legalHold: { active: hold.n > 0, since: iso(hold.since) },
    };
  }),

  connector: (tenant) => withTenant("app", tenant, async (c) => {
    const one = async (sql) => (await c.query(sql)).rows[0];
    const { on } = await one("SELECT lt.connector_enabled(lt.current_tenant()) AS on");
    const jobs = Object.fromEntries((await c.query("SELECT status, count(*)::int AS n FROM lt.connector_jobs WHERE tenant_id = lt.current_tenant() GROUP BY status")).rows.map((r) => [r.status, r.n]));
    const { n: deadLetters } = await one("SELECT count(*)::int AS n FROM lt.dead_letters WHERE tenant_id = lt.current_tenant()");
    const r = await one("SELECT count(*)::int AS n, max(received_at) AS last FROM lt.webhook_receipts WHERE tenant_id = lt.current_tenant()");
    return {
      enabledInDatabase: on === true,
      jobs: { queued: jobs.queued ?? 0, processing: jobs.processing ?? 0, retry: jobs.retry ?? 0, done: jobs.done ?? 0, dead: jobs.dead ?? 0 },
      deadLetters, receipts: { count: r.n, lastReceivedAt: iso(r.last) },
    };
  }),
};

/** Deletes one tenant's expired idempotency records. Called by the daily worker; writes also purge a few each time. */
export async function purgeIdempotency(tenant) {
  return withTenant("app", tenant, async (c) => (await c.query("SELECT lt.purge_idempotency() AS n")).rows[0].n);
}
