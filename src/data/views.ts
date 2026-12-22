// Server-side page views. Each function computes what one read-only page shows, reusing the existing
// analytics and reconstruction logic over a State built from Postgres. Results are plain JSON
// (non-finite numbers are encoded by the endpoint), trimmed to what the page renders.
// Access rules live here too so they are unit-testable without a database.

import { DAY, DEMO_NOW, mean, monthKey } from "../lib/core";
import { can, routeAccess, type Perm } from "./permissions";
import { EMPLOYEES, MODEL_VERSIONS, ROLES, REASON_CODES } from "./reference";
import {
  aaAnalysis, aggregateSelectionIssue, comparables, coverageSummary, dashboard, decided, divergentPairs, fairness, fairnessTrend, filterLoans,
  isApproved, loanCoverage, modelRisk, overrideAnalytics, reasonDistribution, receiptTiming, MIN_AGGREGATE_GROUP, GROUPS, REFERENCE,
  type Attr, type Control, type Filters, type Metric, type Stage,
} from "./analytics";
import { reconstruct } from "./reconstruct";
import { verifyOne } from "./verify";
import { loansCsv } from "./reports";
import { approvalCounts, loanProposals, proposalStatus } from "./approvals";
import { scopeLoan } from "./scope";
import { EXAMINER_REASON } from "./reportAccess";
import type { State } from "./store";
import type { AIEvent, Loan, MonitoringInfo, RoleId } from "./types";

// ---------------------------------------------------------------- access

export { reportAccess } from "./reportAccess";

export const VIEW_ROUTES: Record<string, string> = {
  overview: "/app", loans: "/app/loans", loansCsv: "/app/loans", loan: "/app/loans/detail", loanCompare: "/app/loans/detail",
  ledgerEvents: "/app/ledger", ledgerEvent: "/app/ledger", ledgerExport: "/app/ledger", coverage: "/app/ledger", verify: "/app/ledger",
  oversight: "/app/oversight", fairness: "/app/fairness", adverse: "/app/adverse-action", modelRisk: "/app/model-risk", sandbox: "/app/model-risk",
  approvals: "/app/approvals", shell: "/app", search: "/app", complaints: "/app/complaints", complaint: "/app/complaints", incidents: "/app/incidents",
  inventory: "/app/inventory", vendors: "/app/vendors", policies: "/app/policies", adverseDetail: "/app/adverse-action",
  reportHistory: "/app/reports", readiness: "/app/reports", examRoom: "/app/reports", examItem: "/app/reports", report: "/app/reports",
  integrations: "/app/integrations", integrity: "/app/ledger", admin: "/app/admin", tamperDemo: "/app/admin",
};

/** Every permission a role needs for each view. EXAMINER_VIEWS are also open to examiners, who get only what was shared. */
export const VIEW_PERMS: Record<string, Perm[]> = {
  overview: ["view_app"], loans: ["view_app"], loansCsv: ["view_app", "export_reports"], loan: ["view_borrower_detail"], loanCompare: ["view_borrower_detail"],
  ledgerEvents: ["view_ledger"], ledgerEvent: ["view_ledger"], ledgerExport: ["view_ledger", "export_reports"], coverage: ["view_ledger"], verify: ["view_ledger", "verify_integrity"],
  oversight: ["view_app"], fairness: ["view_fairness_aggregate"], adverse: ["view_app"], modelRisk: ["view_app"], sandbox: ["view_app"],
  approvals: ["view_borrower_detail"], shell: ["view_app"], search: ["view_app"], complaints: ["view_complaints"], complaint: ["view_complaints"],
  incidents: ["view_app"], inventory: ["view_app"], vendors: ["view_app"], policies: ["view_app"], adverseDetail: ["view_borrower_detail"],
  reportHistory: ["view_app"], readiness: ["view_app"], examRoom: ["view_app"], examItem: ["view_app"], report: ["export_reports"],
  integrations: ["view_ledger"], integrity: ["view_ledger"], admin: ["view_admin"], tamperDemo: ["view_admin", "tamper_demo"],
};

