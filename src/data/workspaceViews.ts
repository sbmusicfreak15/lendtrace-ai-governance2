// Server views for the case, governance, evidence and administration pages, the page frame and global search.
// Like views.ts: plain JSON, trimmed to what the page renders and to what the role may see. Access rules for every
// view are in viewAccess() (views.ts). The state passed in is already cut down to the role (scopeState in scope.ts); the few functions that
// need the full state say so.

import { waitingByApprover } from "./approvals";
import { can } from "./permissions";
import { EMPLOYEES, POLICIES } from "./reference";
import { REPORTS } from "./reportList";
import { examScope, maskGroups } from "./scope";
import { aaAnalysis, coverageSummary, loanCoverage, readiness } from "./analytics";
import { reconstruct } from "./reconstruct";
import { eventHash } from "./base";
import { verifyOne } from "./verify";
import { withLoanEvents, type Access } from "./views";
import type { State } from "./store";
import type { AIEvent, Alert, Complaint, ExamPackage, Loan, RoleId } from "./types";

type P = Record<string, string>;
const noMon = (l: Loan): Loan => { const { mon: _m, ...rest } = l as any; return rest as Loan; };

export interface WorkspaceInfo { epoch: number; actions: number; startedAt: string | null }

// ---------------------------------------------------------------- page frame and search

export interface ShellData {
  workspace: WorkspaceInfo; openAlerts: number; alerts: Pick<Alert, "id" | "severity" | "title" | "category" | "route" | "simulated">[];
  openComplaints: number | null; tourComplaint: string | null;
  /** Open second approvals per named approver. */ approvals: Record<string, number>;
}
export function shellView(s: State, a: Access, ws: WorkspaceInfo): ShellData {
  if (a.role === "external_examiner") return { workspace: { epoch: ws.epoch, actions: 0, startedAt: null }, openAlerts: 0, alerts: [], openComplaints: null, tourComplaint: null, approvals: {} };
  const open = s.alerts.filter((x) => x.status !== "closed");
  const complaints = can(a.role, "view_complaints");
  return {
    workspace: ws, openAlerts: open.length,
    alerts: open.slice(0, 9).map((x) => ({ id: x.id, severity: x.severity, title: x.title, category: x.category, route: x.route, simulated: x.simulated })),
    approvals: can(a.role, "view_borrower_detail") ? waitingByApprover(s, Date.now()) : {},
    openComplaints: complaints ? s.complaints.filter((c) => c.status === "open").length : null,
    tourComplaint: complaints ? s.complaints.find((c) => c.loanId === "LN-DEMO-1005")?.id ?? s.complaints[0]?.id ?? null : null,
  };
}

export interface SearchHit { kind: string; id: string; label: string; path: string; query?: Record<string, string> }
const splitRoute = (r?: string): Pick<SearchHit, "path" | "query"> => { const [path, qs] = (r ?? "/app").split("?"); return { path, query: qs ? Object.fromEntries(new URLSearchParams(qs)) : undefined }; };

