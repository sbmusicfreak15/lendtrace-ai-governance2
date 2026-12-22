// Access reviews and removing or restoring a person's access. Runs as lt_auth inside the caller's tenant.
//
// Removal takes effect at once: the person's sessions end in the same transaction, and a database trigger refuses any
// new one until someone restores access. For people who sign in with a passkey, open invitations are cancelled too and
// their passkeys do nothing while access is removed. It works in LendTrace only. The identity provider still decides who belongs to
// which group, so the person must also be taken out of the group there; the page and the record say so.
//
// A review is compared with who has access now before it can be completed (017_access_review_drift.sql). Every difference
// becomes a new entry with its own decision; the entry it replaces, and any decision on it, stay on record.
//
// Demo visitors get the synthetic staff list, and everything they do applies to their own visit only.
import { createHash } from "node:crypto";
import { withTenant } from "../db.js";
import { HttpError } from "../http.js";
import { decryptField, encryptField } from "../keys.js";
import { raiseAlert, recoverAlert } from "../ops/alerts.js";
import { oidcSettings } from "../oidc.js";
import { recordAdminAudit, revokeSession } from "../session.js";
import * as domain from "../generated/domain.mjs";

export const REVIEW_EVERY_DAYS = 92;
export const NOTE = Object.freeze({ min: 5, max: 500 });
const aad = (tenant, what) => `${tenant}|access|${what}`;
const visit = (s) => (s.isDemo ? s.familyId : null);
const open = (tenant, what, enc) => { try { return decryptField(enc, aad(tenant, what)); } catch { return "(could not be decrypted)"; } };
export const periodOf = (d) => `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`;

export function noteFrom(v) {
  const note = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (note.length < NOTE.min || note.length > NOTE.max) throw new HttpError(400, "note_required", `Write a note of ${NOTE.min} to ${NOTE.max} characters. It is kept with the decision.`);
  return note;
}

// Rules the database enforces, in words. Codes are raised in 008_signin_monitoring.sql.
const REFUSALS = {
  LT001: [403, "access_removed", "This person's access to LendTrace was removed. Someone who reviews access can restore it."],
  LT002: [409, "review_open", "A review is already open. Complete it before starting another."],
  LT003: [409, "review_complete", "This review is complete and can no longer be changed."],
  LT004: [404, "not_found", "No such entry in this review."],
  LT005: [403, "own_access", "You cannot decide on your own access. Another reviewer has to."],
  LT007: [409, "access_changed", "Someone's access changed since this review was last updated. Update the list and decide on the changes."],
  LT008: [409, "entry_replaced", "This entry was replaced or needs no decision. Reload the review."],
  LT006: [409, "undecided_entries", "Every person needs a decision before the review can be completed."],
};
export function asRefusal(e) {
  if (e?.code === "23505" && e?.table === "access_review_decisions") return new HttpError(409, "already_decided", "This person already has a decision in this review.");
  const r = REFUSALS[e?.code]; return r ? new HttpError(...r) : e;
}
const inTenant = (s, fn) => withTenant("auth", s.tenant, fn).catch((e) => { throw asRefusal(e); });

// ---------------------------------------------------------------- who has access

