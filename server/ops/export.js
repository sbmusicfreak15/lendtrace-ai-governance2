// Log export for a SIEM: newline-delimited JSON, one tenant, oldest first, with a cursor. Format: docs/LOG-FORMAT.md.
// Field names and meanings are a contract. Add fields if needed; do not rename or remove them without a new schema id.
// Audit, alert and sign-in rows are numbered across all institutions, so those numbers never leave: ids are opaque and cursors are
// encrypted for one tenant and stream. Ledger events use their sequence, which each institution has for itself.
import { withTenant } from "../db.js";
import { decryptField, encryptField, opaqueId } from "../keys.js";
import { redactString } from "../log.js";

export const LOG_SCHEMA = "lendtrace.log.v1";
export const STREAMS = Object.freeze(["audit", "ledger", "alerts", "signin"]);
export const EXPORT_LIMITS = Object.freeze({ min: 1, max: 1000, default: 500 });
// Ids are assigned before a transaction commits, so a row can appear after one with a higher id. Holding back the last
// minute (longer than any transaction here may run) means a reader that follows the cursor does not miss such a row.
// A row's time is when its transaction began, so a higher id can also carry an earlier time (a large batch writes its
// audit row last). The page therefore stops before the first row that is still held back, instead of skipping over it.
export const HOLD_BACK_SECONDS = 60;

const text = (v) => (v == null ? null : redactString(v));
const iso = (d) => new Date(d).toISOString();
const record = (r) => ({ schema: LOG_SCHEMA, id: r.id, time: r.time, tenant: r.tenant, stream: r.stream, action: r.action, outcome: r.outcome, severity: r.severity,
  actor: r.actor ?? null, source: r.source ?? null, subject: r.subject ?? null, requestId: r.requestId ?? null, message: r.message ?? null, data: r.data ?? {} });

const AUDIT = { accepted: ["success", "info"], processed: ["success", "info"], duplicate: ["success", "info"], info: ["success", "info"], retry: ["failure", "warning"], rejected: ["failure", "warning"], error: ["failure", "error"], dead: ["failure", "error"] };
const QUERIES = {
  audit: {
    sql: "SELECT id, at, tenant_id, channel, decision, reason, request_id, actor, subject_ref, at >= now() - make_interval(secs => $3) AS held FROM lt.ingest_audit WHERE id > $1 AND at >= $2 ORDER BY id LIMIT $4",
    map: (r) => record({ id: `audit-${opaqueId(r.tenant_id, "audit", r.id)}`, time: iso(r.at), tenant: r.tenant_id, stream: "audit", action: r.decision, outcome: AUDIT[r.decision]?.[0] ?? "unknown", severity: AUDIT[r.decision]?.[1] ?? "info", actor: text(r.actor), source: r.channel, subject: text(r.subject_ref), requestId: r.request_id, message: text(r.reason) }),
  },
  // Event metadata and hashes, not the payload: the SIEM can prove order and integrity without holding decision data.
  ledger: {
    sql: "SELECT seq AS id, recorded_at, tenant_id, seq, hash_version, event_id, event_type, occurred_at, source, subject_ref, prev_hash, hash, recorded_at >= now() - make_interval(secs => $3) AS held FROM lt.ledger_events WHERE seq > $1 AND recorded_at >= $2 ORDER BY seq LIMIT $4",
    map: (r) => record({ id: `ledger-${r.seq}`, time: iso(r.recorded_at), tenant: r.tenant_id, stream: "ledger", action: r.event_type, outcome: "success", severity: "info", source: r.source, subject: text(r.subject_ref), message: `Ledger event ${r.seq} appended`, data: { seq: Number(r.seq), eventId: r.event_id, occurredAt: iso(r.occurred_at), hash: r.hash, prevHash: r.prev_hash, hashVersion: r.hash_version } }),
  },
  alerts: {
    sql: "SELECT id, at, tenant_id, alert_id, event, kind, severity, title, detail, at >= now() - make_interval(secs => $3) AS held FROM lt.ops_alert_events WHERE NOT demo AND id > $1 AND at >= $2 ORDER BY id LIMIT $4",
    map: (r) => record({ id: `alerts-${opaqueId(r.tenant_id, "alerts", r.id)}`, time: iso(r.at), tenant: r.tenant_id, stream: "alerts", action: r.event, outcome: r.event === "opened" || r.event === "delivery_failed" ? "failure" : "success", severity: r.event === "opened" ? r.severity : r.event === "delivery_failed" ? "warning" : "info", source: "monitoring", message: text(r.detail ? `${r.title}. ${r.detail}` : r.title), data: { alertId: opaqueId(r.tenant_id, "alert", r.alert_id), kind: r.kind } }),
  },
  // Demo visits are left out: they are not the institution's people.
  signin: {
    role: "auth",
    sql: "SELECT id, at, tenant_id, outcome, reason, method, user_id, ip_hash, agent_hash, country, region, signals, request_id, at >= now() - make_interval(secs => $3) AS held FROM lt.signin_attempts WHERE NOT is_demo AND id > $1 AND at >= $2 ORDER BY id LIMIT $4",
    map: (r) => record({ id: `signin-${opaqueId(r.tenant_id, "signin", r.id)}`, time: iso(r.at), tenant: r.tenant_id, stream: "signin", action: r.outcome === "success" ? "signed_in" : "refused", outcome: r.outcome, severity: r.outcome === "failure" || r.signals.length ? "warning" : "info", actor: r.user_id, source: r.method, requestId: r.request_id, message: r.outcome === "success" ? "Signed in" : `Sign-in refused: ${r.reason}`, data: { reason: r.reason, networkHash: r.ip_hash, agentHash: r.agent_hash, country: r.country, region: r.region, signals: r.signals } }),
  },
};

