// Records user actions: validate, apply, store, chain.
//
// One write = one transaction as lt_actions:
//   1. lt.begin_action() takes the tenant's action lock and reports the workspace position and whether the key was used.
//   2. The cached state is brought up to that position and the action is applied to a private fork of it, with the same
//      code (src/data/store.ts) that every later replay uses.
//   3. lt.record_action() stores the action and appends its events to lt.ledger_events, hash-chained by the database.
//   4. COMMIT. Only then does the new state replace the cached one; on any failure the fork is dropped.
//
// The caller supplies only { type, payload, key }. User, role, session and tenant come from the server-side identity;
// ids, time and sequence come from the database. Text produced by the server (draft responses, report titles,
// verification results, normalized import rows) is computed here and stored with the action, so replay never recomputes it.
import { createHash } from "node:crypto";
import { withTenant as realWithTenant } from "./db.js";
import { HttpError } from "./http.js";
import { DatasetError, headFrom } from "./dataset.js";
import { permissionProblem, recordAdminAudit, requireAdminPermission } from "./session.js";
import { noteLedgerWrite } from "./evidence/anchor.js";
import { validateEvent, FIELDS } from "../shared/eventSchema.js";

export class ActionRejected extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
/** One visit: switching demo persona replaces the session but keeps its family, so limits cannot be reset that way. */
export const sessionRef = (s) => sha256("lt-session:" + String(s.familyId ?? s.sessionId));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FULL = "This shared demo workspace has reached its limit of recorded actions. It resets every night.";