/** The people a review covers. The definition is lt.access_people() in the database. Demo: the synthetic staff list. */
async function people(c, s) {
  let list;
  if (s.isDemo) {
    const at = new Map((await c.query("SELECT user_id, min(created_at) AS first, max(created_at) AS last FROM lt.auth_sessions WHERE is_demo AND family_id = $1 GROUP BY user_id", [s.familyId])).rows.map((p) => [p.user_id, p]));
    const removed = new Set((await c.query("SELECT u FROM unnest($1::text[]) AS u WHERE lt.access_removed(u, true, $2)", [domain.EMPLOYEES.map((e) => e.id), s.familyId])).rows.map((x) => x.u));
    list = domain.EMPLOYEES.map((e) => ({ user: e.id, name: e.name, role: e.role, first: at.get(e.id)?.first ?? null, last: at.get(e.id)?.last ?? null, removed: removed.has(e.id) }));
  } else {
    list = (await c.query("SELECT * FROM lt.access_people()")).rows.map((p) => ({ user: p.user_id, name: p.user_name, role: p.role, first: p.first_seen_at, last: p.last_signin_at, ...(p.passkeys ? { passkeys: p.passkeys } : {}), removed: p.removed }));
  }
  return list.sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
}
function roleSources(s) {
  if (s.isDemo) return [];
  const o = oidcSettings();
  return o.configured ? [...o.groupMap].filter(([, v]) => v.tenant === s.tenant).map(([group, v]) => ({ group, role: v.role })) : [];
}

async function changeAccess(c, s, { user, name, role, action, note, reviewId = null, requestId }) {
  if (user === s.user) throw new HttpError(403, "own_access", "You cannot change your own access. Another reviewer has to.");
  await c.query("SELECT lt.lock_person($1)", [user]);
  const removed = (await c.query("SELECT lt.access_removed($1, $2, $3) AS r", [user, s.isDemo, visit(s)])).rows[0].r;
  if (removed === (action === "removed")) return { changed: false, sessionsEnded: 0 };
  await c.query(`INSERT INTO lt.access_changes (tenant_id, is_demo, family_id, user_id, user_name, role, action, note_enc, by_id, by_name, by_role, review_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [s.tenant, s.isDemo, visit(s), user, name, role, action, encryptField(note, aad(s.tenant, "change")), s.user, s.userName, s.role, reviewId]);
  let ended = 0;
  if (action === "removed") {
    const live = (await c.query("SELECT id FROM lt.auth_sessions WHERE user_id = $1 AND is_demo = $2 AND ($3::uuid IS NULL OR family_id = $3) AND revoked_at IS NULL", [user, s.isDemo, visit(s)])).rows;
    for (const x of live) if (await revokeSession(c, x.id, "revoked_by_admin")) ended++;
    // Links made for them, and links they made for others.
    if (!s.isDemo) await c.query("UPDATE lt.passkey_invitations SET cancelled_at = now() WHERE (user_id = $1 OR created_by = $1) AND used_at IS NULL AND cancelled_at IS NULL", [user]);
  }
  await recordAdminAudit(c, s, { action: action === "removed" ? "access.remove" : "access.restore", target: user, reason: note, detail: { role, sessionsEnded: ended, ...(reviewId ? { reviewId } : {}) }, requestId });
  return { changed: true, sessionsEnded: ended };
}

/** Outside a review: someone leaves today, or access was removed by mistake. */
export async function setAccess(s, { user, action, note, requestId }) {
  return inTenant(s, async (c) => {
    const p = (await people(c, s)).find((x) => x.user === user);
    if (!p) throw new HttpError(404, "not_found", "No such person at this institution.");
    return changeAccess(c, s, { user: p.user, name: p.name, role: p.role, action, note, requestId });
  });
}

// ---------------------------------------------------------------- reviews

export async function startReview(s, { requestId }) {
  return inTenant(s, async (c) => {
    const list = (await people(c, s)).filter((p) => !p.removed);
    if (!list.length) throw new HttpError(409, "nobody_to_review", "Nobody has signed in or been invited yet, so there is nothing to review.");
    const { id } = (await c.query(`INSERT INTO lt.access_reviews (tenant_id, is_demo, family_id, period, role_sources, started_by, started_name, started_role) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [s.tenant, s.isDemo, visit(s), periodOf(new Date()), JSON.stringify(roleSources(s)), s.user, s.userName, s.role])).rows[0];
    for (const p of list) await c.query("INSERT INTO lt.access_review_entries (tenant_id, review_id, user_id, user_name, role, first_seen_at, last_signin_at, passkeys) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [s.tenant, id, p.user, p.name, p.role, p.first, p.last, p.passkeys ? JSON.stringify(p.passkeys) : null]);
    await recordAdminAudit(c, s, { action: "access_review.start", target: id, detail: { people: list.length }, requestId });
    return { id, people: list.length };
  });
}