export function isRole(r: unknown): r is RoleId { return typeof r === "string" && ROLES.some((x) => x.id === r); }

export interface Access { role: RoleId; prot: boolean; agg: boolean; detail: boolean }
export function accessFor(role: RoleId): Access {
  return { role, prot: can(role, "view_protected"), agg: can(role, "view_fairness_aggregate"), detail: can(role, "view_borrower_detail") };
}

/** Examiners: the empty page frame and the evidence room. examItem and report check each item against the shared packages. */
export const EXAMINER_VIEWS = new Set(["shell", "examRoom", "examItem", "report"]);
const PERM_REASONS: Partial<Record<Perm, string>> = {
  view_borrower_detail: "Borrower-level application detail is not available to this role.", view_fairness_aggregate: "Fair lending analytics are restricted for this role.",
  verify_integrity: "Running integrity verification requires the verify permission.", export_reports: "This role cannot export.",
  tamper_demo: "The integrity simulation is limited to the system administrator role.",
};
/** Null when the role may use the view, otherwise the reason it may not. */
export function viewAccess(role: RoleId, view: string): string | null {
  if (!Object.hasOwn(VIEW_ROUTES, view)) return "Unknown view";
  if (!can(role, "view_app")) return can(role, "view_exam_room") && EXAMINER_VIEWS.has(view) ? null : EXAMINER_REASON;
  const r = routeAccess(role, VIEW_ROUTES[view]); if (r) return r;
  const missing = VIEW_PERMS[view].find((p) => !can(role, p));
  return missing ? PERM_REASONS[missing] ?? "This role does not have access to this view." : null;
}

/** Views that need protected-class monitoring data (read through the fair-lending role only). */
export function needsMonitoring(view: string, a: Access, params: Record<string, string>) {
  if (view === "fairness" || view === "sandbox") return a.agg;
  if (view === "report") return params.id === "fair_lending";
  if (view === "loan" || view === "loanCompare" || view === "loansCsv") return a.prot;
  if (view === "document") return a.prot || params.id === "fair_lending";
  if (view === "modelRisk") return false;
  return false;
}

/** Attaches monitoring data to copies of the loans (the cached base loans never carry it). */
export function withMonitoring(s: State, mon: Map<string, MonitoringInfo>): State {
  const loans = s.loans.map((l) => ({ ...l, mon: mon.get(l.id) ?? { cohort: "Not provided", ageBand: "Not provided", sex: "Not provided" } } as Loan));
  return { ...s, loans, loanById: new Map(loans.map((l) => [l.id, l])) };
}
/**
 * The state with every decision as it was when the dataset was loaded. Group figures for roles without loan-level
 * monitoring data are computed from this: recorded actions add decisions one at a time and are listed in the ledger, so
 * a figure read before and after one of them would give away that applicant's group. Thresholds stay current.
 */
export function asLoaded(s: State, base: State): State {
  return { ...s, loans: base.loans, loanById: base.loanById, overrides: base.overrides, notices: base.notices };
}
const stripMon = (l: Loan, prot: boolean): Loan => { if (prot) return l; const { mon: _m, ...rest } = l as any; return rest as Loan; };

// ---------------------------------------------------------------- helpers

export function rangeFrom(p: Record<string, string>): Filters {
  const n = (k: string) => (p[k] != null && p[k] !== "" && Number.isFinite(+p[k]) ? +p[k] : undefined);
  const s = (k: string) => (p[k] ? String(p[k]).slice(0, 60) : undefined);
  return { from: n("from"), to: n("to"), branch: s("branch"), product: s("product"), dept: s("dept"), provider: s("provider"), modelVersion: s("modelVersion") };
}
export { verifyOne };
/** The state with one application's full event records (the cached state holds only an index of them). */
export function withLoanEvents(s: State, id: string, evs: AIEvent[]): State {
  return { ...s, eventsByLoan: new Map(s.eventsByLoan).set(id, evs) };
}