export function makeActions({ dataset, domain, withTenant = realWithTenant }) {
  const pad = (n) => String(n).padStart(5, "0");

  /** Checks import rows against the event schema and the ledger. Returns the payload that is stored. */
  async function checkImport(tenant, state, p, now) {
    const allowed = new Set(FIELDS.map((f) => f.name));
    const versions = {};
    for (const a of state.aiSystems) versions[a.id] = [];
    for (const e of state.events) if (e.systemId && e.modelVersion && versions[e.systemId] && !versions[e.systemId].includes(e.modelVersion)) versions[e.systemId].push(e.modelVersion);
    const events = []; const errors = []; const seen = new Set();
    p.rows.forEach((raw, i) => {
      const row = i + 1; const bad = [];
      const clean = {};
      for (const [k, v] of Object.entries(raw)) {
        const max = k === "summary" ? 1000 : 200;
        if (!allowed.has(k)) { bad.push({ field: String(k).slice(0, 40), message: "Unknown field" }); continue; }
        const values = Array.isArray(v) ? v : [v];
        if (v != null && (values.length > 20 || values.some((x) => !["string", "number"].includes(typeof x)))) { bad.push({ field: k, message: "Unsupported value" }); continue; }
        if (values.some((x) => String(x ?? "").length > max)) { bad.push({ field: k, message: `Longer than ${max} characters` }); continue; }
        const problem = values.map((x) => domain.textProblem(String(x ?? "").replace(/[\r\n]+/g, " "))).find(Boolean);
        if (problem) { bad.push({ field: k, message: `Value ${problem}` }); continue; }
        clean[k] = Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.replace(/[\r\n]+/g, " ") : v;
      }
      const r = bad.length ? { ok: false, errors: bad } : validateEvent(clean, { knownSystems: versions, loanExists: (id) => state.loanById.has(id), now });
      if (!r.ok) { for (const e of r.errors) errors.push({ row, field: e.field, message: e.message }); return; }
      const k = r.event.eventId || r.event.sourceRecordId;
      if (seen.has(k)) { errors.push({ row, field: "eventId", message: "Duplicate within file" }); return; }
      seen.add(k); events.push({ ...r.event, _row: row });
    });
    const keysOf = (e) => [`${e.sourceSystem}|${e.eventId || e.sourceRecordId}|${e.type}`, `${e.sourceSystem}|${e.sourceRecordId}|${e.type}`];
    const known = await dataset.knownSourceRecords(tenant, events.flatMap(keysOf));
    for (const e of events) if (keysOf(e).some((k) => known.has(k) || state.dedupe.has("src:" + k))) e._duplicate = true;
    return { format: p.format, fileName: p.fileName || "pasted", received: p.rows.length, errors, events };
  }

  /** Turns a validated client payload into the stored one, adding what only the server may supply. */
  async function prepare(tenant, entry, type, p, now, early, who) {
    const s = entry.state;
    switch (type) {
      case "record.correct": {
        const e = await dataset.event(tenant, p.eventId);
        if (!e || !s.eventById.has(p.eventId)) throw new domain.ActionError("Unknown event");
        return { ...p, previous: e.event[p.field] ?? null };
      }
      case "complaint.draftResponse": {
        const c = s.complaints.find((x) => x.id === p.id);
        if (!c) throw new domain.ActionError("Unknown complaint");
        const local = c.loanId ? domain.withLoanEvents(s, c.loanId, await dataset.eventsForLoan(tenant, c.loanId)) : s;
        return { ...p, text: domain.draftResponse(local, c, domain.verifyOne) };
      }
      case "proposal.confirm": case "proposal.decline": case "proposal.withdraw": {
        // Where the proposal was recorded from, compared with this session. Only the server knows, so it is stored with the
        // answer; the database works it out again (migration 018). One demo visit may play both people, and the record says so.
        const first = s.proposals.some((x) => x.id === p.id) ? await who.proposedBy(domain.actionIdFor(p.id)) : null;
        if (!first) return p; // apply() answers "Unknown proposal"
        if (first.is_demo !== who.isDemo) throw new domain.ActionError("Demo personas and people signed in with their organization's account cannot answer each other's proposals.");
        const same = first.session_ref === who.ref;
        if (type === "proposal.withdraw") return p;
        if (same && !who.isDemo) throw new domain.ActionError("The second approval must come from the approver's own sign-in.");
        return { ...p, origin: !who.isDemo ? "signed_in" : same ? "demo_same_visit" : "demo_separate_visits" };
      }
      case "import.batch": return checkImport(tenant, s, p, now);
      case "integrity.verify": {
        const { v, d } = early;
        const failures = d.ok ? v.failures : [...v.failures, { id: `database ledger (${d.at ?? "unknown"}: ${d.reason})`, seq: 0, kind: "broken_link" }];
        return { checked: v.checked, failures: failures.slice(0, 50), ms: v.ms, headHash: v.headHash, database: { checked: d.checked, ok: d.ok, headSeq: d.headSeq, headHash: d.headHash } };
      }
      case "report.generated": {
        const { subject, contentHash, filters, ...rest } = p;
        const title = p.report === "evidence_package" ? `Investigation evidence package ${subject ?? ""}`.trim() : p.report === "reconstruction" ? `Decision reconstruction ${subject ?? ""}`.trim() : domain.REPORTS.find((r) => r.id === p.report).title;
        const f = Object.entries(filters ?? {}).map(([k, v]) => `${k} ${v}`).join(", ");
        return { ...rest, title: contentHash ? `${title} (content hash ${contentHash.slice(0, 12)})` : title, ...(f ? { filters: f } : {}) };
      }
      default: return p;
    }
  }

  /** Validation that needs no database: shape of the request and permission. Returns the clean payload. */
  function precheck(identity, body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ActionRejected(400, "invalid_request", "The request must be an object.");
    for (const k of Object.keys(body)) if (!["type", "payload", "key", "epoch", "dryRun"].includes(k)) throw new ActionRejected(400, "invalid_request", `Unknown field '${k.slice(0, 40)}'.`);
    if (typeof body.key !== "string" || !UUID.test(body.key)) throw new ActionRejected(400, "invalid_request", "key must be a lowercase UUID generated for this action.");
    if (body.epoch !== undefined && !Number.isInteger(body.epoch)) throw new ActionRejected(400, "invalid_request", "epoch must be a whole number.");
    if (body.dryRun !== undefined && (typeof body.dryRun !== "boolean" || (body.dryRun && body.type !== "import.batch"))) throw new ActionRejected(400, "invalid_request", "dryRun is only available for imports.");
    if (typeof body.type !== "string" || !domain.ACTION_TYPES.includes(body.type)) throw new ActionRejected(400, "unknown_action", "This action is not supported.");
    const denied = domain.actionDenied(body.type, body.payload, identity.role);
    if (denied) throw new ActionRejected(403, "forbidden", denied);
    // Administrative permissions also need active administrator access. record() writes the refusal to the audit trail.
    const perm = domain.permForAction(body.type); const p = perm ? permissionProblem(identity, perm) : null;
    if (p && p.code !== "elevation_required") throw new ActionRejected(403, p.code, p.reason);
    const v = domain.validateAction(body.type, body.payload);
    if (!v.ok) throw new ActionRejected(400, "invalid_payload", v.issues.map((i) => `${i.path || "payload"} ${i.message}`).join("; ").slice(0, 600), { issues: v.issues });
    return v.value;
  }

  /**
   * Records one action. identity: the session from server/session.js ({ tenant, role, user, isDemo, sessionId, elevatedUntil, ... }).
   * Returns { status, body }. Throws ActionRejected (bad request, permission, limits) or domain.ActionError (a business rule).
   */
  async function record(identity, body, { requestId = null } = {}) {
    const { tenant, role, user } = identity;
    const payload = precheck(identity, body);
    const type = body.type;
    const perm = domain.permForAction(type); const administrative = Boolean(perm && domain.ELEVATED_PERMS.includes(perm));
    if (administrative) await requireAdminPermission(identity, perm, { action: type, requestId });
    const ref = sessionRef(identity);
    const requestSha = sha256(domain.canonical({ type, payload, user, role }));
    const limits = domain.WORKSPACE_LIMITS;
    // Load the dataset before taking the lock, so a cold instance does not hold others up.
    const warm = await dataset.state(tenant);
    if (body.dryRun) return { status: 200, body: { ok: true, dryRun: true, result: await checkImport(tenant, warm.state, payload, Date.now()) } };

    // Recomputing ~31,000 hashes takes seconds: do it before taking the lock. A result up to 30 s old is reused.
    const early = type === "integrity.verify" ? { v: await dataset.verification(tenant, { maxAgeMs: 30_000 }), d: await dataset.databaseVerification(tenant) } : null;

    let committed = null;
    const out = await withTenant("actions", tenant, async (c) => {
      const h = (await c.query("SELECT * FROM lt.begin_action($1, $2)", [body.key, ref])).rows[0];
      if (h.dup_action_id) {
        if (h.dup_request !== requestSha || h.dup_session !== ref) throw new ActionRejected(409, "key_reused", "This action key was already used for something else.");
        return { status: 200, body: { ok: true, duplicate: true, id: h.dup_action_id, epoch: h.dup_epoch, seq: h.dup_seq, result: h.dup_result } };
      }
      if (body.epoch !== undefined && body.epoch !== h.epoch) throw new ActionRejected(409, "workspace_reset", "The demo workspace was reset since this page loaded. The page now shows the current records; please try again.");
      if (h.digest) { // shared synthetic workspace
        if (h.last_seq >= limits.actions || Number(h.epoch_events) >= limits.events) throw new ActionRejected(429, "workspace_full", FULL);
        if (h.session_actions >= limits.perSession) throw new ActionRejected(429, "session_limit", "This session has reached its limit of recorded actions.");
      }
      const entry = await dataset.sync(tenant, headFrom(h),
        async (epoch, after) => (await c.query("SELECT seq, action_id, type, actor_user, actor_role, floor(extract(epoch FROM at) * 1000)::float8 AS at_ms, payload FROM lt.actions WHERE epoch = $1 AND seq > $2 ORDER BY seq", [epoch, after])).rows.map(domain.actionFromRow));
      const seq = h.last_seq + 1; const at = Number(h.at_ms);
      const stored = domain.normalizePayload(await prepare(tenant, entry, type, payload, at, early, {
        ref, isDemo: identity.isDemo === true,
        proposedBy: async (id) => (await c.query("SELECT session_ref, is_demo FROM lt.actions WHERE epoch = $1 AND action_id = $2 AND type = 'decision.review'", [h.epoch, id])).rows[0] ?? null,
      }));
      const action = { id: `JA-${pad(seq)}-E${h.epoch}`, seq, at, user, role, type, payload: stored };
      const applied = domain.applyServerAction(entry.state, action);
      const result = domain.normalizePayload(applied.result ?? {});
      const events = applied.events.map(({ hash: _h, prevHash: _p, chain: _c, ...e }) => e);
      const rows = (await c.query("SELECT * FROM lt.record_action($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb)",
        [body.key, requestSha, h.epoch, seq, action.id, type, user, role, ref, identity.isDemo === true, at, JSON.stringify(stored), JSON.stringify(result), JSON.stringify(events)])).rows;
      if (administrative) await recordAdminAudit(c, identity, { action: type, target: action.id, detail: { ledgerSeq: Number(rows[0].ledger_seq) }, requestId });
      committed = { ...entry, seq, state: applied.state };
      return { status: 201, body: { ok: true, id: action.id, epoch: h.epoch, seq, at, result, ledger: rows.slice(0, 20).map((r) => ({ eventId: r.event_id, seq: Number(r.ledger_seq), hash: r.hash })), events: rows.length } };
    });
    if (committed) { dataset.remember(tenant, committed); noteLedgerWrite(tenant); } // after COMMIT only: then sign, archive and timestamp in the background
    return out;
  }

  return { record, precheck };
}