async function readReview(c, s, id) {
  const r = (await c.query("SELECT * FROM lt.access_reviews WHERE id = $1 AND is_demo = $2 AND family_id IS NOT DISTINCT FROM $3", [id, s.isDemo, visit(s)])).rows[0];
  if (!r) throw new HttpError(404, "not_found", "No such review at this institution.");
  const entries = (await c.query(`SELECT e.*, d.decision, d.note_enc, d.by_id, d.by_name, d.by_role, d.at AS decided_at FROM lt.access_review_entries e LEFT JOIN lt.access_review_decisions d ON d.entry_id = e.id WHERE e.review_id = $1 ORDER BY e.id`, [id])).rows;
  const done = (await c.query("SELECT * FROM lt.access_review_completions WHERE review_id = $1", [id])).rows[0] ?? null;
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  const review = {
    id: r.id, tenant: r.tenant_id, isDemo: r.is_demo, period: r.period, startedAt: iso(r.started_at), dueAt: iso(r.due_at), startedBy: { user: r.started_by, name: r.started_name, role: r.started_role }, roleSources: r.role_sources,
    entries: entries.map((e) => ({ entryId: Number(e.id), user: e.user_id, name: e.user_name, role: e.role, firstSeenAt: iso(e.first_seen_at), lastSignInAt: iso(e.last_signin_at),
      ...(e.passkeys ? { passkeys: e.passkeys } : {}), ...(e.change ? { change: e.change, revision: e.revision, addedAt: iso(e.added_at) } : {}), // left out otherwise, so earlier reviews keep their fingerprint
      decision: e.decision ? { decision: e.decision, note: open(r.tenant_id, "decision", e.note_enc), by: { user: e.by_id, name: e.by_name, role: e.by_role }, at: iso(e.decided_at) } : null })),
  };
  const digest = digestOf(review);
  // Everything below is worked out, not recorded, so it is outside the fingerprint.
  const latest = new Map(review.entries.map((e) => [e.user, e.entryId])); // entries are in order, so the last one wins
  const before = new Map();
  for (const e of review.entries) { const was = before.get(e.user); if (e.change === "role_changed" && was) e.wasRole = was; e.current = latest.get(e.user) === e.entryId; before.set(e.user, e.role); }
  return { ...review, completed: done ? { at: iso(done.at), by: { user: done.by_id, name: done.by_name, role: done.by_role }, contentSha256: done.content_sha256, matches: done.content_sha256 === digest, compared: done.compared } : null, digest };
}
const digestOf = (review) => createHash("sha256").update(domain.canonical(review)).digest("hex");

/** An open review also carries what has changed since the list was last updated. Reading does not update it. */
export async function getReview(s, id) {
  return inTenant(s, async (c) => {
    const { digest: _d, ...review } = await readReview(c, s, id);
    const pending = review.completed ? [] : (await c.query("SELECT user_id, user_name, role, change, was_role FROM lt.access_review_drift($1)", [id])).rows;
    return { ...review, pending: pending.map((p) => ({ user: p.user_id, name: p.user_name, role: p.role, change: p.change, ...(p.change === "role_changed" ? { wasRole: p.was_role } : {}) })) };
  });
}

