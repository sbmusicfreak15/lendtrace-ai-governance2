// LendTrace demo data store.
// Base data = deterministic synthetic dataset regenerated on load. Every user action is appended to an
// append-only journal (persisted in this browser's localStorage) and replayed on load. Each applied action
// produces hash-chained ledger events. Historical events are never updated in place; corrections append.

import { canonical, sha256, DEMO_NOW, DAY, pad } from "../lib/core";
import { generate, policyVersionFor, evaluatePolicy } from "./generate";
import { AI_SYSTEMS, VENDORS, POLICY_VERSIONS_SEED, INTEGRATIONS_SEED, EMPLOYEES, empById, REASON_CODES, productDept } from "./reference";
import { can, type Perm } from "./permissions";
import type {
  AANotice, AAReview, AIEvent, AISystem, ActivityLog, Alert, Complaint, EventType, ExamPackage, FindingClass, ImportBatch, Incident,
  IntegrationSource, Loan, Override, PolicyVersion, Provenance, RoleId, Thresholds, Vendor,
} from "./types";

export interface JournalAction { id: string; at: number; user: string; role: RoleId; type: string; payload: any }

export interface State {
  inst: string; version: number;
  loans: Loan[]; loanById: Map<string, Loan>;
  overrides: Override[]; notices: AANotice[]; events: AIEvent[]; eventsByLoan: Map<string, AIEvent[]>; eventById: Map<string, AIEvent>;
  alerts: Alert[]; complaints: Complaint[]; incidents: Incident[]; examPackages: ExamPackage[]; importBatches: ImportBatch[]; activity: ActivityLog[];
  aiSystems: AISystem[]; vendors: Vendor[]; policyVersions: PolicyVersion[]; integrations: IntegrationSource[]; aaReviews: AAReview[];
  thresholds: Thresholds; journal: JournalAction[]; dedupe: Set<string>;
  lastVerification?: VerificationResult; buildMs: number; tamperedIds: string[];
}

export interface VerificationResult { at: number; by: string; checked: number; failures: { id: string; seq: number; kind: "content_mismatch" | "broken_link"; loanId?: string }[]; ms: number; headHash: string }

export const DEFAULT_THRESHOLDS: Thresholds = { airReview: 0.8, ppReview: 0.05, minSample: 30, pValue: 0.05, overrideRateMultiple: 2.5, psiAlert: 0.2, approvalShiftPp: 0.05, overrideRateAlert: 0.15, aaNoticeDays: 30 };

const LOAN_COUNTS: Record<string, number> = { crfcu: 5000, hcb: 900 };
const storageKey = (inst: string) => `lendtrace.journal.v1.${inst}`;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

function hashOf(e: Omit<AIEvent, "hash">) {
  const { hash: _h, ...rest } = e as AIEvent;
  return sha256(e.prevHash + "|" + canonical(rest));
}

export class ActionError extends Error {}

export class Store {
  s!: State;
  private listeners = new Set<() => void>();
  private persist: boolean;
  constructor(public inst: string, opts: { persist?: boolean; journal?: JournalAction[] } = {}) {
    this.persist = opts.persist ?? true;
    this.build(opts.journal);
  }

  // ---------- build ----------
  build(journalOverride?: JournalAction[]) {
    const t0 = Date.now();
    const ds = generate(this.inst, LOAN_COUNTS[this.inst] ?? 1000);
    const raw = (ds.events as any[]).slice().sort((a, b) => a.ingestedAt - b.ingestedAt || a.at - b.at);
    const events: AIEvent[] = []; const keyToId = new Map<string, string>();
    let prev = "0".repeat(64);
    raw.forEach((r, i) => {
      const { _key, ...rest } = r;
      const seq = i + 1;
      const e = { ...rest, inst: this.inst, id: "EV-" + pad(seq, 7), seq, prevHash: prev } as AIEvent;
      e.hash = hashOf(e); prev = e.hash; events.push(e); keyToId.set(_key, e.id);
    });
    // related links (loan-level chain of custody)
    const byLoan = new Map<string, AIEvent[]>();
    for (const e of events) if (e.loanId) { let a = byLoan.get(e.loanId); if (!a) byLoan.set(e.loanId, (a = [])); a.push(e); }
    // NOTE: related references are part of hashed content, so they are computed before hashing in production;
    // here they are derived views (not stored on the record) to keep the seeded hashes stable.
    const tamperedIds: string[] = [];
    for (const t of ds.tamper) {
      const id = keyToId.get(t.key); if (!id) continue;
      const e = events[+id.slice(3) - 1]; (e as any)[t.field] = t.value; tamperedIds.push(id);
    }
    this.s = {
      inst: this.inst, version: 0, loans: ds.loans, loanById: new Map(ds.loans.map((l) => [l.id, l])),
      overrides: ds.overrides, notices: ds.notices, events, eventsByLoan: byLoan, eventById: new Map(events.map((e) => [e.id, e])),
      alerts: ds.alerts, complaints: ds.complaints, incidents: ds.incidents, examPackages: ds.examPackages, importBatches: ds.importBatches, activity: ds.activity,
      aiSystems: clone(AI_SYSTEMS), vendors: clone(VENDORS), policyVersions: clone(POLICY_VERSIONS_SEED), integrations: clone(INTEGRATIONS_SEED), aaReviews: [],
      thresholds: { ...DEFAULT_THRESHOLDS }, journal: [], dedupe: new Set(events.map((e) => `src:${e.sourceSystem}|${e.sourceRecordId}|${e.type}`)),
      buildMs: 0, tamperedIds,
    };
    if (this.inst === "hcb") this.s.aiSystems = this.s.aiSystems.filter((a) => ["AIS-001", "AIS-002", "AIS-003", "AIS-004", "AIS-005", "AIS-007", "AIS-010", "AIS-012"].includes(a.id));
    this.refreshIntegrations();
    const journal = journalOverride ?? this.load();
    for (const a of journal) {
      try { this.apply(a); this.s.journal.push(a); } catch (err) { console.warn("Skipped journal action", a.type, err); }
    }
    this.s.buildMs = Date.now() - t0;
  }

  private load(): JournalAction[] {
    if (!this.persist) return [];
    try { const raw = globalThis.localStorage?.getItem(storageKey(this.inst)); return raw ? JSON.parse(raw) : []; } catch { return []; }
  }
  private save() {
    if (!this.persist) return;
    try { globalThis.localStorage?.setItem(storageKey(this.inst), JSON.stringify(this.s.journal)); } catch (e) { console.warn("Could not persist journal", e); }
  }
  subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private emit() { this.s = { ...this.s, version: this.s.version + 1 }; this.listeners.forEach((f) => f()); }

  reset() {
    try { globalThis.localStorage?.removeItem(storageKey(this.inst)); } catch { /* ignore */ }
    this.build([]); this.emit();
  }

  // ---------- ledger ----------
  appendEvent(p: Partial<AIEvent> & { type: EventType; at: number; department: string; actor: string; actorRole: string; sourceSystem: string; sourceRecordId: string; summary: string }, ingestedAt?: number) {
    const last = this.s.events[this.s.events.length - 1];
    const seq = (last?.seq ?? 0) + 1;
    const e = { reviewStatus: "unreviewed", provenance: "lendtrace_generated", coverage: "captured", ...p, inst: this.inst, id: "EV-" + pad(seq, 7), seq, ingestedAt: ingestedAt ?? Math.max(p.at, Date.now()), prevHash: last?.hash ?? "0".repeat(64) } as AIEvent;
    e.hash = hashOf(e);
    this.s.events.push(e); this.s.eventById.set(e.id, e);
    if (e.loanId) { let a = this.s.eventsByLoan.get(e.loanId); if (!a) this.s.eventsByLoan.set(e.loanId, (a = [])); a.push(e); }
    this.s.dedupe.add(`src:${e.sourceSystem}|${e.sourceRecordId}|${e.type}`);
    return e;
  }