/**
 * Nightly reset of the shared synthetic workspaces: starts a new epoch for every tenant with recorded actions.
 * Nothing is deleted. Call it once a day from a scheduled job; tenants without a synthetic dataset are refused by the database.
 */
export async function resetDemoWorkspaces({ tenants, actor = "cron", reason = "nightly demo reset", withTenant = realWithTenant }) {
  const out = [];
  for (const tenant of tenants) {
    const epoch = await withTenant("actions", tenant, async (c) => {
      const h = (await c.query("SELECT digest, last_seq FROM lt.workspace_head()")).rows[0];
      return h.digest ? (await c.query("SELECT lt.start_workspace_epoch($1, $2) AS epoch", [reason, actor])).rows[0].epoch : null;
    });
    if (epoch != null) noteLedgerWrite(tenant); // the reset is an event in the ledger
    out.push({ tenant, reset: epoch != null, epoch: epoch ?? undefined });
  }
  return out;
}

/** Maps a failure to an HTTP answer. Unknown errors return null (the endpoint logs them and answers 500). */
export function actionFailure(e, domain) {
  if (e instanceof HttpError) return { status: e.status, body: { error: e.code, message: e.message } };
  if (e instanceof ActionRejected) return { status: e.status, body: { error: e.code, message: e.message, ...(e.extra ?? {}) } };
  if (e instanceof domain.ActionError) return { status: 422, body: { error: "rule_not_met", message: e.message } };
  if (e instanceof DatasetError) return { status: e.status, body: { error: e.code, message: e.message } };
  if (e?.code === "54000") return { status: 429, body: { error: "workspace_full", message: FULL } };            // program_limit_exceeded
  if (e?.code === "40001" || e?.code === "23505" || e?.code === "57014") return { status: 503, body: { error: "try_again", message: "The workspace is busy. Try again." } };
  return null;
}