const lockReview = (c, id) => c.query("SELECT pg_advisory_xact_lock(hashtextextended('lt.review:' || $1, 0))", [id]);
/** Adds an entry for every difference from the present. Returns how many, and the people concerned. */
async function addChanges(c, s, reviewId, requestId) {
  const added = (await c.query(`INSERT INTO lt.access_review_entries (tenant_id, review_id, user_id, user_name, role, first_seen_at, last_signin_at, passkeys, revision, change)
    SELECT $2, $1, d.user_id, d.user_name, d.role, d.first_seen_at, d.last_signin_at, d.passkeys, d.revision, d.change FROM lt.access_review_drift($1) d RETURNING user_id, change`, [reviewId, s.tenant])).rows;
  if (added.length) await recordAdminAudit(c, s, { action: "access_review.update", target: reviewId, detail: { changes: added.length, kinds: [...new Set(added.map((a) => a.change))].sort() }, requestId });
  return added;
}
const changedMessage = (n) => `Access changed since this review was last updated: ${n === 1 ? "1 change was" : `${n} changes were`} added to the list. Decide on what is new, then complete the review.`;

/** Brings the list up to date without completing. */
export async function updateReview(s, { reviewId, requestId }) {
  return inTenant(s, async (c) => {
    await lockReview(c, reviewId);
    if ((await readReview(c, s, reviewId)).completed) throw new HttpError(...REFUSALS.LT003);
    return { added: (await addChanges(c, s, reviewId, requestId)).length };
  });
}