/** Compact loan row for list pages. */
function row(l: Loan, a: Access) {
  return {
    id: l.id, demo: l.demo, flags: l.flags, appAt: l.appAt, product: l.product, branch: l.branch, amount: l.amount,
    score: a.detail ? l.score : null, dti: a.detail ? l.dti : null, aiRec: l.aiRec, modelVersionId: l.modelVersionId,
    reviewStatus: l.reviewStatus, final: l.final, finalAt: l.finalAt, policyVersionId: l.policyVersionId, missing: l.missing, exception: !!l.exception,
    reviewer: l.reviewer, queue: l.queue, purpose: l.purpose,
  };
}
export type LoanRow = ReturnType<typeof row> & { awaitingSecond?: boolean };

// ---------------------------------------------------------------- overview

/** Like every view: s is already cut down to the role (scopeState). */
export function overviewView(s: State, p: Record<string, string>) {
  const d = dashboard(s, rangeFrom(p));
  const { gaps: _g, ...cov } = d.cov;
  return {
    kpi: d.kpi, series: d.series, byDept: d.byDept, risk: d.risk, sev: d.sev, perf: d.perf, cov,
    alerts: s.alerts, aiSystems: s.aiSystems.length,
    demo: s.loans.filter((l) => l.demo).sort((a, b) => a.id.localeCompare(b.id)).map((l) => ({ id: l.id, final: l.final, scenario: l.scenario })),
  };
}

// ---------------------------------------------------------------- loans

function loanFilter(s: State, p: Record<string, string>, a: Access) {
  const t = (p.q ?? "").trim().toLowerCase().slice(0, 80);
  const from = Number.isFinite(+p.from) && p.from ? +p.from : 0;
  const fv = (k: string) => p[k] ?? "";
  return s.loans.filter((l) =>
    (l.appAt >= from || l.final === "pending" || l.demo) &&
    (!t || l.id.toLowerCase().includes(t) || (a.detail && l.borrowerRef.toLowerCase().includes(t)) || l.purpose.toLowerCase().includes(t)) &&
    (!fv("product") || l.product === fv("product")) && (!fv("branch") || l.branch === fv("branch")) && (!fv("ai") || l.aiRec === fv("ai")) &&
    (!fv("final") || (fv("final") === "approved" ? isApproved(l) : l.final === fv("final"))) && (!fv("model") || l.modelVersionId === fv("model")) &&
    (!fv("review") || l.reviewStatus === fv("review")) && (!fv("month") || monthKey(l.appAt) === fv("month")) && (!fv("policy") || l.policyVersionId === fv("policy")) &&
    (!fv("exception") || !!l.exception) && (!fv("missing") || l.missing.length > 0) && (!fv("demo") || !!l.demo) && (!fv("reviewer") || l.reviewer === fv("reviewer") || l.queue === fv("reviewer")));
}

export const LIST_PAGE = 25;
/** One page of a list, sorted by a known key. Unknown keys fall back to the first one. */
function pageOf<T>(list: T[], p: Record<string, string>, keys: Record<string, (x: T) => string | number>) {
  const sort = Object.hasOwn(keys, p.sort ?? "") ? p.sort : Object.keys(keys)[0]; const dir = p.dir === "1" ? 1 : -1; const get = keys[sort];
  const sorted = list.slice().sort((a, b) => { const x = get(a), y = get(b); return (x < y ? -1 : x > y ? 1 : 0) * dir; });
  const page = Math.min(Math.max(0, Number.parseInt(p.pg ?? "0", 10) || 0), Math.max(0, Math.ceil(list.length / LIST_PAGE) - 1));
  return { rows: sorted.slice(page * LIST_PAGE, (page + 1) * LIST_PAGE), total: list.length, page, pageSize: LIST_PAGE, sort: { key: sort, dir: dir as 1 | -1 } };
}