  verify(by: string): VerificationResult {
    const t0 = Date.now(); const failures: VerificationResult["failures"] = [];
    let prev = "0".repeat(64);
    for (const e of this.s.events) {
      if (e.prevHash !== prev) failures.push({ id: e.id, seq: e.seq, kind: "broken_link", loanId: e.loanId });
      if (hashOf(e) !== e.hash) failures.push({ id: e.id, seq: e.seq, kind: "content_mismatch", loanId: e.loanId });
      prev = e.hash;
    }
    const r = { at: Date.now(), by, checked: this.s.events.length, failures, ms: Date.now() - t0, headHash: prev };
    this.s.lastVerification = r; this.emit();
    return r;
  }
  verifyOne(e: AIEvent) { return hashOf(e) === e.hash; }

  // ---------- actions ----------
  dispatch(type: string, payload: any, actor: { user: string; role: RoleId }) {
    const perm = ACTION_PERMS[type];
    if (perm && !can(actor.role, perm)) throw new ActionError(`Your role (${actor.role.replace(/_/g, " ")}) does not have permission: ${perm.replace(/_/g, " ")}.`);
    if (type === "alert.disposition" && !(can(actor.role, "manage_fairness") || can(actor.role, "manage_incidents"))) throw new ActionError("Classifying alerts requires compliance or risk management permissions.");
    if (type === "ai.transition") {
      const approving = ["approved", "restricted", "suspended", "retired"].includes(payload?.to);
      if (approving && !can(actor.role, "approve_ai_system")) throw new ActionError("Approving or restricting AI systems requires approval authority (risk manager or executive).");
      if (!approving && !can(actor.role, "register_ai_system") && !can(actor.role, "approve_ai_system")) throw new ActionError("Submitting AI systems for review requires registration permission.");
    }
    const a: JournalAction = { id: "JA-" + pad(this.s.journal.length + 1, 5) + "-" + Date.now().toString(36), at: Date.now(), user: actor.user, role: actor.role, type, payload };
    const result = this.apply(a);
    this.s.journal.push(a); this.save(); this.emit();
    return result;
  }

  private log(a: JournalAction, action: string, target: string, detail?: string) {
    this.s.activity.unshift({ id: "ACT-" + a.id, at: a.at, user: a.user, role: a.role, action, target, detail });
  }

  private userEvent(a: JournalAction, p: Partial<AIEvent> & { summary: string; type?: EventType; sourceRecordId: string }) {
    const emp = empById(a.user);
    return this.appendEvent({ type: "user_action", at: a.at, department: emp?.department ?? "LendTrace", actor: a.user, actorRole: a.role, sourceSystem: "LendTrace application", provenance: "manually_attested", ...p } as any, a.at);
  }