/** event: the ledger record named by the query, already fetched when the query is an event id. */
export function searchView(s: State, p: P, a: Access, event: AIEvent | null) {
  const t = (p.q ?? "").trim().toLowerCase().slice(0, 80);
  if (t.length < 2) return { hits: [] };
  const out: SearchHit[] = [];
  const has = (...x: (string | undefined)[]) => x.join(" ").toLowerCase().includes(t);
  for (const l of s.loans) { if (out.length > 6) break; if (l.id.toLowerCase().includes(t) || (a.detail && l.borrowerRef.toLowerCase().includes(t))) out.push({ kind: "Application", id: l.id, label: `${l.product} • ${l.final}`, path: `/app/loans/${l.id}` }); }
  if (can(a.role, "view_complaints")) for (const c of s.complaints) if (has(c.id, c.type, c.allegation)) out.push({ kind: "Complaint", id: c.id, label: c.type, path: `/app/complaints/${c.id}` });
  for (const x of s.aiSystems) if (has(x.id, x.name)) out.push({ kind: "AI system", id: x.id, label: x.name, path: "/app/inventory", query: { id: x.id } });
  for (const i of s.incidents) if (has(i.id, i.title)) out.push({ kind: "Incident", id: i.id, label: i.title, path: "/app/incidents", query: { id: i.id } });
  for (const x of s.alerts) if (has(x.id, x.title)) out.push({ kind: "Alert", id: x.id, label: x.title, ...splitRoute(x.route) });
  for (const e of EMPLOYEES) if (e.name.toLowerCase().includes(t)) out.push({ kind: "Employee", id: e.id, label: `${e.name} — ${e.title}`, path: "/app/oversight", query: { reviewer: e.id } });
  if (event) out.push({ kind: "Ledger event", id: event.id, label: event.summary.slice(0, 60), path: "/app/ledger", query: { event: event.id } });
  for (const v of s.policyVersions) if (has(v.id, v.changeSummary)) out.push({ kind: "Policy", id: v.id, label: v.changeSummary.slice(0, 60), path: "/app/policies", query: { id: v.policyId, v: v.id } });
  return { hits: out.slice(0, 14) };
}

// ---------------------------------------------------------------- complaints

export function complaintsView(s: State, a: Access) {
  return {
    complaints: s.complaints.map((c) => ({
      id: c.id, source: c.source, type: c.type, allegation: c.allegation, loanId: a.detail ? c.loanId : c.loanId ? "hidden" : undefined, status: c.status, priority: c.priority,
      receivedAt: c.receivedAt, dueAt: c.dueAt, closedAt: c.closedAt, stage: c.stage, investigator: c.investigator, findings: c.findings.map((f) => ({ id: f.id, classification: f.classification })),
    })),
  };
}

/** evs: full event records of the linked application (empty when the role may not see it); caseEvents: events of the case. */
export function complaintView(s: State, id: string, evs: AIEvent[], caseEvents: AIEvent[], a: Access) {
  const c0 = s.complaints.find((x) => x.id === id);
  if (!c0) return null;
  const l = c0.loanId ? s.loanById.get(c0.loanId) : undefined;
  const c: Complaint = a.detail ? c0 : { ...c0, loanId: undefined, responseDraft: undefined };
  const evidence = l && a.detail ? (() => {
    const sorted = evs.slice().sort((x, y) => x.at - y.at || x.seq - y.seq);
    const local = withLoanEvents(s, l.id, sorted);
    return {
      loan: noMon(l), reconstruction: reconstruct(local, l, verifyOne), events: sorted.map((e) => ({ id: e.id, at: e.at, type: e.type, summary: e.summary, provenance: e.provenance, chain: e.chain, ok: verifyOne(e) })),
      override: l.overrideId ? s.overrides.find((o) => o.id === l.overrideId) ?? null : null, aa: aaAnalysis(local, l, s.thresholds), coverage: loanCoverage(l, sorted),
      policyStatus: s.policyVersions.find((v) => v.id === l.policyVersionId)?.status ?? null,
    };
  })() : null;
  return {
    complaint: c, linked: !!c0.loanId, evidence,
    alerts: l ? s.alerts.filter((x) => x.loanIds.includes(l.id) || (x.category === "fair_lending" && x.route?.includes(l.product))).slice(0, 6).map((x) => ({ id: x.id, title: x.title, classification: x.classification, route: x.route })) : [],
    caseEvents: caseEvents.map((e) => ({ id: e.id, at: e.at, summary: a.detail ? e.summary : e.type.replace(/_/g, " ") })),
  };
}

// ---------------------------------------------------------------- incidents and governance

export const incidentsView = (s: State) => ({ incidents: s.incidents });