export function loansView(s: State, p: Record<string, string>, a: Access) {
  const pending = s.loans.filter((l) => l.final === "pending");
  const pg = pageOf(loanFilter(s, p, a), p, {
    date: (l) => l.appAt, id: (l) => l.id, product: (l) => l.product, branch: (l) => l.branch, amount: (l) => l.amount, ai: (l) => l.aiRec, human: (l) => l.reviewStatus, final: (l) => l.final, policy: (l) => l.policyVersionId,
    ...(a.detail ? { score: (l: Loan) => l.score, dti: (l: Loan) => l.dti } : {}), // order alone would reveal masked values
  });
  const now = Date.now(); const waiting = new Set(s.proposals.filter((x) => proposalStatus(x, now) === "open").map((x) => x.loanId));
  return { ...pg, rows: pg.rows.map((l) => ({ ...row(l, a), awaitingSecond: waiting.has(l.id) })), pending: pending.length, firstPending: pending[0]?.id ?? null };
}

export function loansCsvView(s: State, p: Record<string, string>, a: Access) {
  return { csv: loansCsv(loanFilter(s, p, a).map((l) => (a.detail ? l : scopeLoan(l, a.role))), a.prot) };
}

// ---------------------------------------------------------------- loan detail

/** evs: this loan's full event records from Postgres (the cached state holds only an index). */
export function loanView(s: State, id: string, evs: AIEvent[], a: Access) {
  const l0 = s.loanById.get(id);
  if (!l0) return null;
  const sorted = evs.slice().sort((x, y) => x.at - y.at || x.seq - y.seq);
  const local = withLoanEvents(s, id, sorted);
  const l = l0;
  const cov = loanCoverage(l, sorted, s.thresholds.aaNoticeDays);
  const aa = aaAnalysis(local, l, s.thresholds);
  const pv = s.policyVersions.find((x) => x.id === l.policyVersionId);
  const later = pv ? s.policyVersions.filter((x) => x.policyId === pv.policyId && (x.effectiveFrom ?? 0) > (pv.effectiveFrom ?? 0) && x.status !== "draft").map((x) => ({ id: x.id, changeSummary: x.changeSummary })) : [];
  const rec = reconstruct(local, l, verifyOne);
  return {
    loan: stripMon(l, a.prot),
    events: sorted.map((e) => ({ ...e, ok: verifyOne(e) })),
    coverage: cov, aa,
    override: l.overrideId ? s.overrides.find((o) => o.id === l.overrideId) ?? null : null,
    overrides: s.overrides.filter((o) => o.loanId === id),
    proposals: loanProposals(s, id, Date.now()),
    notice: l.noticeId ? s.notices.find((n) => n.id === l.noticeId) ?? null : null,
    policyVersion: pv ?? null, laterVersions: later,
    complaints: (can(a.role, "view_complaints") ? s.complaints : []).filter((c) => c.loanId === id).map((c) => ({ id: c.id, type: c.type, status: c.status })),
    alerts: s.alerts.filter((x) => x.loanIds.includes(id)).map((x) => ({ id: x.id, title: x.title, classification: x.classification })),
    reconstruction: rec,
  };
}

export function loanCompareView(s: State, id: string, p: Record<string, string>, a: Access) {
  const l = s.loanById.get(id); if (!l) return null;
  const scoreTol = [10, 20, 30].includes(+p.score) ? +p.score : 20; const dtiTol = [2, 3, 5].includes(+p.dti) ? +p.dti : 3;
  const comp = comparables(s, l, { scoreTol, dtiTol, limit: p.limit === "20" ? 20 : 25 });
  const ids = new Set([id, ...comp.matches.map((m) => m.loan.id)]);
  return {
    subject: stripMon(l, a.prot),
    matches: comp.matches.map((m) => ({ loan: stripMon(m.loan, a.prot), sim: m.sim, sameOutcome: m.sameOutcome, samePolicy: m.samePolicy })),
    approved: comp.approved, declined: comp.declined, differentOutcome: comp.differentOutcome,
    overrides: s.overrides.filter((o) => ids.has(o.loanId)), notices: s.notices.filter((n) => ids.has(n.loanId)),
  };
}

