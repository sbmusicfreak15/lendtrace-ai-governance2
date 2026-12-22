// Maps Encompass evidence to LendTrace events (schema lendtrace.event.v1).
// Principles carried over from the app:
//  - The automated recommendation (AUS) and the human decision are separate events.
//  - Missing evidence is reported as a gap and never filled in or inferred.
//  - Identifiers are pseudonymized; free text (condition titles, comments) is never stored.
//  - Event ids are derived from the loan and the facts, so refetching an unchanged loan is idempotent and a changed
//    fact (e.g. a revised decision) is appended as a new event rather than overwriting the old one.
import { createHash } from "node:crypto";
import { KNOWN_SYSTEMS, validateEvent } from "../../shared/eventSchema.js";
import { FIELD_MAP } from "./fields.js";

export const AUS_SYSTEMS = Object.freeze({ DU: "AUS-DU", LPA: "AUS-LPA" });
const KNOWN = { ...KNOWN_SYSTEMS, [AUS_SYSTEMS.DU]: [], [AUS_SYSTEMS.LPA]: [] };

// HMDA action-taken codes (Regulation C) -> LendTrace final decision. Codes 5 and 6 have no LendTrace equivalent.
const ACTION_TAKEN = { 1: "approved", 2: "approved", 3: "declined", 4: "withdrawn", 7: "declined", 8: "approved" };
const ACTION_LABEL = { 1: "Loan originated", 2: "Approved, not accepted", 3: "Application denied", 4: "Withdrawn", 5: "File closed for incompleteness", 6: "Purchased loan", 7: "Preapproval request denied", 8: "Preapproval approved, not accepted" };

export function normalizeAus(result) {
  if (!result) return null;
  if (/^(approve|accept)/i.test(result)) return "approve";
  if (/^(refer|caution)/i.test(result)) return "refer";
  if (/ineligible|out of scope/i.test(result)) return "ineligible";
  return "other";
}

const dateOrNull = (v) => {
  if (!v) return null;
  const s = /^\d{4}-\d{2}-\d{2}$/.test(v) ? v + "T12:00:00Z" : v;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const short = (o) => createHash("sha256").update(JSON.stringify(o)).digest("hex").slice(0, 16);
// Every stored fact belongs in the event id, or a later correction to it would be dropped as a duplicate.
const given = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));
const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));