  apply(a: JournalAction): any {
    const s = this.s; const p = a.payload;
    const req = (cond: any, msg: string) => { if (!cond) throw new ActionError(msg); };
    switch (a.type) {
      // ----- decisions -----
      case "decision.review": {
        const l = s.loanById.get(p.loanId); req(l, "Unknown application");
        req(l!.final === "pending", "Only applications awaiting review can be decided. Historical decisions are immutable; use a record correction instead.");
        req(p.decision === "approve" || p.decision === "decline", "Choose approve or decline");
        const isOverride = (l!.aiRec === "approve" && p.decision === "decline") || (l!.aiRec === "decline" && p.decision === "approve") || l!.aiRec === "refer";
        const emp = empById(a.user)!;
        const just = String(p.justification || "").trim();
        if (isOverride || p.decision === "decline") req(just.length >= 25 && just.split(/\s+/).length >= 5, "A documented justification of at least 25 characters (5+ words) is required for overrides and declines.");
        req(Array.isArray(p.reasons), "Reasons required");
        if (p.decision === "decline") req(p.reasons.length > 0, "Select at least one principal decline reason supported by the file.");
        const needsException = p.decision === "approve" && !l!.policyPass;
        if (needsException) req(can(a.role, "approve_exception") || p.secondApprover, "Approving outside policy requires an exception approved by a lending manager (select a secondary approver).");
        const overLimit = p.decision === "approve" && l!.amount > emp.approvalLimit;
        if (overLimit) req(p.secondApprover, `Amount exceeds your approval authority ($${emp.approvalLimit.toLocaleString()}). Select a secondary approver.`);
        if (p.secondApprover) { const sa = empById(p.secondApprover); req(sa && sa.role === "lending_manager" && sa.id !== a.user, "Secondary approver must be a different lending manager."); req(l!.amount <= sa!.approvalLimit, "Secondary approver's authority is also exceeded."); }
        const aiEv = (s.eventsByLoan.get(l!.id) || []).find((e) => e.type === "ai_model_execution");
        const final = p.decision === "approve" ? "approved" : "declined";
        if (isOverride) {
          const o: Override = { id: "OVR-" + pad(s.overrides.length + 1, 5), loanId: l!.id, at: a.at, by: a.user, byRole: a.role, from: l!.aiRec, to: p.decision, kind: (l!.aiRec === "refer" ? `refer_to_${p.decision}` : p.decision === "approve" ? "decline_to_approve" : "approve_to_decline") as Override["kind"], justification: just, authority: overLimit ? `Exceeds own authority; secondary approval by ${empById(p.secondApprover)?.name}` : `Within ${emp.name}'s authority ($${emp.approvalLimit.toLocaleString()})`, withinAuthority: true, secondApprover: p.secondApprover || undefined, evidence: (p.evidence || []).filter(Boolean), documentation: (p.evidence || []).filter(Boolean).length ? "sufficient" : "sufficient", source: "manually_attested" };
          s.overrides.push(o); l!.overrideId = o.id; l!.reviewStatus = "overridden";
          this.appendEvent({ type: "human_override", at: a.at, loanId: l!.id, department: productDept(l!.product), branch: l!.branch, actor: a.user, actorRole: a.role, sourceSystem: "LendTrace application", sourceRecordId: o.id, recommendation: l!.aiRec, finalDecision: p.decision, humanStatus: "overridden", reasonCodes: p.reasons, evidence: o.evidence, related: aiEv ? [aiEv.id] : [], provenance: "manually_attested", summary: `Human override ${l!.aiRec} → ${p.decision}: "${just}"` }, a.at);
        } else {
          l!.reviewStatus = "upheld";
          this.appendEvent({ type: "human_review", at: a.at, loanId: l!.id, department: productDept(l!.product), branch: l!.branch, actor: a.user, actorRole: a.role, sourceSystem: "LendTrace application", sourceRecordId: "HR-" + a.id, recommendation: l!.aiRec, humanStatus: "upheld", related: aiEv ? [aiEv.id] : [], provenance: "manually_attested", summary: `Human review completed — AI recommendation upheld${just ? `: "${just}"` : ""}` }, a.at);
        }
        if (needsException) {
          const approver = can(a.role, "approve_exception") ? a.user : p.secondApprover;
          l!.exception = { approvedBy: approver, at: a.at, note: just, rule: l!.checks.find((c) => !c.pass)?.rule ?? "policy" }; l!.exceptionRequested = true;
          this.appendEvent({ type: "exception_approval", at: a.at, loanId: l!.id, department: productDept(l!.product), actor: approver, actorRole: "lending_manager", sourceSystem: "LendTrace application", sourceRecordId: "EXC-" + a.id, policyVersion: l!.policyVersionId, provenance: "manually_attested", summary: `Policy exception approved (${l!.exception.rule}): ${just}` }, a.at);
        }
        l!.reviewer = a.user; l!.reviewAt = a.at; l!.final = final; l!.finalAt = a.at; l!.decidedBy = a.user;
        l!.finalReasons = p.reasons.map((c: string) => ({ code: c, text: REASON_CODES[c] ?? c }));
        l!.processingHours = +((a.at - l!.appAt) / 3600_000).toFixed(1);
        if (final === "approved") { l!.approvedAmount = l!.amount; l!.approvedTerm = l!.termMonths; }
        this.appendEvent({ type: "final_decision", at: a.at, loanId: l!.id, department: productDept(l!.product), branch: l!.branch, actor: a.user, actorRole: a.role, sourceSystem: "LendTrace application", sourceRecordId: "FD-" + a.id, recommendation: l!.aiRec, finalDecision: final, reasonCodes: p.reasons, policyVersion: l!.policyVersionId, humanStatus: l!.reviewStatus, provenance: "manually_attested", summary: `Final decision: ${final.toUpperCase()}${p.reasons.length ? " — " + p.reasons.map((c: string) => REASON_CODES[c] ?? c).join("; ") : ""}${final === "declined" ? " (adverse action notice to be issued by LOS; LendTrace does not send notices)" : ""}` }, a.at);
        this.log(a, isOverride ? "Recorded human override" : "Completed human review", l!.id, `${l!.aiRec} → ${final}`);
        return { loanId: l!.id };
      }
      case "record.correct": {
        const orig = s.eventById.get(p.eventId); req(orig, "Unknown event");
        req(String(p.reason || "").trim().length >= 20, "A correction reason of at least 20 characters is required.");
        req(p.field && p.newValue != null && String(p.newValue).trim() !== "", "Field and corrected value are required.");
        const e = this.appendEvent({ type: "record_correction", at: a.at, loanId: orig!.loanId, caseId: orig!.caseId, department: orig!.department, actor: a.user, actorRole: a.role, sourceSystem: "LendTrace application", sourceRecordId: "COR-" + a.id, corrects: orig!.id, related: [orig!.id], provenance: "manually_attested", summary: `Correction to ${orig!.id} field '${p.field}': ${JSON.stringify((orig as any)[p.field] ?? null)} → ${JSON.stringify(p.newValue)}. Reason: ${p.reason}. Original record preserved.` }, a.at);
        this.log(a, "Appended record correction", orig!.id, p.field);
        return { eventId: e.id };
      }
      // ----- complaints -----
      case "complaint.create": {
        req(String(p.allegation || "").trim().length >= 15, "Describe the allegation (15+ characters).");
        if (p.loanId) req(s.loanById.has(p.loanId), `Unknown application '${p.loanId}'`);
        const yr = new Date(a.at).getUTCFullYear();
        const n = Math.max(0, ...s.complaints.filter((c) => c.id.startsWith("CMP-" + yr)).map((c) => +c.id.slice(-4) || 0)) + 1;
        const id = `CMP-${yr}-${pad(n, 4)}`;
        const received = p.receivedAt ? Date.parse(p.receivedAt) : a.at;
        const days = p.dueDays ?? (p.source === "CFPB" ? 15 : 30);
        const c: Complaint = { id, inst: s.inst, loanId: p.loanId || undefined, source: p.source, type: p.type || "General", allegation: p.allegation, receivedAt: received, investigator: p.investigator || undefined, priority: p.priority || "medium", dueAt: received + days * DAY, stage: 1, status: "open", legalHold: false, stages: [{ stage: 1, at: a.at, by: a.user, note: "Complaint logged" }], findings: [], actions: [], notes: p.fromAlert ? [{ at: a.at, by: a.user, text: `Created from alert ${p.fromAlert}` }] : [], evidence: [] };
        if (c.investigator) { c.stage = 2; c.stages.push({ stage: 2, at: a.at, by: a.user, note: `Investigator assigned: ${empById(c.investigator)?.name}` }); }
        s.complaints.unshift(c);
        this.userEvent(a, { caseId: id, loanId: c.loanId, sourceRecordId: id, summary: `Complaint ${id} created (${c.source}): ${c.type}` });
        this.log(a, "Created complaint", id, c.source);
        return { id };
      }
      case "complaint.advance": {
        const c = s.complaints.find((x) => x.id === p.id); req(c, "Unknown complaint"); req(c!.status === "open", "Complaint is closed.");
        const next = c!.stage + 1; req(next <= 9, "Already at final stage");
        if (next === 2) req(p.investigator || c!.investigator, "Assign an investigator first.");
        if (next === 6) req(c!.findings.length > 0, "Document at least one finding before completing the Findings stage.");
        if (next === 8) req(a.user !== c!.investigator, "Independent review must be performed by someone other than the assigned investigator.");
        if (next === 9) req(String(p.outcome || "").trim().length >= 15, "Provide a closing outcome summary (15+ characters).");
        if (next === 2 && p.investigator) c!.investigator = p.investigator;
        if (next >= 3) c!.legalHold = true;
        c!.stage = next; c!.stages.push({ stage: next, at: a.at, by: a.user, note: p.note || STAGES[next - 1] });
        if (next === 9) { c!.status = "closed"; c!.closedAt = a.at; c!.outcome = p.outcome; }
        this.userEvent(a, { caseId: c!.id, loanId: c!.loanId, sourceRecordId: c!.id + "-S" + next, summary: `Complaint ${c!.id} advanced to stage ${next}: ${STAGES[next - 1]}${p.note ? ` — ${p.note}` : ""}` });
        this.log(a, "Advanced complaint", c!.id, STAGES[next - 1]);
        return {};
      }
      case "complaint.finding": {
        const c = s.complaints.find((x) => x.id === p.id); req(c, "Unknown complaint");
        req(String(p.summary || "").trim().length >= 20, "Finding summary must be at least 20 characters.");
        req(FINDING_CLASSES.includes(p.classification), "Choose a finding classification.");
        if (p.classification === "substantiated") req(c!.stage >= 4, "A finding can be substantiated only after preliminary review.");
        const f = { id: "FND-" + a.id.slice(3, 8) + pad(c!.findings.length + 1, 2), at: a.at, by: a.user, classification: p.classification as FindingClass, summary: p.summary, evidence: p.evidence || [] };
        c!.findings.push(f);
        this.appendEvent({ type: "investigation_finding", at: a.at, caseId: c!.id, loanId: c!.loanId, department: "Compliance", actor: a.user, actorRole: a.role, sourceSystem: "LendTrace application", sourceRecordId: f.id, provenance: "manually_attested", summary: `Finding on ${c!.id} (${p.classification.replace(/_/g, " ")}): ${p.summary}` }, a.at);
        this.log(a, "Documented finding", c!.id, p.classification);
        return { id: f.id };
      }
      case "complaint.action": {
        const c = s.complaints.find((x) => x.id === p.id); req(c, "Unknown complaint");
        req(String(p.action || "").trim().length >= 10, "Describe the corrective action.");
        const ca = { id: "CA-" + a.id.slice(3, 8) + pad(c!.actions.length + 1, 2), at: a.at, by: a.user, action: p.action, owner: p.owner || a.user, due: p.due ? Date.parse(p.due) : a.at + 30 * DAY, status: "planned" as const };
        c!.actions.push(ca);
        this.appendEvent({ type: "corrective_action", at: a.at, caseId: c!.id, loanId: c!.loanId, department: "Compliance", actor: a.user, actorRole: a.role, sourceSystem: "LendTrace application", sourceRecordId: ca.id, provenance: "manually_attested", summary: `Corrective action on ${c!.id}: ${p.action}` }, a.at);
        this.log(a, "Initiated corrective action", c!.id);
        return { id: ca.id };
      }
      case "complaint.actionStatus": {
        const c = s.complaints.find((x) => x.id === p.id); const ca = c?.actions.find((x) => x.id === p.actionId); req(ca, "Unknown action");
        if (p.status === "verified") req(a.user !== ca!.owner, "Verification must be performed by someone other than the action owner.");
        ca!.status = p.status;
        this.userEvent(a, { caseId: c!.id, sourceRecordId: ca!.id + "-" + p.status, summary: `Corrective action ${ca!.id} marked ${p.status}` });
        return {};
      }
      case "complaint.note": {
        const c = s.complaints.find((x) => x.id === p.id); req(c, "Unknown complaint"); req(String(p.text || "").trim(), "Note is empty");
        c!.notes.push({ at: a.at, by: a.user, text: p.text });
        this.userEvent(a, { caseId: c!.id, sourceRecordId: c!.id + "-N" + c!.notes.length, summary: `Note added to ${c!.id}` });
        return {};
      }
      case "complaint.draftResponse": {
        const c = s.complaints.find((x) => x.id === p.id); req(c, "Unknown complaint");
        c!.responseDraft = { text: p.text, at: a.at, by: a.user };
        this.userEvent(a, { caseId: c!.id, sourceRecordId: c!.id + "-DR", summary: `Evidence-grounded draft response generated for ${c!.id} (requires human approval; not sent)` });
        this.log(a, "Generated draft response", c!.id);
        return {};
      }
      case "complaint.approveResponse": {
        const c = s.complaints.find((x) => x.id === p.id); req(c?.responseDraft, "No draft to approve");
        req(a.user !== c!.responseDraft!.by, "The draft must be approved by someone other than its preparer.");
        c!.responseDraft!.approvedBy = a.user; c!.responseDraft!.approvedAt = a.at;
        this.userEvent(a, { caseId: c!.id, sourceRecordId: c!.id + "-DRA", summary: `Draft response for ${c!.id} approved by ${empById(a.user)?.name} (delivery happens outside LendTrace)` });
        return {};
      }
      // ----- alerts / fairness -----
      case "alert.disposition": {
        const al = s.alerts.find((x) => x.id === p.id); req(al, "Unknown alert");
        req(FINDING_CLASSES.includes(p.classification), "Choose a classification");
        req(String(p.note || "").trim().length >= 20, "Document the basis for this disposition (20+ characters).");
        if (p.classification === "substantiated") req(String(p.note).length >= 40, "Substantiated findings require a fuller documented basis (40+ characters) following human review.");
        if (al!.category === "fair_lending") req(can(a.role, "manage_fairness"), "Only compliance officers may classify fair lending findings.");
        al!.classification = p.classification; al!.status = p.status || al!.status; al!.disposition = p.note; al!.owner = al!.owner || a.user;
        this.userEvent(a, { caseId: al!.id, sourceRecordId: al!.id + "-D" + a.id, summary: `Alert ${al!.id} classified '${p.classification.replace(/_/g, " ")}' (${al!.status}): ${p.note}` });
        this.log(a, "Classified alert", al!.id, p.classification);
        return {};
      }
      // ----- incidents -----
      case "incident.create": {
        req(String(p.title || "").trim().length >= 8, "Title required");
        const id = "INC-" + pad(s.incidents.length + 1, 4);
        const inc: Incident = { id, inst: s.inst, type: p.type, title: p.title, severity: p.severity || "medium", owner: p.owner || a.user, discoveredAt: a.at, dueAt: a.at + ({ critical: 14, high: 30, medium: 60, low: 90 } as any)[p.severity || "medium"] * DAY, status: "detected", related: p.related || [], notes: p.note ? [{ at: a.at, by: a.user, text: p.note }] : [], remediation: [], history: [], fromAlert: p.fromAlert };
        s.incidents.unshift(inc);
        if (p.fromAlert) { const al = s.alerts.find((x) => x.id === p.fromAlert); if (al && al.status === "open") al.status = "escalated"; }
        this.userEvent(a, { caseId: id, sourceRecordId: id, summary: `Incident ${id} opened: ${p.title}${p.fromAlert ? ` (from ${p.fromAlert})` : ""}` });
        this.log(a, "Opened incident", id);
        return { id };
      }
      case "incident.transition": {
        const inc = s.incidents.find((x) => x.id === p.id); req(inc, "Unknown incident");
        const order = ["detected", "investigating", "remediating", "verification", "closed"];
        const from = inc!.status; const to = p.to;
        const ok = order.indexOf(to) === order.indexOf(from) + 1 || (from === "verification" && to === "remediating");
        req(ok, `Cannot move from ${from} to ${to}.`);
        if (to === "remediating") req(inc!.rootCause || p.rootCause, "Document a root cause before remediation.");
        if (to === "verification") req(inc!.remediation.length > 0, "Add at least one remediation action first.");
        if (to === "closed") { req(a.user !== inc!.owner, "Independent verification must be performed by someone other than the incident owner."); inc!.verification = { at: a.at, by: a.user, result: p.note || "Verified" }; }
        if (p.rootCause) inc!.rootCause = p.rootCause;
        inc!.status = to; inc!.history.push({ at: a.at, by: a.user, from, to, note: p.note || "" });
        this.userEvent(a, { caseId: inc!.id, sourceRecordId: inc!.id + "-" + to, type: to === "remediating" ? "corrective_action" : "user_action", summary: `Incident ${inc!.id}: ${from} → ${to}${p.note ? ` — ${p.note}` : ""}` });
        this.log(a, "Incident status change", inc!.id, `${from} → ${to}`);
        return {};
      }
      case "incident.remediation": {
        const inc = s.incidents.find((x) => x.id === p.id); req(inc, "Unknown incident"); req(String(p.action || "").trim().length >= 10, "Describe the remediation action");
        inc!.remediation.push({ at: a.at, by: a.user, action: p.action, status: p.done ? "done" : "planned" });
        this.userEvent(a, { caseId: inc!.id, sourceRecordId: inc!.id + "-R" + inc!.remediation.length, type: "corrective_action", summary: `Remediation on ${inc!.id}: ${p.action}` });
        return {};
      }
      case "incident.note": {
        const inc = s.incidents.find((x) => x.id === p.id); req(inc, "Unknown incident"); req(String(p.text || "").trim(), "Empty note");
        inc!.notes.push({ at: a.at, by: a.user, text: p.text }); return {};
      }
      // ----- AI inventory -----
      case "ai.register": {
        req(String(p.name || "").trim().length >= 3 && p.vendorId && p.department && p.purpose, "Name, vendor, department and purpose are required.");
        const id = "AIS-" + pad(Math.max(...s.aiSystems.map((x) => +x.id.slice(4))) + 1, 3);
        const sys: AISystem = { id, name: p.name, vendorId: p.vendorId, department: p.department, businessOwner: p.businessOwner || a.user, technicalOwner: p.technicalOwner || a.user, purpose: p.purpose, approvedUses: (p.approvedUses || "").split("\n").filter(Boolean), prohibitedUses: (p.prohibitedUses || "").split("\n").filter(Boolean), modelType: p.modelType || "Unspecified", implementedAt: a.at, risk: p.risk || "moderate", status: "draft", oversight: p.oversight || "To be defined", dataAccess: (p.dataAccess || "").split(",").map((x: string) => x.trim()).filter(Boolean), retention: p.retention || "Per record retention schedule", integration: "not_connected", explainability: p.explainability || "Not yet documented", history: [{ at: a.at, by: a.user, action: "Registered (draft)", note: "" }] };
        s.aiSystems.push(sys);
        this.userEvent(a, { systemId: id, sourceRecordId: id, summary: `AI system registered: ${p.name} (${id}) — draft` });
        this.log(a, "Registered AI system", id);
        return { id };
      }
      case "ai.transition": {
        const sys = s.aiSystems.find((x) => x.id === p.id); req(sys, "Unknown system");
        const allowed: Record<string, string[]> = { draft: ["pending_review"], pending_review: ["approved", "restricted", "draft"], approved: ["restricted", "suspended", "retired"], restricted: ["approved", "suspended", "retired"], suspended: ["approved", "retired"], retired: [] };
        req(allowed[sys!.status]?.includes(p.to), `Cannot move from ${sys!.status} to ${p.to}`);
        if (["approved", "restricted", "suspended"].includes(p.to)) req(can(a.role, "approve_ai_system"), "Approving or restricting requires approval authority (risk manager or executive).");
        if (p.to === "approved") req(String(p.note || "").trim().length >= 10, "Document the approval basis.");
        const from = sys!.status; sys!.status = p.to; sys!.history.push({ at: a.at, by: a.user, action: `${from} → ${p.to}`, note: p.note || "" });
        this.appendEvent({ type: p.to === "approved" ? "vendor_approval" : "user_action", at: a.at, systemId: sys!.id, department: sys!.department, actor: a.user, actorRole: a.role, sourceSystem: "LendTrace application", sourceRecordId: sys!.id + "-" + p.to + "-" + a.id, provenance: "manually_attested", summary: `AI system ${sys!.id} status ${from} → ${p.to}${p.note ? `: ${p.note}` : ""}` }, a.at);
        this.log(a, "AI system status change", sys!.id, `${from} → ${p.to}`);
        return {};
      }
      // ----- policies -----
      case "policy.draft": {
        const base = s.policyVersions.find((v) => v.id === p.baseVersionId); req(base, "Unknown base version");
        req(String(p.changeSummary || "").trim().length >= 10, "Change summary required");
        const existing = s.policyVersions.filter((v) => v.policyId === base!.policyId);
        const major = existing.map((v) => v.version).sort((x, y) => parseFloat(y) - parseFloat(x))[0];
        const version = p.version || (Math.round((parseFloat(major) + 0.1) * 10) / 10).toFixed(1);
        req(!existing.some((v) => v.version === version), "Version number already exists");
        const id = `${base!.policyId}-${version}`;
        const rules = { ...base!.rules }; for (const [k, v] of Object.entries(p.rules || {})) if (v !== "" && v != null) (rules as any)[k] = isNaN(+(v as any)) ? v : +(v as any);
        s.policyVersions.push({ ...base!, id, version, status: "draft", effectiveFrom: undefined, effectiveTo: undefined, approvedAt: undefined, approvedBy: undefined, changeSummary: p.changeSummary, rules, createdBy: a.user, createdAt: a.at, text: p.text || base!.text, docs: [] });
        this.userEvent(a, { policyVersion: id, sourceRecordId: id, summary: `Policy draft ${id} created: ${p.changeSummary}` });
        this.log(a, "Drafted policy version", id);
        return { id };
      }
      case "policy.submit": {
        const v = s.policyVersions.find((x) => x.id === p.id); req(v && v.status === "draft", "Only drafts can be submitted");
        v!.status = "pending_approval";
        this.userEvent(a, { policyVersion: v!.id, sourceRecordId: v!.id + "-sub", summary: `Policy ${v!.id} submitted for approval (${v!.approvalAuthority})` });
        return {};
      }
      case "policy.approve": {
        const v = s.policyVersions.find((x) => x.id === p.id); req(v && v.status === "pending_approval", "Only pending versions can be approved");
        req(a.user !== v!.createdBy, "Segregation of duties: the author of a draft cannot approve it.");
        const at = p.effectiveFrom ? Date.parse(p.effectiveFrom) : a.at;
        const cur = s.policyVersions.find((x) => x.policyId === v!.policyId && x.status === "effective");
        if (cur) { cur.status = "superseded"; cur.effectiveTo = at; }
        v!.status = "effective"; v!.effectiveFrom = at; v!.approvedBy = `${empById(a.user)?.name} (for ${v!.approvalAuthority})`; v!.approvedAt = a.at;
        this.userEvent(a, { policyVersion: v!.id, sourceRecordId: v!.id + "-pub", summary: `Policy ${v!.id} approved and published; ${cur ? cur.id + " superseded" : ""}. Historical decisions remain linked to the version in effect when made.` });
        this.log(a, "Approved & published policy", v!.id);
        return {};
      }
      case "policy.reject": {
        const v = s.policyVersions.find((x) => x.id === p.id); req(v && v.status === "pending_approval", "Only pending versions can be rejected");
        v!.status = "rejected";
        this.userEvent(a, { policyVersion: v!.id, sourceRecordId: v!.id + "-rej", summary: `Policy ${v!.id} returned/rejected: ${p.note || ""}` });
        return {};
      }
      // ----- adverse action -----
      case "aa.review": {
        const l = s.loanById.get(p.loanId); req(l, "Unknown application");
        req(["confirmed_mismatch", "no_issue", "needs_correction"].includes(p.result), "Choose a result");
        req(String(p.note || "").trim().length >= 15, "Document your review (15+ characters).");
        const r: AAReview = { loanId: l!.id, at: a.at, by: a.user, result: p.result, note: p.note, evidence: p.evidence || [], correctiveAction: p.correctiveAction || undefined };
        s.aaReviews.push(r);
        this.userEvent(a, { loanId: l!.id, sourceRecordId: "AAR-" + a.id, type: p.correctiveAction ? "corrective_action" : "user_action", summary: `Adverse action review for ${l!.id}: ${p.result.replace(/_/g, " ")} — ${p.note}${p.correctiveAction ? ` | Corrective action: ${p.correctiveAction}` : ""}` });
        this.log(a, "Reviewed adverse action notice", l!.id, p.result);
        return {};
      }
      // ----- imports / simulator -----
      case "import.batch": {
        const batch: ImportBatch = { id: "IMP-" + pad(s.importBatches.length + 1, 4), at: a.at, by: a.user, format: p.format, fileName: p.fileName, received: p.received, accepted: 0, rejected: p.errors.length ? new Set(p.errors.map((e: any) => e.row)).size : 0, duplicates: 0, errors: p.errors };
        for (const ev of p.events as any[]) {
          const key = ev.eventId ? `src:${ev.sourceSystem}|${ev.eventId}|${ev.type}` : `src:${ev.sourceSystem}|${ev.sourceRecordId}|${ev.type}`;
          if (s.dedupe.has(key) || s.dedupe.has(`src:${ev.sourceSystem}|${ev.sourceRecordId}|${ev.type}`)) { batch.duplicates++; batch.errors.push({ row: ev._row, field: "eventId", message: "Duplicate event (already in ledger)" }); continue; }
          s.dedupe.add(key);
          const { _row, eventId, ...rest } = ev;
          this.appendEvent({ ...rest, sourceRecordId: eventId || rest.sourceRecordId, provenance: p.format === "api" ? "source_system" : "imported", coverage: a.at - rest.at > DAY ? "late" : "captured", reviewStatus: "unreviewed" } as any, a.at);
          batch.accepted++;
        }
        s.importBatches.unshift(batch);
        const int = s.integrations.find((x) => x.id === "INT-CSV"); if (int) { int.lastEventAt = a.at; int.eventsToday += batch.accepted; }
        this.log(a, `Imported ${p.format.toUpperCase()} events`, batch.id, `${batch.accepted} accepted, ${batch.rejected} rejected, ${batch.duplicates} duplicates`);
        return { batch };
      }
      case "simulator.run": {
        const out = this.applySimulation(a, p);
        this.log(a, "Ran AI activity simulator", p.scenario, out.summary);
        return out;
      }
      // ----- settings / admin -----
      case "settings.thresholds": {
        for (const [k, v] of Object.entries(p)) { const n = Number(v); req(isFinite(n) && n >= 0, `Invalid value for ${k}`); (s.thresholds as any)[k] = n; }
        this.userEvent(a, { sourceRecordId: "THR-" + a.id, summary: `Monitoring thresholds updated: ${Object.entries(p).map(([k, v]) => `${k}=${v}`).join(", ")}` });
        this.log(a, "Updated monitoring thresholds", "Settings");
        return {};
      }
      case "admin.tamper": {
        const e = p.eventId ? s.eventById.get(p.eventId) : s.events.find((x) => x.type === "final_decision" && x.finalDecision === "declined" && !s.tamperedIds.includes(x.id) && x.loanId?.startsWith("LN-2026"));
        req(e, "No event to tamper with");
        (e as any).finalDecision = e!.finalDecision === "declined" ? "approved" : "declined";
        s.tamperedIds.push(e!.id);
        this.log(a, "Ran tamper simulation (out-of-band edit)", e!.id, "Simulates a direct database modification that bypasses the application");
        return { eventId: e!.id };
      }
      case "exam.share": {
        const pk = s.examPackages.find((x) => x.id === p.id); req(pk, "Unknown package"); pk!.sharedWithExaminer = !!p.shared;
        this.userEvent(a, { sourceRecordId: pk!.id + (p.shared ? "-share" : "-unshare"), summary: `Examination package ${pk!.id} ${p.shared ? "shared with" : "withdrawn from"} external examiner` });
        this.log(a, p.shared ? "Shared exam package" : "Unshared exam package", pk!.id);
        return {};
      }
      case "exam.create": {
        req(String(p.name || "").trim().length >= 5, "Name required");
        const id = "EXP-" + pad(s.examPackages.length + 1, 4);
        s.examPackages.unshift({ id, name: p.name, createdAt: a.at, createdBy: a.user, items: p.items || [], sharedWithExaminer: false, note: p.note || "" });
        this.userEvent(a, { sourceRecordId: id, summary: `Examination package ${id} created (${(p.items || []).length} items)` });
        return { id };
      }
      case "report.generated": {
        this.log(a, "Generated report", p.report, p.format);
        this.userEvent(a, { sourceRecordId: "RPT-" + a.id, summary: `Report generated: ${p.title} (${p.format.toUpperCase()})${p.filters ? ` — filters: ${p.filters}` : ""}` });
        return {};
      }
      case "vendor.update": {
        const v = s.vendors.find((x) => x.id === p.id); req(v, "Unknown vendor");
        const doc = v!.documents.find((d) => d.id === p.docId); req(doc, "Unknown document");
        req(p.expires, "Expiration date required");
        doc!.received = a.at; doc!.expires = Date.parse(p.expires); doc!.status = "current";
        if (doc!.type === "Assurance") { v!.socReport = "vendor_report_on_file"; v!.socReportDate = a.at; v!.socReportExpires = doc!.expires; }
        if (doc!.type === "Security") { v!.securityAssessment = "current"; v!.securityAssessedAt = a.at; }
        this.appendEvent({ type: "vendor_approval", at: a.at, department: "Fraud & Risk", actor: a.user, actorRole: a.role, sourceSystem: "LendTrace application", sourceRecordId: doc!.id + "-" + a.id, provenance: "manually_attested", summary: `Vendor ${v!.name}: '${doc!.name}' recorded as received (expires ${p.expires}). Document content not verified by LendTrace.` }, a.at);
        this.log(a, "Recorded vendor document", v!.id, doc!.name);
        return {};
      }
      default: throw new ActionError("Unknown action " + a.type);
    }
  }