// ---------------------------------------------------------------- ledger

export function coverageView(s: State, p: Record<string, string>) {
  const f = rangeFrom(p);
  const loans = filterLoans(s.loans, f);
  const cov = coverageSummary(s, loans);
  const byType = Object.entries(cov.gaps.reduce((m: Record<string, number>, g) => ((m[g.type] = (m[g.type] || 0) + 1), m), {})).map(([label, value]) => ({ label: label.replace(/_/g, " "), value }));
  const late = s.events.filter((e) => e.coverage === "late" && e.at >= (f.from ?? 0)).length;
  return { ...cov, gaps: cov.gaps.map((g) => ({ ...g, product: s.loanById.get(g.loanId)?.product, final: s.loanById.get(g.loanId)?.final })), byType, late };
}

/** Full-chain verification over every stored event record, in sequence order. */
export function verifyEvents(events: AIEvent[]) {
  const t0 = Date.now(); const failures: { id: string; seq: number; kind: "content_mismatch" | "broken_link"; loanId?: string }[] = [];
  let prev = "0".repeat(64);
  for (const e of events) {
    if (e.prevHash !== prev) failures.push({ id: e.id, seq: e.seq, kind: "broken_link", loanId: e.loanId });
    if (!verifyOne(e)) failures.push({ id: e.id, seq: e.seq, kind: "content_mismatch", loanId: e.loanId });
    prev = e.hash;
  }
  return { checked: events.length, failures, ms: Date.now() - t0, headHash: prev };
}

/** Employee ids whose name matches a ledger search term (the ledger stores actor ids, the UI searches names). */
export function actorIdsMatching(t: string) {
  const q = t.trim().toLowerCase();
  return q ? EMPLOYEES.filter((e) => e.name.toLowerCase().includes(q)).map((e) => e.id) : [];
}

export function ledgerExportRow(e: AIEvent) {
  return { id: e.id, seq: e.seq, type: e.type, occurred: new Date(e.at).toISOString(), ingested: new Date(e.ingestedAt).toISOString(), loan: e.loanId ?? "", case: e.caseId ?? "", actor: e.actor, role: e.actorRole, system: e.systemId ?? "", model_version: e.modelVersion ?? "", recommendation: e.recommendation ?? "", final: e.finalDecision ?? "", reason_codes: (e.reasonCodes ?? []).join(";"), policy: e.policyVersion ?? "", provenance: e.provenance, hash: e.hash, prev_hash: e.prevHash, summary: e.summary };
}

// ---------------------------------------------------------------- human oversight

export function oversightView(s: State, p: Record<string, string>) {
  const loans = filterLoans(s.loans, rangeFrom(p));
  const oa = overrideAnalytics(s, loans, s.thresholds);
  const f = p.filter ?? "";
  const listed = oa.ovs.filter((o) => (!p.reviewer || o.by === p.reviewer) && (!p.kind || o.kind === p.kind) && (f !== "exceeds_authority" || !o.withinAuthority)
    && (f !== "insufficient_documentation" || o.documentation !== "sufficient") && (f !== "rate_change" || o.kind === "rate_change"));
  const brief = (l: Loan) => ({ id: l.id, appAt: l.appAt, product: l.product, aiRec: l.aiRec, final: l.final, reviewer: l.reviewer });
  return {
    rows: oa.rows, medA2d: oa.medA2d, medD2a: oa.medD2a,
    kinds: Object.fromEntries(Object.entries(oa.kinds).map(([k, v]) => [k, v.length])),
    list: pageOf(listed, p, { at: (o) => o.at }), insufficient: oa.ovs.filter((o) => o.documentation !== "sufficient").length, exceeds: oa.ovs.filter((o) => !o.withinAuthority).length,
    reviewerLoan: p.reviewer ? oa.ovs.find((o) => o.by === p.reviewer && o.kind === "approve_to_decline")?.loanId ?? null : null,
    byBranch: oa.byBranch, byProduct: oa.byProduct, byModel: oa.byModel, trend: oa.trend, upheld: oa.upheld,
    awaitingSecond: approvalCounts(s, Date.now()).open, missingReview: oa.missingReview.map(brief), exceptions: loans.filter((l) => l.exception).length, thresholds: s.thresholds, alerts: s.alerts.filter((x) => x.category === "override"),
  };
}