export function mapLoanEvidence(evidence, ctx) {
  const { fields, milestones, conditions } = evidence;
  const f = (k) => fields[FIELD_MAP[k].id] ?? null;
  const gaps = [];
  const gap = (field, message) => gaps.push({ field, message });
  const events = [];
  const base = { sourceSystem: "Encompass", department: "Mortgage Lending", loanId: ctx.subjectRef };

  const add = (type, facts, extra) => {
    const eventId = `enc:${ctx.subjectRef}:${type}:${short(facts)}`;
    const raw = { ...base, eventId, eventType: type, sourceRecordId: eventId, ...extra };
    const v = validateEvent(raw, { knownSystems: KNOWN, now: ctx.now });
    if (!v.ok) { gap(type, "Could not form a valid event: " + v.errors.map((e) => e.field).join(", ")); return; }
    events.push({ eventId, eventType: type, occurredAt: new Date(v.event.at).toISOString(), source: "encompass", subjectRef: ctx.subjectRef,
      payload: { ...v.event, schema: "lendtrace.event.v1", receipt: ctx.receiptEventId, mapping: "encompass-v1" } });
  };

  // Decision maker: the underwriting milestone's associate, pseudonymized.
  const uwMilestone = milestones.find((m) => /underwrit|approval/i.test(m.name || "") || /underwrit/i.test(m.roleName || ""));
  const decisionMaker = uwMilestone?.doneIndicator && uwMilestone.userId ? ctx.pseudonymizeUser(uwMilestone.userId) : null;

  // 1. Application received
  const appAt = dateOrNull(f("applicationDate"));
  if (appAt) add("application_received", { appAt, ...given({ loanProduct: f("loanProduct") }) }, { occurredAt: appAt, actor: "encompass", actorRole: "system", summary: `Application received (${f("loanProduct") ?? "product not provided"})` });
  else gap("applicationDate", "Application date not provided by Encompass");

  // 2. Automated recommendation (AUS) — a machine recommendation, kept separate from the human decision
  const ausSys = f("ausSystem"); const ausResult = f("ausRecommendation"); const ausAt = dateOrNull(f("ausRunAt"));
  const ausNorm = normalizeAus(ausResult);
  if (ausSys && ausResult && ausAt && AUS_SYSTEMS[ausSys]) {
    add("automated_recommendation", { ausSys, ausResult, ausAt, ...given({ ausVersion: f("ausVersion") }) }, {
      occurredAt: ausAt, actor: AUS_SYSTEMS[ausSys], actorRole: "automated_system", systemId: AUS_SYSTEMS[ausSys],
      modelVersion: f("ausVersion") ?? undefined, recommendation: ausResult,
      summary: `${ausSys} recommendation: ${ausResult}`,
    });
    if (!f("ausVersion")) gap("ausVersion", "AUS version not provided; the recommendation is recorded without a version");
  } else {
    if (!ausSys || !ausResult) gap("ausRecommendation", "AUS system or result not provided");
    else if (!AUS_SYSTEMS[ausSys]) gap("ausSystem", "AUS system not recognized (expected DU or LPA)");
    if (!ausAt) gap("ausRunAt", "AUS run date not provided");
  }

  // 3. Human decision
  const code = Number(f("actionTaken"));
  const finalDecision = ACTION_TAKEN[code] ?? null;
  const decidedAt = dateOrNull(f("actionDate")) ?? uwMilestone?.completedAt ?? null;
  const reasons = f("denialReasons") ? String(f("denialReasons")).split(/[;|,]/).map((s) => s.trim()).filter(Boolean).slice(0, 10) : undefined;
  if (!f("actionTaken")) gap("actionTaken", "Action taken not provided; no decision recorded");
  else if (!finalDecision) gap("actionTaken", `Action taken "${ACTION_LABEL[code] ?? "unknown code"}" has no LendTrace decision equivalent; not recorded as a decision`);
  if (!decisionMaker) gap("decisionMaker", "Underwriting decision maker not identifiable from milestones");
  if (!f("policyVersion")) gap("policyVersion", "Credit policy version not provided");
  if (finalDecision && decidedAt) {
    add("final_decision", { finalDecision, code, decidedAt, decisionMaker, reasons, ...given({ policyVersion: f("policyVersion") }) }, {
      occurredAt: decidedAt, actor: decisionMaker ?? "unidentified", actorRole: "underwriter", finalDecision,
      reasonCodes: reasons, policyVersion: f("policyVersion") ?? undefined,
      summary: `Final decision: ${finalDecision} (${ACTION_LABEL[code]})${decisionMaker ? "" : " — decision maker not identified"}`,
    });
  } else if (finalDecision && !decidedAt) gap("actionDate", "Decision date not provided");

  // 4. Human decision diverging from the automated recommendation
  if (finalDecision && decidedAt && ausNorm) {
    const diverged = (ausNorm === "approve" && finalDecision === "declined") || ((ausNorm === "refer" || ausNorm === "ineligible") && finalDecision === "approved");
    if (diverged) {
      add("human_override", { ausNorm, finalDecision, decidedAt, ...given({ ausResult, decisionMaker }) }, {
        occurredAt: decidedAt, actor: decisionMaker ?? "unidentified", actorRole: "underwriter",
        recommendation: ausResult, finalDecision,
        summary: ausNorm === "approve" ? `Declined despite AUS ${ausResult}` : `Approved after AUS ${ausResult} (manual underwriting)`,
      });
    }
  }

  // 5. Underwriting conditions — counts only (titles can contain borrower details and are discarded)
  if (conditions.length) {
    const byStatus = {}; const byCategory = {};
    for (const c of conditions) { byStatus[c.status] = (byStatus[c.status] ?? 0) + 1; byCategory[c.category] = (byCategory[c.category] ?? 0) + 1; }
    const dated = conditions.map((c) => c.statusDate).filter(Boolean).sort().at(-1) ?? decidedAt;
    const at = dated ?? ctx.eventTime;
    // The fetch time and the order Encompass lists conditions in are not facts about the loan, so they stay out of the id.
    add("human_review", { byStatus: sorted(byStatus), byCategory: sorted(byCategory), at: dated }, {
      occurredAt: at, actor: decisionMaker ?? "unidentified", actorRole: "underwriter",
      summary: `Underwriting conditions: ${conditions.length} (${Object.entries(byStatus).map(([k, v]) => `${v} ${k.toLowerCase()}`).join(", ")}); by category ${Object.entries(byCategory).map(([k, v]) => `${k} ${v}`).join(", ")}`,
    });
  }

  // 6. Adverse action notice — only if a sent date exists; otherwise a visible gap. Timing is reported, not judged.
  if (finalDecision === "declined") {
    const sentAt = dateOrNull(f("adverseNoticeSentAt"));
    if (sentAt) {
      const days = decidedAt ? Math.round((Date.parse(sentAt) - Date.parse(decidedAt)) / 86_400_000) : null;
      add("adverse_action_notice", { sentAt, days, ...given({ reasons }) }, {
        occurredAt: sentAt, actor: "encompass", actorRole: "system", reasonCodes: reasons,
        summary: `Adverse action notice sent${days != null ? ` ${days} day(s) after the decision` : ""}`,
      });
    } else gap("adverseNoticeSentAt", "Declined application has no adverse action notice date in Encompass");
  }

  return { events, gaps };
}

// LendTrace event fields Encompass cannot supply through this connector (documented in docs/ENCOMPASS.md).
export const NOT_SUPPLIED = Object.freeze([
  "AI model executions outside the AUS (vendor models are recorded by their own feeds)",
  "Model confidence values (AUS results are categorical; LendTrace never invents a score)",
  "Reviewer free-text rationale (not requested, to minimize personal data)",
  "Protected-class monitoring data (not requested by this connector)",
]);