  // ---------- simulator ----------
  private applySimulation(a: JournalAction, p: any) {
    const s = this.s; const at = a.at; const seq = s.journal.length + 1;
    const mk = (type: EventType, x: Partial<AIEvent> & { summary: string; sourceRecordId: string }) => this.appendEvent({ type, at, department: "Consumer Lending", actor: "Simulator", actorRole: "integration", sourceSystem: "AI activity simulator", provenance: "simulated", simulated: true, ...x } as any, at + 2000);
    const newLoan = (product: Loan["product"], aiRec: "approve" | "decline" | "refer", tweak: Partial<Loan> = {}) => {
      const pv = policyVersionFor(s.policyVersions, product, DEMO_NOW);
      const id = `SIM-${new Date(at).getUTCFullYear()}-${pad(seq, 4)}`;
      const sysId = product === "mortgage" || product === "heloc" ? "AIS-002" : "AIS-001";
      const mvId = sysId === "AIS-001" ? (p.modelVersion === "2.6" ? "MV-001-26" : "MV-001-25") : "MV-002-52";
      const l: Loan = { id, inst: s.inst, product, branch: p.branch || "downtown", channel: "branch", borrowerRef: "BR-SIM-" + pad(seq, 4), appAt: at - 4 * 60_000, amount: tweak.amount ?? 18000, termMonths: 48, purpose: "Simulated application", score: tweak.score ?? (aiRec === "approve" ? 735 : aiRec === "refer" ? 676 : 612), dti: tweak.dti ?? (aiRec === "approve" ? 29 : aiRec === "refer" ? 41 : 49), income: 64000, employmentYears: 4, delinq24: aiRec === "decline" ? 1 : 0, utilization: 0.4, thinFile: false, residenceYears: tweak.residenceYears ?? 5,
        mon: { cohort: "Not provided", ageBand: "Not provided", sex: "Not provided" }, aiSystemId: sysId, modelVersionId: mvId, aiAt: at - 3 * 60_000, aiRec, aiReasonCodes: aiRec === "approve" ? [{ code: "P01", text: REASON_CODES.P01 }] : [{ code: "R01", text: REASON_CODES.R01 }, { code: "R04", text: REASON_CODES.R04 }], aiScore: aiRec === "approve" ? 702 : aiRec === "refer" ? 601 : 540, aiScoreDefined: sysId === "AIS-001",
        policyVersionId: pv.id, checks: [], policyPass: true, exceptionRequested: false, reviewRequired: aiRec !== "approve", reviewStatus: "not_reviewed", reviewer: "EMP-101", final: "pending", finalAt: 0, finalReasons: [], decidedBy: "", processingHours: 0, docsRequested: 1, flags: ["simulated"], missing: [], scenario: "Simulated event (AI activity simulator)", ...tweak };
      l.checks = evaluatePolicy(pv, l); l.policyPass = l.checks.every((c) => c.pass);
      s.loans.push(l); s.loanById.set(l.id, l);
      mk("application_received", { loanId: id, sourceRecordId: id + "-APP", inputRef: `sim://${id}/application.json`, summary: `[SIMULATED] Application received: ${product} $${l.amount.toLocaleString()}` });
      if (!tweak.missing?.includes("ai_model_execution")) mk("ai_model_execution", { loanId: id, sourceRecordId: id + "-EXE", provider: sysId === "AIS-001" ? "Meridian Credit Analytics" : "Keystone Decision Systems", systemId: sysId, modelVersion: mvId === "MV-001-26" ? "2.6" : sysId === "AIS-001" ? "2.5" : "5.2", recommendation: aiRec, reasonCodes: l.aiReasonCodes.map((c) => c.code), confidence: l.aiScoreDefined ? l.aiScore : null, confidenceDefinition: l.aiScoreDefined ? "Vendor risk score 0–1000 (higher = lower risk); not a probability" : "Not provided by source system", policyVersion: pv.id, outputRef: tweak.missing?.includes("output") ? undefined : `sim://${id}/output.json`, riskFlags: tweak.missing?.includes("output") ? ["missing_output_fields"] : [], summary: `[SIMULATED] AI recommended ${aiRec.toUpperCase()}${tweak.missing?.includes("output") ? " — output missing required fields (reason codes, income)" : ""}` });
      mk("policy_evaluation", { loanId: id, sourceRecordId: id + "-PE", policyVersion: pv.id, recommendation: l.policyPass ? "within_policy" : "outside_policy", summary: `[SIMULATED] Evaluated against ${pv.id}: ${l.policyPass ? "all checks passed" : "outside policy"}` });
      return l;
    };
    let summary = ""; const created: string[] = [];
    switch (p.scenario) {
      case "ai_approve": { const l = newLoan(p.product || "auto", "approve"); l.final = "approved"; l.finalAt = at; l.decidedBy = "Automated (policy-permitted)"; l.finalReasons = []; l.approvedAmount = l.amount; mk("final_decision", { loanId: l.id, sourceRecordId: l.id + "-FD", recommendation: "approve", finalDecision: "approved", policyVersion: l.policyVersionId, summary: "[SIMULATED] Final decision: APPROVED (automated, within policy)" }); created.push(l.id); summary = `Created ${l.id} (AI approve → approved)`; break; }
      case "ai_decline": { const l = newLoan(p.product || "personal", "decline"); created.push(l.id); summary = `Created ${l.id} awaiting human review (AI decline)`; break; }
      case "human_override": {
        const l = newLoan(p.product || "auto", "approve", { reviewRequired: true });
        const o: Override = { id: "OVR-" + pad(s.overrides.length + 1, 5), loanId: l.id, at, by: p.reviewer || "EMP-102", byRole: "underwriter", from: "approve", to: "decline", kind: "approve_to_decline", justification: p.weak ? "Not comfortable with file." : "Verified two undisclosed tradelines; recalculated DTI 51% exceeds policy maximum.", authority: "Within reviewer authority", withinAuthority: true, evidence: p.weak ? [] : ["Credit supplement (simulated)"], documentation: p.weak ? "insufficient" : "sufficient", source: "simulated" };
        s.overrides.push(o); l.overrideId = o.id; l.reviewStatus = "overridden"; l.reviewer = o.by; l.reviewAt = at; l.final = "declined"; l.finalAt = at; l.decidedBy = o.by; l.finalReasons = [{ code: p.weak ? "R07" : "R01", text: REASON_CODES[p.weak ? "R07" : "R01"] }];
        if (p.weak) l.flags.push("override_insufficient_documentation");
        mk("human_override", { loanId: l.id, actor: o.by, actorRole: "underwriter", sourceRecordId: o.id, recommendation: "approve", finalDecision: "decline", humanStatus: "overridden", riskFlags: p.weak ? ["insufficient_documentation"] : [], summary: `[SIMULATED] Human override approve → decline: "${o.justification}"` });
        mk("final_decision", { loanId: l.id, actor: o.by, actorRole: "underwriter", sourceRecordId: l.id + "-FD", recommendation: "approve", finalDecision: "declined", reasonCodes: l.finalReasons.map((x) => x.code), summary: "[SIMULATED] Final decision: DECLINED" });
        created.push(l.id); summary = `Created ${l.id} with ${p.weak ? "insufficiently documented " : ""}override`;
        if (p.weak) s.alerts.unshift({ id: "ALR-S" + pad(seq, 3), inst: s.inst, at, category: "override", severity: "medium", title: `[SIMULATED] Override lacking documentation — ${l.id}`, detail: "Generated by simulator.", classification: "requires_investigation", status: "open", loanIds: [l.id], route: "/app/oversight?filter=insufficient_documentation", simulated: true });
        break;
      }
      case "policy_exception": {
        const l = newLoan(p.product || "personal", "refer", { dti: 47.5, score: 690 });
        const mgr = "EMP-201"; l.exception = { approvedBy: mgr, at, note: "Compensating factor: 18 months reserves (simulated)", rule: "maxDti" }; l.exceptionRequested = true;
        l.final = "approved"; l.finalAt = at; l.decidedBy = mgr; l.reviewStatus = "overridden"; l.reviewer = mgr; l.reviewAt = at; l.approvedAmount = l.amount;
        s.overrides.push({ id: "OVR-" + pad(s.overrides.length + 1, 5), loanId: l.id, at, by: mgr, byRole: "lending_manager", from: "refer", to: "approve", kind: "refer_to_approve", justification: "Compensating factor: 18 months reserves verified (simulated).", authority: "Lending manager exception authority", withinAuthority: true, evidence: ["Reserve verification (simulated)"], documentation: "sufficient", source: "simulated" });
        mk("exception_approval", { loanId: l.id, actor: mgr, actorRole: "lending_manager", sourceRecordId: l.id + "-EXC", policyVersion: l.policyVersionId, summary: "[SIMULATED] Policy exception approved (maxDti) with compensating factors" });
        mk("final_decision", { loanId: l.id, actor: mgr, actorRole: "lending_manager", sourceRecordId: l.id + "-FD", recommendation: "refer", finalDecision: "approved", summary: "[SIMULATED] Final decision: APPROVED with exception" });
        created.push(l.id); summary = `Created ${l.id} approved via policy exception`; break;
      }
      case "missing_info": { const l = newLoan(p.product || "personal", "refer", { missing: ["output"] } as any); l.flags.push("ai_output_incomplete"); s.alerts.unshift({ id: "ALR-S" + pad(seq, 3), inst: s.inst, at, category: "model_risk", severity: "medium", title: `[SIMULATED] AI output missing required fields — ${l.id}`, detail: "Model output lacked reason codes and verified income fields.", classification: "requires_investigation", status: "open", loanIds: [l.id], route: `/app/loans/${l.id}`, simulated: true }); created.push(l.id); summary = `Created ${l.id} with incomplete AI output`; break; }
      case "aa_mismatch": {
        const l = newLoan(p.product || "personal", "decline", { dti: 52 });
        l.final = "declined"; l.finalAt = at; l.reviewStatus = "upheld"; l.reviewer = "EMP-109"; l.reviewAt = at; l.decidedBy = "EMP-109"; l.finalReasons = [{ code: "R01", text: REASON_CODES.R01 }];
        const n: AANotice = { id: "AAN-S" + pad(seq, 4), loanId: l.id, issuedAt: at + 60_000, reasons: [REASON_CODES.R02], method: "email", delivered: true, deliveryEvidence: "Email delivery receipt (simulated)", template: "AA-Consumer-v4", source: "simulated" };
        s.notices.push(n); l.noticeId = n.id;
        mk("human_review", { loanId: l.id, actor: "EMP-109", actorRole: "underwriter", sourceRecordId: l.id + "-HR", recommendation: "decline", humanStatus: "upheld", summary: "[SIMULATED] Human review — AI decline upheld" });
        mk("final_decision", { loanId: l.id, actor: "EMP-109", actorRole: "underwriter", sourceRecordId: l.id + "-FD", recommendation: "decline", finalDecision: "declined", reasonCodes: ["R01"], summary: "[SIMULATED] Final decision: DECLINED — DTI too high" });
        mk("adverse_action_notice", { loanId: l.id, sourceRecordId: n.id, reasonCodes: n.reasons, summary: "[SIMULATED] Adverse action notice issued citing: Insufficient credit history" });
        s.alerts.unshift({ id: "ALR-S" + pad(seq, 3), inst: s.inst, at, category: "adverse_action", severity: "high", title: `[SIMULATED] Notice reason inconsistent with decision — ${l.id}`, detail: "Decision reason R01; notice cited R02.", classification: "suspected_policy_inconsistency", status: "open", loanIds: [l.id], route: `/app/adverse-action?loan=${l.id}`, simulated: true });
        created.push(l.id); summary = `Created ${l.id} with notice/decision mismatch`; break;
      }
      case "model_version": {
        if (!s.events.some((e) => e.type === "model_update" && e.modelVersion === "2.6")) {
          mk("model_update", { department: "Fraud & Risk", actor: "Meridian Credit Analytics (simulated webhook)", systemId: "AIS-001", modelVersion: "2.6", sourceRecordId: "MU-2.6-" + seq, summary: "[SIMULATED] Vendor reported UnderwriteIQ v2.6 deployment — NOT registered or validated in LendTrace inventory" });
          s.alerts.unshift({ id: "ALR-S" + pad(seq, 3), inst: s.inst, at, category: "model_risk", severity: "high", title: "[SIMULATED] Unregistered model version reported: UnderwriteIQ v2.6", detail: "Vendor webhook reported a new version that has no validation or approval record. Indicator requiring review.", classification: "requires_investigation", status: "open", loanIds: [], route: "/app/model-risk?system=AIS-001", simulated: true });
          const sys = s.aiSystems.find((x) => x.id === "AIS-001"); sys?.history.push({ at, by: "Simulator", action: "Version change reported", note: "v2.6 reported by vendor (simulated); pending validation" });
        }
        const l = newLoan("personal", "decline", { residenceYears: 1.0 }); created.push(l.id);
        summary = "Recorded v2.6 model update + 1 application scored by unvalidated version"; p.modelVersion = "2.6"; break;
      }
      case "fairness_disparity": {
        const al: Alert = { id: "ALR-S" + pad(seq, 3), inst: s.inst, at, category: "fair_lending", severity: "high", title: "[SIMULATED] Potential disparity detected by monitoring job", detail: "Simulated monitoring run flagged an approval-rate ratio below the configured review threshold for personal loans (last 90 days). Review signal only.", classification: "potential_disparity", status: "open", loanIds: [], route: "/app/fairness?product=personal&stage=final", simulated: true };
        s.alerts.unshift(al); mk("risk_alert", { department: "Compliance", sourceRecordId: al.id, caseId: al.id, riskFlags: ["fair_lending"], summary: `[SIMULATED] ${al.title}` });
        summary = `Created alert ${al.id}`; break;
      }
      case "missing_event": {
        const l = newLoan("auto", "approve", { missing: ["ai_model_execution"] } as any);
        l.missing = ["ai_model_execution"]; l.final = "approved"; l.finalAt = at; l.decidedBy = "Automated (policy-permitted)"; l.approvedAmount = l.amount;
        mk("final_decision", { loanId: l.id, sourceRecordId: l.id + "-FD", finalDecision: "approved", summary: "[SIMULATED] Final decision recorded but no model execution event was received" });
        s.alerts.unshift({ id: "ALR-S" + pad(seq, 3), inst: s.inst, at, category: "audit_coverage", severity: "high", title: `[SIMULATED] Expected AI execution event missing — ${l.id}`, detail: "Final decision received from LOS without the expected model execution record.", classification: "requires_investigation", status: "open", loanIds: [l.id], route: `/app/loans/${l.id}`, simulated: true });
        created.push(l.id); summary = `Created ${l.id} with missing AI execution event`; break;
      }
      case "unauthorized_ai": {
        mk("unauthorized_ai_alert", { department: "Member Services", actor: "Sablewood DLP feed (simulated)", provider: "Sablewood Security Labs", sourceSystem: "DLP (simulated)", sourceRecordId: "DLP-SIM-" + seq, riskFlags: ["unapproved_ai_tool", "possible_member_pii"], summary: "[SIMULATED] DLP: member data pasted into unregistered public AI chatbot" });
        s.alerts.unshift({ id: "ALR-S" + pad(seq, 3), inst: s.inst, at, category: "unauthorized_ai", severity: "critical", title: "[SIMULATED] Unauthorized AI activity reported by DLP integration", detail: "Simulated security feed reported member data entered into an unregistered AI tool. LendTrace only knows what the connected feed reports.", classification: "requires_investigation", status: "open", loanIds: [], route: "/app/inventory", simulated: true });
        summary = "Recorded simulated DLP alert"; break;
      }
      default: throw new ActionError("Unknown scenario");
    }
    const int = s.integrations.find((x) => x.id === (p.scenario === "unauthorized_ai" ? "INT-DLP" : "INT-LOS")); if (int) { int.lastEventAt = at; int.eventsToday++; }
    return { summary, created };
  }