// ---------------------------------------------------------------- fair lending

const ATTRS: Attr[] = ["cohort", "ageBand", "sex"];
const METRIC_IDS: Metric[] = ["approval", "denial", "apr", "processing", "docs", "override", "exception", "counteroffer"];
const CONTROLS: Control[] = ["none", "product", "score", "product_score", "product_score_dti"];

/** s must carry monitoring data (withMonitoring). Loan-level monitoring values are returned only to protected roles. */
export function fairnessView(s: State, p: Record<string, string>, a: Access) {
  const attr: Attr = ATTRS.includes(p.attr as Attr) ? (p.attr as Attr) : "cohort";
  const metric: Metric = METRIC_IDS.includes(p.metric as Metric) ? (p.metric as Metric) : "approval";
  const stage = p.stage === "ai" || p.stage === "final" ? p.stage : "compare";
  const control: Control = CONTROLS.includes(p.control as Control) ? (p.control as Control) : "none";
  const ref = GROUPS[attr].includes(p.ref) ? p.ref : REFERENCE[attr];
  const from = p.from ? Date.parse(p.from) : undefined; const to = p.to ? Date.parse(p.to) + 86399999 : undefined;
  if (!a.prot) { const issue = aggregateSelectionIssue(s, p, attr, metric); if (issue) return { error: "selection_too_small", reason: issue }; }
  const loans = filterLoans(s.loans, { product: p.product || undefined, branch: p.branch || undefined, from: Number.isFinite(from) ? from : undefined, to: Number.isFinite(to) ? to : undefined });
  const th = s.thresholds;
  const ai = fairness(s, { loans, attr, metric, stage: "ai", control, ref, th });
  const fin = fairness(s, { loans, attr, metric, stage: "final", control, ref, th });
  // The trend is the same table by quarter; aggregate-only roles get it only when that table is safe too.
  const trendWithheld = !a.prot && aggregateSelectionIssue(s, p, attr, metric, true) !== null;
  const trend = trendWithheld ? [] : fairnessTrend(s, loans, attr, metric, (stage === "ai" ? "ai" : "final") as Stage);
  // The table of decline reasons is not covered by the check above, and its small counts could be worked out by comparing
  // selections. Aggregate-only roles therefore get it for the whole portfolio only.
  const reasonsWithheld = !a.prot && !!(p.product || p.branch || p.from || p.to);
  const reasonsRaw = reasonsWithheld ? {} : reasonDistribution(loans, attr);
  const totals = Object.fromEntries(GROUPS[attr].map((g) => [g, loans.filter((l) => l.final === "declined" && l.mon[attr] === g).length]));
  const reasons = Object.entries(reasonsRaw).sort().map(([code, m]) => ({ code, text: REASON_CODES[code], shares: Object.fromEntries(GROUPS[attr].map((g) => [g, !a.prot && (m[g] || 0) < MIN_AGGREGATE_GROUP ? NaN : (m[g] || 0) / Math.max(1, totals[g])])) }));
  if (!a.prot) for (const r of [...ai.controlled, ...fin.controlled]) { r.diff = Math.round(r.diff * 1000) / 1000; r.lo = Math.round(r.lo * 1000) / 1000; r.hi = Math.round(r.hi * 1000) / 1000; r.strata = NaN; r.usedN = NaN; r.n = NaN; r.refN = NaN; }
  if (!a.prot) for (const r of trend) for (const g of GROUPS[attr]) delete r[g + "_n"];
  const pairs = p.tab === "pairs" && a.prot ? divergentPairs(s, loans, 40).map((x) => ({ a: x.a, b: x.b, dScore: x.dScore, dDti: x.dDti })) : [];
  const pairIds = new Set(pairs.flatMap((x) => [x.a.id, x.b.id]));
  return {
    attr, metric, stage, control, ref, ai, fin, trend, trendWithheld, reasons, reasonsWithheld, asLoaded: !a.prot, pairs,
    overrides: s.overrides.filter((o) => pairIds.has(o.loanId)), notices: s.notices.filter((n) => pairIds.has(n.loanId)),
    alerts: s.alerts.filter((x) => x.category === "fair_lending"), thresholds: th,
  };
}