export function inventoryView(s: State) {
  const events: Record<string, number> = {};
  for (const e of s.events) if (e.systemId) events[e.systemId] = (events[e.systemId] ?? 0) + 1;
  return { aiSystems: s.aiSystems, vendors: s.vendors, events };
}
export const vendorsView = (s: State) => ({ vendors: s.vendors, aiSystems: s.aiSystems.map((x) => ({ id: x.id, name: x.name, status: x.status, vendorId: x.vendorId })) });

export function policiesView(s: State) {
  const linked: Record<string, number> = {};
  for (const l of s.loans) linked[l.policyVersionId] = (linked[l.policyVersionId] ?? 0) + 1;
  return { policyVersions: s.policyVersions, linked };
}

// ---------------------------------------------------------------- adverse action drawer

export function adverseDetailView(s: State, id: string) {
  const l = s.loanById.get(id);
  return l ? { loan: noMon(l), analysis: aaAnalysis(s, l, s.thresholds) } : null;
}

// ---------------------------------------------------------------- reports and examinations

/** full: the unscoped state. The activity log is for administrators, compliance and audit; others see their own entries. */
export function reportHistoryView(full: State, role: RoleId, user: string) {
  return { activity: full.activity.filter((x) => (can(role, "view_admin") || x.user === user) && (x.action.includes("report") || x.action.includes("Exported") || x.action.includes("exam"))).slice(0, 500) };
}

export function readinessView(s: State) {
  const r = readiness(s, s.thresholds); const cov = coverageSummary(s, s.loans);
  return {
    crit: r.crit, total: r.total, max: r.max, coverage: cov.pct, gaps: cov.gaps.slice(0, 8), gapCount: cov.gaps.length,
    counts: { loans: s.loans.length, events: s.events.length, aiSystems: s.aiSystems.length, effectivePolicies: s.policyVersions.filter((p) => p.status === "effective").length, openComplaints: s.complaints.filter((c) => c.status === "open").length, openIncidents: s.incidents.filter((i) => i.status !== "closed").length },
    expiredDocs: s.vendors.flatMap((v) => v.documents.filter((d) => d.status === "expired" || d.status === "missing").map((d) => ({ vendorId: v.id, vendor: v.name, id: d.id, name: d.name, status: d.status }))),
    pendingPolicies: s.policyVersions.filter((p) => p.status === "pending_approval" || p.status === "draft").map((p) => ({ id: p.id, policyId: p.policyId, status: p.status, changeSummary: p.changeSummary })),
    pendingSystems: s.aiSystems.filter((x) => x.status !== "approved" && x.status !== "retired").map((x) => ({ id: x.id, name: x.name, status: x.status })),
    unresolved: s.complaints.filter((c) => c.status === "open").flatMap((c) => c.findings.filter((f) => f.classification === "substantiated" || f.classification === "remediation_required").map((f) => ({ complaintId: c.id, id: f.id, classification: f.classification, summary: f.summary.slice(0, 80) }))),
  };
}

const visiblePackages = (s: State, role: RoleId) => (role === "external_examiner" ? examScope(s.examPackages).packages : s.examPackages);

/** For an examiner, s is the full state: their items are the shared ones, whose titles they may read. */
export function examRoomView(s: State, a: Access) {
  const title = (it: ExamPackage["items"][number]) => {
    switch (it.kind) {
      case "loan": return `Application ${it.id} — decision reconstruction`;
      case "complaint": { const c = s.complaints.find((x) => x.id === it.id); return c ? `Complaint ${it.id} — ${c.type}` : it.id; }
      case "policy": return `Policy ${it.id}`;
      case "system": return `AI system ${s.aiSystems.find((x) => x.id === it.id)?.name ?? it.id}`;
      case "report": return `Report: ${REPORTS.find((r) => r.id === it.id)?.title ?? it.id}`;
      default: return it.id;
    }
  };
  return { packages: visiblePackages(s, a.role).map((p) => ({ ...p, items: p.items.map((it) => ({ ...it, title: title(it) })) })) };
}