  refreshIntegrations() {
    const s = this.s;
    const recent = s.events.filter((e) => e.at > DEMO_NOW - DAY);
    const cnt = (f: (e: AIEvent) => boolean) => recent.filter(f).length;
    for (const i of s.integrations) {
      if (i.id === "INT-LOS") { i.eventsToday = cnt((e) => e.sourceSystem.startsWith("LOS")); i.lastEventAt = Math.max(...s.events.filter((e) => e.sourceSystem.startsWith("LOS")).slice(-1).map((e) => e.at), 0); }
      if (i.id === "INT-AUS") { i.eventsToday = cnt((e) => e.systemId === "AIS-001"); i.lastEventAt = DEMO_NOW - 40 * 60_000; }
      if (i.id === "INT-MTG") { i.eventsToday = cnt((e) => e.systemId === "AIS-002"); i.lastEventAt = DEMO_NOW - 3 * 3600_000; }
      if (i.id === "INT-DOC") { i.eventsToday = cnt((e) => e.systemId === "AIS-003"); i.lastEventAt = DEMO_NOW - 55 * 60_000; }
      if (i.id === "INT-LLM") { i.eventsToday = cnt((e) => e.type === "compliance_ai_interaction"); i.lastEventAt = DEMO_NOW - 2 * 3600_000; }
      if (i.id === "INT-IDP") { i.lastEventAt = DEMO_NOW - 10 * 60_000; i.eventsToday = 212; }
      if (i.id === "INT-DLP") { i.lastEventAt = DEMO_NOW - 6 * 3600_000; i.eventsToday = 3; }
      if (i.id === "INT-CSV") { i.lastEventAt = s.importBatches[0]?.at; }
    }
  }
}