// ---------------------------------------------------------------- adverse action

export function adverseView(s: State, p: Record<string, string>) {
  const from = Number.isFinite(+p.from) && p.from ? +p.from : 0;
  const code = (t: string) => Object.entries(REASON_CODES).find(([, v]) => v === t)?.[0] ?? t;
  const rows = s.loans.filter((l) => (l.final === "declined" || l.final === "counteroffer") && (l.appAt >= from || l.demo)).map((l) => {
    const a = aaAnalysis(s, l, s.thresholds)!;
    return { l: { id: l.id, demo: l.demo, finalAt: l.finalAt, product: l.product, finalReasons: l.finalReasons.map((r) => r.code) }, issues: a.issues, noticeReasons: a.notice ? a.notice.reasons.map(code) : null, review: a.review ? { result: a.review.result } : null };
  });
  // Totals over every row; one page of the rows that match the page's filter.
  const flagged = (r: (typeof rows)[number]) => r.issues.some((x) => !["ai_final_differ", "pending_notice"].includes(x.issue));
  const counts: Record<string, number> = {};
  for (const r of rows) for (const i of new Set(r.issues.map((x) => x.issue))) counts[i] = (counts[i] ?? 0) + 1;
  const shown = rows.filter((r) => (p.issue ? r.issues.some((x) => x.issue === p.issue) : p.all === "1" || flagged(r)));
  const timing = receiptTiming(s.loans.filter((l) => l.appAt >= from || l.demo));
  const rule = s.policyVersions.find((x) => x.policyId === "POL-AA" && x.status === "effective");
  return { ...pageOf(shown, p, { d: (r) => r.l.finalAt }), counts, timing, unreviewed: rows.filter((r) => flagged(r) && !r.review).length, aaNoticeDays: s.thresholds.aaNoticeDays, rule: rule ? { id: rule.id, changeSummary: rule.changeSummary } : null };
}

// ---------------------------------------------------------------- model risk

const SYSTEMS = ["AIS-001", "AIS-002", "AIS-003", "AIS-004"];

export function modelRiskView(s: State, p: Record<string, string>) {
  const sys = SYSTEMS.includes(p.system) ? p.system : "AIS-001";
  const mr = modelRisk(s, sys, s.thresholds);
  const vers = mr.rows.filter((r) => r.n > 0);
  const latest = vers[vers.length - 1];
  const meanScore = latest ? Math.round(mean(s.loans.filter((l) => l.modelVersionId === latest.mv.id).map((l) => l.score))) : NaN;
  let aux: any = null;
  if (sys === "AIS-003") {
    const ls = s.loans.filter((l) => l.docAnalysis);
    const months = Array.from(new Set(ls.map((l) => new Date(l.appAt).toISOString().slice(0, 7)))).sort();
    aux = { months, variance: months.map((m) => { const x = ls.filter((l) => new Date(l.appAt).toISOString().startsWith(m)); return x.filter((l) => l.docAnalysis!.mismatchPct > 5).length / Math.max(1, x.length); }) };
  } else if (sys === "AIS-004") {
    const ls = s.loans.filter((l) => l.recApr != null && l.pricingVersionId);
    const changed = ls.filter((l) => l.apr !== l.recApr);
    aux = { priced: ls.length, changed: changed.length, meanReduction: changed.length ? mean(changed.map((l) => l.recApr! - l.apr!)) : null };
  }
  return { system: sys, versions: mr.versions, rows: mr.rows, trend: mr.trend, indicators: mr.indicators, baselineN: mr.baselineN, meanScore, aux, alerts: s.alerts.filter((x) => x.category === "model_risk"), thresholds: s.thresholds };
}