export class ExportError extends Error { constructor(code) { super(code); this.code = code; } }

// The position is padded, so that the length of a cursor says nothing about it either.
const cursorScope = (tenant, stream) => `${tenant}|export-cursor|${stream}`;
export const encodeCursor = (tenant, stream, id) => encryptField(String(id).padStart(19, "0"), cursorScope(tenant, stream));
export function decodeCursor(tenant, stream, cursor) {
  if (!cursor) return "0";
  try {
    const m = /^\d{19}$/.exec(decryptField(cursor, cursorScope(tenant, stream)));
    if (m) return String(BigInt(m[0]));
  } catch { /* another tenant's or stream's, altered, or not a cursor */ }
  throw new ExportError("invalid_cursor");
}

export function parseExport(q, tenant) {
  const stream = q.stream ?? "audit";
  if (!STREAMS.includes(stream)) throw new ExportError("unknown_stream");
  const limit = q.limit === undefined ? EXPORT_LIMITS.default : /^\d{1,4}$/.test(q.limit) ? Number(q.limit) : NaN;
  if (!(limit >= EXPORT_LIMITS.min && limit <= EXPORT_LIMITS.max)) throw new ExportError("invalid_limit");
  let since = "1970-01-01T00:00:00.000Z";
  if (q.since !== undefined) {
    const t = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?$/.test(q.since) ? Date.parse(q.since) : NaN;
    if (Number.isNaN(t) || t < 0) throw new ExportError("invalid_since");
    since = new Date(t).toISOString();
  }
  return { stream, limit, since, after: decodeCursor(tenant, stream, q.cursor) };
}

/** One page. nextCursor is always set, so a reader stores it and asks again later even after an empty page. */
export async function exportPage(tenant, { stream, limit, since, after }) {
  const { sql, map, role = "app" } = QUERIES[stream];
  const rows = await withTenant(role, tenant, async (c) => (await c.query(sql, [after, since, HOLD_BACK_SECONDS, limit + 1])).rows);
  const held = rows.findIndex((r) => r.held);
  const ready = held < 0 ? rows : rows.slice(0, held);
  const page = ready.slice(0, limit);
  return { records: page.map(map), nextCursor: encodeCursor(tenant, stream, page.at(-1)?.id ?? after), hasMore: ready.length > limit };
}