export const STAGES = ["Complaint received", "Investigator assigned", "Evidence preserved", "Preliminary review", "Comparative analysis", "Findings documented", "Corrective action initiated", "Independent review", "Investigation closed"];
export const FINDING_CLASSES: FindingClass[] = ["potential_disparity", "statistical_anomaly", "requires_investigation", "insufficient_evidence", "suspected_policy_inconsistency", "substantiated", "dismissed", "remediation_required"];
export const FINDING_LABEL: Record<FindingClass, string> = { potential_disparity: "Potential disparity", statistical_anomaly: "Statistical anomaly", requires_investigation: "Requires investigation", insufficient_evidence: "Insufficient evidence", suspected_policy_inconsistency: "Suspected policy inconsistency", substantiated: "Substantiated finding following human review", dismissed: "Dismissed following review", remediation_required: "Remediation required" };

const ACTION_PERMS: Record<string, Perm | undefined> = {
  "decision.review": "review_decision", "record.correct": "record_correction",
  "complaint.create": "manage_complaints", "complaint.advance": "manage_complaints", "complaint.finding": "manage_complaints", "complaint.action": "manage_complaints",
  "complaint.actionStatus": "manage_complaints", "complaint.note": "manage_complaints", "complaint.draftResponse": "manage_complaints", "complaint.approveResponse": "manage_complaints",
  "alert.disposition": undefined, "incident.create": "manage_incidents", "incident.transition": "manage_incidents", "incident.remediation": "manage_incidents", "incident.note": "manage_incidents",
  "ai.register": "register_ai_system", "ai.transition": undefined, "policy.draft": "draft_policy", "policy.submit": "draft_policy", "policy.approve": "approve_policy", "policy.reject": "approve_policy",
  "aa.review": "aa_review", "import.batch": "import_data", "simulator.run": "run_simulator", "settings.thresholds": "manage_settings", "admin.tamper": "tamper_demo",
  "exam.share": "share_exam", "exam.create": "share_exam", "report.generated": "export_reports", "vendor.update": "manage_vendors",
};
export function emptyDemoUsers() { return EMPLOYEES; }