/** What-if evaluation of a proposed UnderwriteIQ configuration on synthetic data (needs monitoring data for the cohort table). */
export function sandboxView(s: State, p: Record<string, string>, a: Access) {
  const num = (k: string, d: number, lo: number, hi: number) => { const v = Number(p[k]); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  const cfg = { approve: num("approve", 650, 300, 900), decline: num("decline", 575, 300, 900), residence: p.residence === "off" ? "off" : "on", maxDti: num("maxDti", 50, 0, 100) };
  const ls = s.loans.filter((l) => decided(l) && l.aiSystemId === "AIS-001" && l.appAt > DEMO_NOW - 365 * DAY && l.aiScore != null);
  const pd = (l: Loan) => 1 / (1 + Math.exp(-(-3.0 - (l.score - 680) / 38 + (l.dti - 36) / 11 + l.delinq24 * 0.45 + (l.thinFile ? 0.3 : 0))));
  const res = ls.map((l) => {
    let sc = l.aiScore!;
    const v25 = l.modelVersionId === "MV-001-25";
    if (v25 && cfg.residence === "off") sc += l.residenceYears < 2 ? 140 : l.residenceYears < 4 ? 40 : 0;
    if (!v25 && cfg.residence === "on") sc -= l.residenceYears < 2 ? 140 : l.residenceYears < 4 ? 40 : 0;
    const rec = l.dti > cfg.maxDti ? "decline" : sc >= cfg.approve ? "approve" : sc < cfg.decline ? "decline" : "refer";
    return { l, rec, pd: pd(l) };
  });
  const appr = res.filter((r) => r.rec === "approve");
  // Cohort table only when monitoring data was attached (roles with aggregate fair lending access).
  // Aggregate-only roles get it for the production thresholds only: stepping a threshold by one point moves one applicant,
  // and the change in a cohort's rate would name that applicant's cohort.
  const custom = !(cfg.approve === 650 && cfg.decline === 575 && cfg.maxDti === 50);
  const byGWithheld = a.agg && !a.prot && custom;
  const withMon = !byGWithheld && res.length > 0 && res.every((r) => r.l.mon);
  const byG = withMon ? GROUPS.cohort.map((g) => { const x = res.filter((r) => r.l.mon.cohort === g); return { g, rate: x.filter((r) => r.rec === "approve").length / Math.max(1, x.length), n: x.length }; }) : [];
  const ref = byG[0]?.rate ?? NaN;
  return { cfg, byGWithheld, n: res.length, approve: appr.length / res.length, refer: res.filter((r) => r.rec === "refer").length / res.length, decline: res.filter((r) => r.rec === "decline").length / res.length, expDefault: mean(appr.map((r) => r.pd)), byG: byG.map((x) => ({ ...x, ratio: x.rate / ref })), baseApprove: res.filter((r) => r.l.aiRec === "approve").length / res.length };
}

export { aaAnalysis, aggregateSelectionIssue, controlledReading, dashboard, fairness, gapChange, MIN_AGGREGATE_GROUP, percentile, REPORTING_QUARTERS, stratifiedDifference } from "./analytics";
export const _unusedViews = { MODEL_VERSIONS };
