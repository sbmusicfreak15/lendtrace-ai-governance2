// Event ingestion shared by POST /api/ingest and POST /v1/events: validation, duplicate detection within a request,
// mapping to ledger rows (free text encrypted) and the append itself.
import { createHash } from "node:crypto";
import { validateEvent, dedupeKey, EVENT_LIMITS, FIELDS, KNOWN_SYSTEMS, SCHEMA_VERSION } from "../shared/eventSchema.js";
import { encryptField } from "./keys.js";
import { appendEvents } from "./store.js";

const hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// JSON with sorted keys and no whitespace. For values that came from JSON.parse this is the RFC 8785 form.
export function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}
export const canonicalHash = (v) => hex(canonical(v));

/** The ledger's id for an API event: stable for the same source system and eventId (or source system, record and type). */
export const ledgerEventId = (key) => "api:" + hex(key).slice(0, 32);

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
export function isRfc3339(s) {
  const m = typeof s === "string" ? RFC3339.exec(s) : null;
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return y >= 1900 && mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** The public API's extra rules: declared fields only, declared types only, bounded lengths, real timestamps. */
export function strictErrors(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [{ field: "", message: "Each event must be a JSON object" }];
  const known = new Set(FIELDS.map((f) => f.name));
  for (const k of Object.keys(raw)) if (!known.has(k)) errors.push({ field: k.slice(0, 80), message: "Unknown field; it would not be stored" });
  for (const f of FIELDS) {
    const v = raw[f.name];
    if (v === undefined) continue;
    if (f.name === "confidence") { if (typeof v !== "number") errors.push({ field: f.name, message: "Must be a number" }); continue; }
    if (f.name === "reasonCodes") {
      if (!Array.isArray(v) || v.length > EVENT_LIMITS.reasonCodes || v.some((x) => typeof x !== "string" || !x.length || x.length > EVENT_LIMITS.reasonCode)) {
        errors.push({ field: f.name, message: `Must be an array of at most ${EVENT_LIMITS.reasonCodes} strings of 1 to ${EVENT_LIMITS.reasonCode} characters` });
      }
      continue;
    }
    const max = EVENT_LIMITS[f.name] ?? EVENT_LIMITS.default;
    if (typeof v !== "string") errors.push({ field: f.name, message: "Must be a string" });
    else if (!v.trim() || v.length > max) errors.push({ field: f.name, message: `Must be 1 to ${max} characters and not blank` });
  }
  if (typeof raw.occurredAt === "string" && !isRfc3339(raw.occurredAt)) errors.push({ field: "occurredAt", message: "Must be an RFC 3339 date-time with a time zone, such as 2026-11-30T18:22:00Z" });
  return errors;
}

// A request of tiny unknown fields would otherwise get an answer many times its size: too big to keep for an
// Idempotency-Key, and close to what the platform refuses to send.
const MAX_ERRORS = 10;
const bounded = (errors) => (errors.length <= MAX_ERRORS ? errors : [...errors.slice(0, MAX_ERRORS - 1), { field: "", message: `${errors.length - MAX_ERRORS + 1} more problems in this event are not listed` }]);

/** Validates a batch. Returns { ok: [{ index, event, key }], rejected: [{ index, eventId, errors }] }. */
export function validateBatch(events, { strict = false } = {}) {
  const seen = new Set(); const ok = []; const rejected = [];
  events.forEach((raw, i) => {
    const eventId = typeof raw?.eventId === "string" ? raw.eventId.slice(0, 80) : null;
    if (strict) {
      const errors = strictErrors(raw);
      if (errors.length) return rejected.push({ index: i, eventId, errors: bounded(errors) });
    }
    const r = validateEvent(raw && typeof raw === "object" ? raw : {}, { knownSystems: KNOWN_SYSTEMS });
    if (!r.ok) return rejected.push({ index: i, eventId, errors: bounded(r.errors) });
    const key = dedupeKey(r.event);
    if (seen.has(key)) return rejected.push({ index: i, eventId: r.event.eventId ?? null, errors: [{ field: "eventId", message: "Duplicate within request" }] });
    seen.add(key); ok.push({ index: i, event: r.event, key });
  });
  return { ok, rejected };
}

/** Maps validated events to ledger rows. Free text is stored only as AES-256-GCM ciphertext. */
export function toLedgerRows(tenant, ok) {
  return ok.map(({ event, key }) => {
    const { summary, ...rest } = event;
    const payload = { ...rest, schema: SCHEMA_VERSION, summaryEnc: summary ? encryptField(summary, `${tenant}|ledger|summary`) : undefined };
    return { eventId: ledgerEventId(key), eventType: event.type, occurredAt: new Date(event.at).toISOString(), source: "api", subjectRef: event.loanId ?? null, payload: JSON.parse(JSON.stringify(payload)) };
  });
}

/**
 * Appends, and compares each repeated event with the stored one. Every result gets matchesStored, for the audit trail,
 * and disclose: whether this key may be told (see lt.compare_event: it can read events, or it sent the original).
 */
export async function appendValidatedChecked(client, tenant, ok, keyId) {
  const rows = toLedgerRows(tenant, ok);
  const appended = await appendEvents(client, rows);
  for (const [i, a] of appended.entries()) {
    a.matchesStored = true; a.disclose = true;
    if (!a.duplicate) continue;
    const r = (await client.query("SELECT * FROM lt.compare_event($1, $2, $3)", [keyId, rows[i].eventId, JSON.stringify(rows[i].payload)])).rows[0];
    a.matchesStored = r?.same === true; a.disclose = r?.disclose === true;
  }
  const added = appended.filter((a) => !a.duplicate).map((a) => a.eventId);
  if (added.length) await client.query("SELECT lt.note_event_origins($1, $2)", [keyId, added]);
  return appended;
}

/** For the audit trail, which only roles that may read events see. It names a conflict even when the sender is not told. */
export function appendSummary(appended, rejected) {
  const conflicts = appended.filter((a) => a.duplicate && !a.matchesStored).length;
  return `${appended.filter((a) => !a.duplicate).length} appended, ${appended.filter((a) => a.duplicate).length} duplicate, ${rejected.length} rejected`
    + (conflicts ? `; ${conflicts} repeated id(s) came with different content and were not stored` : "");
}