/** Why a role may not open an item of an examination package, or null. Examiners see only items of shared packages. */
export function examItemAccess(s: State, role: RoleId, kind: string, id: string): string | null {
  const listed = visiblePackages(s, role).some((p) => p.items.some((it) => it.kind === kind && it.id === id));
  if (!listed) return "This item is not part of an examination package you can open.";
  if (role === "external_examiner") return null;
  if (kind === "loan" && !can(role, "view_borrower_detail")) return "Borrower-level application detail is not available to this role.";
  if (kind === "complaint" && !can(role, "view_complaints")) return "Complaint investigations are not available to this role.";
  return null;
}
/** s: the full state. examItemAccess() has already decided that this role may read this item. */
export const examItemView = (s: State, kind: string, id: string, evs: AIEvent[], role: RoleId) => {
  const v = examItem(s, kind, id, evs);
  return v && !can(role, "view_protected") && (kind === "loan" || kind === "complaint") ? maskGroups(v) : v;
};
function examItem(s: State, kind: string, id: string, evs: AIEvent[]) {
  if (kind === "loan") { const l = s.loanById.get(id); if (!l) return null; const r = reconstruct(withLoanEvents(s, id, evs), l, verifyOne); return { kind, summary: r.summary, sections: r.sections.map((x) => ({ title: x.title, items: x.items.map((i) => i.text) })) }; }
  if (kind === "complaint") { const c = s.complaints.find((x) => x.id === id); return c ? { kind, allegation: c.allegation, stage: c.stage, findings: c.findings.map((f) => ({ id: f.id, classification: f.classification, summary: f.summary })) } : null; }
  if (kind === "policy") { const v = s.policyVersions.find((x) => x.id === id); return v ? { kind, name: POLICIES.find((x) => x.id === v.policyId)?.name, version: v } : null; }
  if (kind === "system") { const x = s.aiSystems.find((y) => y.id === id); return x ? { kind, system: { purpose: x.purpose, risk: x.risk, status: x.status, approvedUses: x.approvedUses, prohibitedUses: x.prohibitedUses, oversight: x.oversight } } : null; }
  return null;
}

// ---------------------------------------------------------------- integrations

export function integrationsView(s: State) {
  return { integrations: s.integrations, importBatches: s.importBatches.slice(0, 200).map(({ errors: _e, ...b }) => b), counts: { events: s.events.length, loans: s.loans.length, openAlerts: s.alerts.filter((x) => x.status !== "closed").length } };
}

// ---------------------------------------------------------------- integrity and administration

export const integrityView = (s: State) => ({ last: s.lastVerification ?? null, tamperedIds: s.tamperedIds });

export function adminView(s: State, ws: WorkspaceInfo) {
  return {
    activity: s.activity.slice(0, 1000), activityCount: s.activity.length, thresholds: s.thresholds, workspace: ws, last: s.lastVerification ?? null, tamperedIds: s.tamperedIds,
    holds: s.complaints.filter((c) => c.legalHold).map((c) => ({ id: c.id, loanId: c.loanId })),
  };
}

/** The record the integrity lab demonstrates on: a recent decline that nobody has altered. */
export function tamperTarget(s: State): string | null {
  return s.events.find((e) => e.type === "final_decision" && !s.tamperedIds.includes(e.id) && e.loanId?.startsWith("LN-2026") && s.loanById.get(e.loanId)?.final === "declined")?.id ?? null;
}
/** What an out-of-band edit of one stored record would look like. Works on a copy: nothing is stored or changed. */
export function tamperDemo(e: AIEvent) {
  const altered = { ...e, finalDecision: e.finalDecision === "declined" ? "approved" : "declined" };
  const recomputed = eventHash(altered);
  return { eventId: e.id, loanId: e.loanId, field: "finalDecision", before: e.finalDecision, after: altered.finalDecision, storedHash: e.hash, recomputedHash: recomputed, detected: recomputed !== e.hash, originalOk: verifyOne(e) };
}