export async function decide(s, { reviewId, entryId, decision, note, requestId }) {
  const out = await inTenant(s, async (c) => {
    await lockReview(c, reviewId);
    const review = await readReview(c, s, reviewId);
    const e = review.entries.find((x) => x.entryId === entryId);
    if (!e) throw new HttpError(404, "not_found", "No such entry in this review.");
    // The page may show a role this person no longer has. Then nothing is decided: the list is updated (and kept), and
    // the reviewer is asked again with the present facts.
    const stale = !review.completed && !e.decision && (await c.query("SELECT 1 FROM lt.access_review_drift($1) d WHERE d.user_id = $2", [reviewId, e.user])).rowCount > 0;
    if (stale) return { stale: (await addChanges(c, s, reviewId, requestId)).length };
    await c.query("INSERT INTO lt.access_review_decisions (entry_id, tenant_id, review_id, decision, note_enc, by_id, by_name, by_role) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [entryId, s.tenant, reviewId, decision, encryptField(note, aad(s.tenant, "decision")), s.user, s.userName, s.role]);
    if (decision === "removed") return changeAccess(c, s, { user: e.user, name: e.name, role: e.role, action: "removed", note, reviewId, requestId });
    return { changed: false, sessionsEnded: 0 };
  });
  if (out.stale) throw new HttpError(409, "access_changed", `${changedMessage(out.stale)} This decision was not saved, because the person's access is different now.`);
  return out;
}

export async function completeReview(s, { reviewId, requestId }) {
  const out = await inTenant(s, async (c) => {
    // The guard's lock, taken first: a decision still being saved is either in the digest or refused.
    await lockReview(c, reviewId);
    const review = await readReview(c, s, reviewId);
    // Added entries are kept, so this returns instead of throwing. The database compares again, under a lock.
    const added = review.completed ? [] : await addChanges(c, s, reviewId, requestId);
    if (added.some((a) => a.change !== "access_ended")) return { added: added.length };
    if (added.length) return completeWith(c, s, await readReview(c, s, reviewId), requestId);
    return completeWith(c, s, review, requestId);
  });
  if (out.added) throw new HttpError(409, "access_changed", changedMessage(out.added));
  return out;
}
async function completeWith(c, s, review, requestId) {
  const reviewId = review.id;
  await c.query("INSERT INTO lt.access_review_completions (review_id, tenant_id, by_id, by_name, by_role, content_sha256) VALUES ($1,$2,$3,$4,$5,$6)", [reviewId, s.tenant, s.user, s.userName, s.role, review.digest]);
  const now = review.entries.filter((e) => e.current); const removed = now.filter((e) => e.decision?.decision === "removed").length;
  await recordAdminAudit(c, s, { action: "access_review.complete", target: reviewId, detail: { people: now.length, removed, contentSha256: review.digest }, requestId });
  return { people: now.length, removed, contentSha256: review.digest };
}

export async function accessOverview(s) {
  return inTenant(s, async (c) => {
    const reviews = (await c.query(`SELECT r.id, r.period, r.started_at, r.due_at, r.started_name, c.at AS completed_at, c.by_name AS completed_by,
        n.people, n.decided, n.removed
      FROM lt.access_reviews r LEFT JOIN lt.access_review_completions c ON c.review_id = r.id
      CROSS JOIN LATERAL (SELECT count(*)::int AS people, count(*) FILTER (WHERE x.decision IS NOT NULL OR x.change = 'access_ended')::int AS decided, count(*) FILTER (WHERE x.decision = 'removed')::int AS removed
        FROM (SELECT DISTINCT ON (e.user_id) e.change, d.decision FROM lt.access_review_entries e LEFT JOIN lt.access_review_decisions d ON d.entry_id = e.id WHERE e.review_id = r.id ORDER BY e.user_id, e.revision DESC) x) n
      WHERE r.is_demo = $1 AND r.family_id IS NOT DISTINCT FROM $2 ORDER BY r.started_at DESC LIMIT 40`, [s.isDemo, visit(s)])).rows;
    const changes = (await c.query("SELECT id, at, user_id, user_name, role, action, note_enc, by_name, review_id FROM lt.access_changes WHERE is_demo = $1 AND family_id IS NOT DISTINCT FROM $2 ORDER BY id DESC LIMIT 100", [s.isDemo, visit(s)])).rows;
    return {
      demoScope: s.isDemo, everyDays: REVIEW_EVERY_DAYS, due: s.isDemo ? null : await dueState(c),
      people: await people(c, s),
      reviews: reviews.map((r) => ({ id: r.id, period: r.period, startedAt: r.started_at, dueAt: r.due_at, startedBy: r.started_name, completedAt: r.completed_at, completedBy: r.completed_by, people: r.people, decided: r.decided, removed: r.removed })),
      changes: changes.map((x) => ({ id: Number(x.id), at: x.at, user: x.user_id, name: x.user_name, role: x.role, action: x.action, note: open(s.tenant, "change", x.note_enc), by: x.by_name, inReview: Boolean(x.review_id) })),
    };
  });
}

// ---------------------------------------------------------------- reminder

/** Due 92 days after the last completed review, or after the first person was seen. Demo reviews do not count. */
async function dueState(c) {
  const r = (await c.query(`SELECT (SELECT min(first_seen_at) FROM lt.signin_people) AS first,
      (SELECT max(c.at) FROM lt.access_review_completions c JOIN lt.access_reviews r ON r.id = c.review_id WHERE NOT r.is_demo) AS last,
      (SELECT min(r.due_at) FROM lt.access_reviews r WHERE NOT r.is_demo AND NOT EXISTS (SELECT 1 FROM lt.access_review_completions c WHERE c.review_id = r.id)) AS open_due, now() AS now`)).rows[0];
  if (!r.first) return { state: "nobody", dueAt: null };
  const next = new Date(new Date(r.last ?? r.first).getTime() + REVIEW_EVERY_DAYS * 86_400_000);
  const dueAt = r.open_due ? new Date(Math.max(new Date(r.open_due), next)) : next; // an open review has its own 14 days
  return { state: dueAt < r.now ? "overdue" : r.open_due ? "open" : "scheduled", dueAt: dueAt.toISOString() };
}
export async function remindAccessReview(tenant) {
  const due = await withTenant("auth", tenant, dueState);
  if (due.state === "overdue") await raiseAlert({ tenant, kind: "access_review_due", key: "access-review", severity: "warning", title: "Access review is overdue", detail: `An access review is expected every ${REVIEW_EVERY_DAYS} days. Start or complete it in Administration, Access reviews.` });
  else await recoverAlert({ tenant, key: "access-review", note: "The review is up to date." });
  return due.state;
}
