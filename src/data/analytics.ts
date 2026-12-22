// Deterministic analytics: descriptive statistics and stratified comparisons. Regression lives in src/data/stats.
// Nothing here makes a legal determination; outputs are review signals for qualified personnel.

import { DATA_START, DAY, DEMO_NOW, mean, median, monthKey, normCdf, sum, groupBy } from "../lib/core";
import { fitOlsHc3 } from "./stats/regression";
import { AI_SYSTEMS, EMPLOYEES, MODEL_VERSIONS, REASON_CODES, VENDORS, productDept } from "./reference";
import type { State } from "./store";
import type { AIEvent, Alert, Loan, MonitoringInfo, Thresholds, FindingClass } from "./types";

export interface Filters { from?: number; to?: number; branch?: string; product?: string; dept?: string; provider?: string; modelVersion?: string }

export const decided = (l: Loan) => l.final !== "pending" && l.final !== "withdrawn";
export const isApproved = (l: Loan) => l.final === "approved" || l.final === "counteroffer";
export const DIRECTIONAL = new Set(["approve_to_decline", "decline_to_approve"]);

export function filterLoans(loans: Loan[], f: Filters) {
  return loans.filter((l) =>
    (f.from == null || l.appAt >= f.from) && (f.to == null || l.appAt <= f.to) && (!f.branch || l.branch === f.branch) && (!f.product || l.product === f.product) &&
    (!f.dept || productDept(l.product) === f.dept) && (!f.modelVersion || l.modelVersionId === f.modelVersion) &&
    (!f.provider || (AI_SYSTEMS.find((s) => s.id === l.aiSystemId)?.vendorId === f.provider)));
}
export function filterEvents(events: AIEvent[], f: Filters) {
  return events.filter((e) => (f.from == null || e.at >= f.from) && (f.to == null || e.at <= f.to) && (!f.branch || !e.branch || e.branch === f.branch) && (!f.dept || e.department === f.dept));
}

// ---------------- audit coverage ----------------
export type CoverageStatus = "captured" | "missing" | "late" | "manually_attested" | "not_applicable" | "pending";
export interface CoverageItem { type: string; label: string; status: CoverageStatus; eventId?: string; note?: string }
const EXPECT_LABEL: Record<string, string> = { application_received: "Application received (LOS)", ai_model_execution: "AI model execution record", policy_evaluation: "Policy evaluation", human_review: "Human review / override record", final_decision: "Final decision", adverse_action_notice: "Adverse action notice" };

export function loanCoverage(l: Loan, evs: AIEvent[], noticeDays = 30): CoverageItem[] {
  const out: CoverageItem[] = [];
  const find = (t: string | string[]) => evs.find((e) => (Array.isArray(t) ? t.includes(e.type) : e.type === t));
  const add = (type: string, expected: boolean, types?: string[], pendingOk = false) => {
    if (!expected) return out.push({ type, label: EXPECT_LABEL[type], status: "not_applicable" });
    const e = find(types || type);
    if (!e) return out.push({ type, label: EXPECT_LABEL[type], status: pendingOk ? "pending" : "missing" });
    out.push({ type, label: EXPECT_LABEL[type], status: e.provenance === "manually_attested" ? "manually_attested" : e.coverage === "late" ? "late" : "captured", eventId: e.id });
  };
  const pending = l.final === "pending";
  add("application_received", true);
  add("ai_model_execution", !!l.aiSystemId);
  add("policy_evaluation", true);
  add("human_review", l.reviewRequired || l.reviewStatus !== "not_reviewed", ["human_review", "human_override"], pending);
  add("final_decision", true, undefined, pending);
  const needsNotice = l.final === "declined" || l.final === "counteroffer";
  const notice = find("adverse_action_notice");
  const clock = l.finalAt > DEMO_NOW ? Date.now() : DEMO_NOW;
  if (needsNotice && !notice && (clock - l.finalAt) / DAY <= noticeDays) out.push({ type: "adverse_action_notice", label: EXPECT_LABEL.adverse_action_notice, status: "pending", note: "Within configured notice window" });
  else add("adverse_action_notice", needsNotice);
  return out;
}

export function coverageSummary(s: State, loans: Loan[]) {
  let expected = 0, captured = 0, late = 0, missing = 0, attested = 0;
  const gaps: { loanId: string; type: string }[] = [];
  const byMonth: Record<string, { e: number; c: number }> = {};
  for (const l of loans) {
    const items = loanCoverage(l, s.eventsByLoan.get(l.id) || [], s.thresholds.aaNoticeDays);
    const mk = monthKey(l.appAt); const m = (byMonth[mk] ||= { e: 0, c: 0 });
    for (const it of items) {
      if (it.status === "not_applicable" || it.status === "pending") continue;
      expected++; m.e++;
      if (it.status === "missing") { missing++; gaps.push({ loanId: l.id, type: it.type }); }
      else { captured++; m.c++; if (it.status === "late") late++; if (it.status === "manually_attested") attested++; }
    }
  }
  return { expected, captured, late, missing, attested, pct: expected ? captured / expected : 1, gaps, byMonth: Object.entries(byMonth).sort().map(([k, v]) => ({ month: k, pct: v.e ? v.c / v.e : 1, expected: v.e })) };
}

// ---------------- dashboard ----------------
export function dashboard(s: State, f: Filters) {
  const loans = filterLoans(s.loans, f);
  // Events without an application (assistants, model updates) belong to no product, so a product filter leaves them out.
  const evs = filterEvents(s.events, f).filter((e) => !f.product || (!!e.loanId && s.loanById.get(e.loanId)?.product === f.product)).filter((e) => !f.provider || e.provider === VENDORS.find((v) => v.id === f.provider)?.name).filter((e) => !f.modelVersion || e.modelVersion === MODEL_VERSIONS.find((m) => m.id === f.modelVersion)?.version);
  const aiEvents = evs.filter((e) => e.systemId && ["ai_model_execution", "document_analysis", "automated_recommendation", "compliance_ai_interaction"].includes(e.type));
  const dec = loans.filter(decided);
  const aiAssisted = loans.filter((l) => !!l.aiSystemId);
  const loanSet = new Set(loans.map((l) => l.id));
  const ovs = s.overrides.filter((o) => loanSet.has(o.loanId));
  const dirOv = s.overrides.filter((o) => DIRECTIONAL.has(o.kind) && loanSet.has(o.loanId));
  // Override rate = share of decided approve/decline recommendations that were overridden. The numerator counts only
  // applications in the denominator, and monthly rates follow the application month on both sides.
  const overridden = new Set(dirOv.map((o) => o.loanId));
  const ovRate = (ls: Loan[]) => { const base = ls.filter((l) => l.aiRec !== "refer"); return base.length ? base.filter((l) => overridden.has(l.id)).length / base.length : 0; };
  const exceptions = loans.filter((l) => l.exception).length;
  const cov = coverageSummary(s, loans);
  const openC = s.complaints.filter((c) => c.status === "open");
  const closedC = s.complaints.filter((c) => c.closedAt);
  const months = Array.from(new Set(loans.filter((l) => l.final !== "pending").map((l) => monthKey(l.appAt)))).sort();
  const series = months.map((m) => {
    const ml = loans.filter((l) => monthKey(l.appAt) === m); const md = ml.filter(decided);
    const me = aiEvents.filter((e) => monthKey(e.at) === m);
    return { month: m, apps: ml.length, aiEvents: me.length, approvals: md.filter(isApproved).length, denials: md.filter((l) => l.final === "declined").length, approvalRate: md.length ? md.filter(isApproved).length / md.length : 0, overrideRate: ovRate(md), coverage: cov.byMonth.find((x) => x.month === m)?.pct ?? 1 };
  });
  const byDept = Object.entries(groupBy(aiEvents, (e) => e.department)).map(([k, v]) => ({ label: k, value: v.length })).sort((a, b) => b.value - a.value);
  const fairOpen = s.alerts.filter((a) => a.category === "fair_lending" && a.status !== "closed");
  const modelAlerts = s.alerts.filter((a) => a.category === "model_risk" && a.status !== "closed");
  const risk = (["low", "moderate", "high", "critical"] as const).map((r) => ({ label: r, value: s.aiSystems.filter((x) => x.risk === r).length }));
  const sev = (["critical", "high", "medium", "low"] as const).map((sv) => ({ label: sv, complaints: openC.filter((c) => (c.priority === "urgent" ? "critical" : c.priority) === sv).length, incidents: s.incidents.filter((i) => i.status !== "closed" && i.severity === sv).length }));
  const perf = MODEL_VERSIONS.filter((m) => m.systemId === "AIS-001").map((mv) => {
    const ml = dec.filter((l) => l.modelVersionId === mv.id);
    const auc = aucFor(ml);
    return { label: "v" + mv.version, approval: ml.length ? ml.filter((l) => l.aiRec === "approve").length / ml.length : 0, override: ovRate(ml), auc, n: ml.length };
  });
  return {
    loans, dec,
    kpi: {
      interactions: aiEvents.length, aiApps: aiAssisted.length, apps: loans.length, aiPct: loans.length ? aiAssisted.length / loans.length : 0,
      aiRec: { approve: dec.filter((l) => l.aiRec === "approve").length, decline: dec.filter((l) => l.aiRec === "decline").length, refer: dec.filter((l) => l.aiRec === "refer").length },
      final: { approved: dec.filter((l) => l.final === "approved").length, counteroffer: dec.filter((l) => l.final === "counteroffer").length, declined: dec.filter((l) => l.final === "declined").length, withdrawn: loans.filter((l) => l.final === "withdrawn").length, pending: loans.filter((l) => l.final === "pending").length },
      approvalRate: dec.length ? dec.filter(isApproved).length / dec.length : 0, denialRate: dec.length ? dec.filter((l) => l.final === "declined").length / dec.length : 0,
      overrideRate: ovRate(dec), overrides: ovs.length, directionalOverrides: dirOv.length,
      fairOpen: fairOpen.length, openInvestigations: openC.length, exceptions, modelAlerts: modelAlerts.length, missing: cov.missing, coverage: cov.pct,
      avgInvestigationDays: closedC.length ? mean(closedC.map((c) => (c.closedAt! - c.receivedAt) / DAY)) : NaN,
      riskCounts: risk,
    },
    series, byDept, risk, sev, perf, cov,
  };
}

// AUC via Mann–Whitney on vendor score vs simulated 12-month default (approved loans with outcome)
export function aucFor(loans: Loan[]) {
  const xs = loans.filter((l) => l.defaulted12m != null && l.aiScore != null);
  const pos = xs.filter((l) => l.defaulted12m), neg = xs.filter((l) => !l.defaulted12m);
  if (pos.length < 10 || neg.length < 10) return null;
  const all = xs.map((l) => ({ s: -(l.aiScore as number), y: l.defaulted12m ? 1 : 0 })).sort((a, b) => a.s - b.s);
  // Tied scores share their average rank; otherwise the result depends on the order records happen to be stored in.
  let rankSum = 0;
  for (let i = 0; i < all.length;) {
    let j = i; while (j < all.length && all[j].s === all[i].s) j++;
    for (let k = i; k < j; k++) if (all[k].y) rankSum += (i + 1 + j) / 2;
    i = j;
  }
  return (rankSum - (pos.length * (pos.length + 1)) / 2) / (pos.length * neg.length);
}

// ---------------- fairness ----------------
export type Attr = keyof MonitoringInfo;
export type Metric = "approval" | "denial" | "apr" | "processing" | "docs" | "override" | "exception" | "counteroffer";
export type Stage = "ai" | "final";
export type Control = "none" | "product" | "score" | "product_score" | "product_score_dti";

export const METRICS: { id: Metric; label: string; kind: "rate" | "mean"; lowerIsWorse: boolean; desc: string }[] = [
  { id: "approval", label: "Approval rate", kind: "rate", lowerIsWorse: true, desc: "Share of decided applications approved (incl. counteroffers)" },
  { id: "denial", label: "Denial rate", kind: "rate", lowerIsWorse: false, desc: "Share of decided applications declined" },
  { id: "counteroffer", label: "Counteroffer rate", kind: "rate", lowerIsWorse: false, desc: "Share of decided applications receiving a counteroffer" },
  { id: "override", label: "Human override rate", kind: "rate", lowerIsWorse: false, desc: "Directional overrides (approve↔decline) among AI approve/decline recommendations" },
  { id: "exception", label: "Policy exception rate", kind: "rate", lowerIsWorse: true, desc: "Share of decided applications with an approved policy exception (benefit)" },
  { id: "apr", label: "Mean APR (approved)", kind: "mean", lowerIsWorse: false, desc: "Mean APR on approved applications" },
  { id: "processing", label: "Processing time (hours)", kind: "mean", lowerIsWorse: false, desc: "Mean hours from application to final decision" },
  { id: "docs", label: "Documents requested", kind: "mean", lowerIsWorse: false, desc: "Mean number of additional documents requested" },
];

export const scoreBand = (s: number) => (s < 620 ? "<620" : s < 660 ? "620–659" : s < 700 ? "660–699" : s < 740 ? "700–739" : "740+");
export const dtiBand = (d: number) => (d < 30 ? "<30" : d < 36 ? "30–35" : d < 43 ? "36–42" : d < 50 ? "43–49" : "50+");

function metricValue(l: Loan, m: Metric, stage: Stage, ovSet: Set<string>): number | null {
  switch (m) {
    case "approval": return stage === "ai" ? (l.aiRec === "approve" ? 1 : 0) : isApproved(l) ? 1 : 0;
    case "denial": return stage === "ai" ? (l.aiRec === "decline" ? 1 : 0) : l.final === "declined" ? 1 : 0;
    case "counteroffer": return l.final === "counteroffer" ? 1 : 0;
    case "override": return l.aiRec === "refer" ? null : ovSet.has(l.id) ? 1 : 0;
    case "exception": return l.exception ? 1 : 0;
    case "apr": return isApproved(l) && l.apr != null ? l.apr : null;
    case "processing": return l.processingHours;
    case "docs": return l.docsRequested;
  }
}

export interface GroupStat { group: string; n: number; events: number; value: number; diff: number; ratio: number | null; p: number | null; small: boolean; classification: FindingClass | "reference" | "none"; sd?: number }

export type ControlledVerdict = "insufficient" | "no_difference" | "favorable" | "small_difference" | "difference";
export interface ControlledStat { group: string; diff: number; lo: number; hi: number; p: number | null; strata: number; n: number; refN: number; usedN: number; verdict: ControlledVerdict }
/** Reading of a controlled comparison, using the same review thresholds as the main table. */
export function controlledReading(c: ControlledStat, signalBefore: boolean) {
  switch (c.verdict) {
    case "insufficient": return "Too few comparable applications";
    case "no_difference": return signalBefore ? "No statistical difference after controls; the signal in the table above is no longer distinguishable from chance" : "No statistical difference after controls";
    case "favorable": return "Statistical difference after controls, in this group's favor";
    case "small_difference": return "Statistical difference after controls, smaller than the review threshold";
    case "difference": return "Statistical difference after controls, above the review threshold. For review";
  }
}

/**
 * Weighted mean of the within-stratum differences (group minus reference), weights n1*n2/(n1+n2), over strata with at
 * least 3 applications on each side. This equals the group coefficient of a least-squares fit with one intercept per
 * stratum, so the interval and p-value come from that fit with HC3 standard errors (src/data/stats).
 */
export function stratifiedDifference(strata: [number[], number[]][]) {
  const used = strata.filter(([a, b]) => a.length >= 3 && b.length >= 3);
  const n = sum(used.map(([a]) => a.length)), refN = sum(used.map(([, b]) => b.length));
  const none = { diff: NaN, lo: NaN, hi: NaN, p: null as number | null, strata: used.length, n, refN, usedN: n + refN };
  if (!used.length) return none;
  const k = used.length + 1, X = { n: n + refN, k, a: new Float64Array((n + refN) * k) }, y = new Float64Array(n + refN); let i = 0;
  used.forEach((st, h) => st.forEach((vals, side) => { for (const v of vals) { X.a[i * k + h] = 1; X.a[i * k + k - 1] = side === 0 ? 1 : 0; y[i++] = v; } }));
  const f = fitOlsHc3(X, y); if (f.status !== "ok") return none;
  const diff = f.coef[k - 1], se = f.se[k - 1];
  // No variation inside any stratum: every outcome is identical, so there is no uncertainty to estimate from.
  if (!(se > 1e-12)) return Math.abs(diff) < 1e-12 ? { ...none, diff: 0, p: 1 } : { ...none, diff };
  return { ...none, diff, lo: diff - f.tCrit * se, hi: diff + f.tCrit * se, p: f.p[k - 1] };
}

function twoPropP(x1: number, n1: number, x2: number, n2: number) {
  if (!n1 || !n2) return null; const p = (x1 + x2) / (n1 + n2); const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  if (se === 0) return 1; const z = (x1 / n1 - x2 / n2) / se; return 2 * (1 - normCdf(Math.abs(z)));
}
function welchP(a: number[], b: number[]) {
  if (a.length < 2 || b.length < 2) return null;
  const va = variance(a), vb = variance(b); const se = Math.sqrt(va / a.length + vb / b.length); if (se === 0) return 1;
  const z = (mean(a) - mean(b)) / se; return 2 * (1 - normCdf(Math.abs(z)));
}
function variance(a: number[]) { const m = mean(a); return sum(a.map((x) => (x - m) ** 2)) / (a.length - 1); }

/** Calendar quarters covered by the data: the reporting periods offered to roles limited to aggregates. */
export const REPORTING_QUARTERS = (() => {
  const out: { label: string; from: string; to: string }[] = []; const d = new Date(DATA_START); let y = d.getUTCFullYear(), q = Math.floor(d.getUTCMonth() / 3);
  while (Date.UTC(y, q * 3, 1) <= DEMO_NOW) { out.push({ label: `${y} Q${q + 1}`, from: new Date(Date.UTC(y, q * 3, 1)).toISOString().slice(0, 10), to: new Date(Date.UTC(y, q * 3 + 3, 0)).toISOString().slice(0, 10) }); if (++q === 4) { q = 0; y++; } }
  return out;
})();

/** Smallest count of applications a role limited to aggregates may see, or work out by subtraction. */
export const MIN_AGGREGATE_GROUP = 5;
/**
 * Selections offered to roles that may see aggregates but not loan-level monitoring data. Null when allowed, else why not.
 *
 * A minimum group size on each query is not enough: two allowed selections that differ by one application give away that
 * applicant's group by subtraction (tests/fixtures/privacy/overlap_demo.mjs). So these roles choose from one fixed table:
 * by product or by branch (not both), in whole quarters or the whole period. A table is offered only if EVERY cell in it
 * is safe, not just the selected one. Any sum or difference of selections is then made of cells that are safe by themselves.
 * A cell is safe when each count by group and by outcome is zero or at least MIN_AGGREGATE_GROUP, and no outcome falls
 * entirely in one group.
 */
export function aggregateSelectionIssue(s: State, p: { product?: string; branch?: string; from?: string; to?: string }, attr: Attr, metric: Metric, byQuarter = !!(p.from || p.to)): string | null {
  if (p.product && p.branch) return "Your role can filter by product or by branch, not both. Combining them could single out an applicant.";
  if ((p.from && !REPORTING_QUARTERS.some((q) => q.from === p.from)) || (p.to && !REPORTING_QUARTERS.some((q) => q.to === p.to))) return "Your role can use whole calendar quarters only. Comparing arbitrary dates could single out an applicant.";
  const ovSet = new Set(s.overrides.filter((o) => DIRECTIONAL.has(o.kind)).map((o) => o.loanId)); const rate = METRICS.find((m) => m.id === metric)!.kind === "rate";
  const cells = new Map<string, Map<string, number>>();
  for (const l of s.loans) {
    if (!decided(l)) continue; const d = new Date(l.appAt);
    const cell = [p.product ? l.product : p.branch ? l.branch : "", byQuarter ? `${d.getUTCFullYear()}Q${Math.floor(d.getUTCMonth() / 3)}` : ""].join("|"), g = l.mon[attr];
    const add = (part: string) => { const k = `${cell}|${part}`; const m = cells.get(k) ?? cells.set(k, new Map()).get(k)!; m.set(g, (m.get(g) ?? 0) + 1); };
    add("all"); for (const stage of ["ai", "final"] as const) { const v = metricValue(l, metric, stage, ovSet); if (v != null) add(rate ? `${stage}:${v}` : stage); }
  }
  for (const m of cells.values()) if (m.size < 2 || [...m.values()].some((n) => n < MIN_AGGREGATE_GROUP)) return `At this level of detail some groups have fewer than ${MIN_AGGREGATE_GROUP} applications, which could reveal an individual's monitoring data. Remove the dates, or the product or branch filter, or ask a compliance officer.`;
  return null;
}

export const GROUPS: Record<Attr, string[]> = { cohort: ["Cohort A", "Cohort B", "Cohort C"], ageBand: ["Under 40", "40–61", "62+"], sex: ["Female", "Male"] };
export const REFERENCE: Record<Attr, string> = { cohort: "Cohort A", ageBand: "40–61", sex: "Male" };

export function fairness(s: State, opts: { loans: Loan[]; attr: Attr; metric: Metric; stage: Stage; control: Control; ref?: string; th: Thresholds }) {
  const { attr, metric, stage, control, th } = opts;
  const ref = opts.ref || REFERENCE[attr];
  const ovSet = new Set(s.overrides.filter((o) => DIRECTIONAL.has(o.kind)).map((o) => o.loanId));
  const base = opts.loans.filter(decided);
  const md = METRICS.find((x) => x.id === metric)!;
  const vals = (g: string) => base.filter((l) => l.mon[attr] === g).map((l) => ({ l, v: metricValue(l, metric, stage, ovSet) })).filter((x) => x.v != null) as { l: Loan; v: number }[];
  const refVals = vals(ref);
  const refMean = refVals.length ? mean(refVals.map((x) => x.v)) : NaN;
  const notProvided = base.filter((l) => l.mon[attr] === "Not provided").length;
  const groups: GroupStat[] = GROUPS[attr].map((g) => {
    const v = vals(g); const n = v.length; const m = n ? mean(v.map((x) => x.v)) : NaN;
    let p: number | null = null; let ratio: number | null = null;
    if (g !== ref) {
      if (md.kind === "rate") { p = twoPropP(sum(v.map((x) => x.v)), n, sum(refVals.map((x) => x.v)), refVals.length); ratio = md.lowerIsWorse ? (refMean ? m / refMean : null) : (m ? refMean / m : null); }
      else { p = welchP(v.map((x) => x.v), refVals.map((x) => x.v)); ratio = refMean ? m / refMean : null; }
    }
    // Both sides of the comparison need enough records: a tiny reference group is as unreliable as a tiny group.
    const thin = (xs: { v: number }[]) => { const hits = sum(xs.map((x) => x.v)); return xs.length < th.minSample || (md.kind === "rate" && (hits < 5 || xs.length - hits < 5)); };
    const small = thin(v) || (g !== ref && thin(refVals));
    let cls: GroupStat["classification"] = g === ref ? "reference" : "none";
    if (g !== ref) {
      const adverse = md.kind === "rate" ? (ratio != null && ratio < th.airReview) || (Math.abs(m - refMean) >= th.ppReview && (md.lowerIsWorse ? m < refMean : m > refMean)) : (ratio != null && (md.lowerIsWorse ? ratio < 0.9 : ratio > 1.1));
      if (small) cls = "insufficient_evidence";
      else if (adverse && p != null && p < th.pValue) cls = "potential_disparity";
      else if (adverse) cls = "statistical_anomaly";
    }
    return { group: g, n, events: md.kind === "rate" ? sum(v.map((x) => x.v)) : n, value: m, diff: m - refMean, ratio, p, small, classification: cls };
  });
  // controlled comparison: difference within strata of legitimate characteristics, with an interval and a test
  let controlled: ControlledStat[] = [];
  if (control !== "none") {
    const key = (l: Loan) => [control.includes("product") ? l.product : "", control.includes("score") ? scoreBand(l.score) : "", control.includes("dti") ? dtiBand(l.dti) : ""].join("|");
    const strata = Object.entries(groupBy(base, key)).sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([, ls]) => ls);
    controlled = GROUPS[attr].filter((g) => g !== ref).map((g) => {
      const c = stratifiedDifference(strata.map((ls) => [g, ref].map((k) => ls.filter((l) => l.mon[attr] === k).map((l) => metricValue(l, metric, stage, ovSet)).filter((x) => x != null) as number[]) as [number[], number[]]));
      const adverse = md.lowerIsWorse ? c.diff < 0 : c.diff > 0;
      const large = md.kind === "rate" ? Math.abs(c.diff) >= th.ppReview : Math.abs(c.diff) > 0.1 * Math.abs(refMean);
      const verdict: ControlledVerdict = !isFinite(c.diff) || c.p == null || Math.min(c.n, c.refN) < th.minSample ? "insufficient" : c.p >= th.pValue ? "no_difference" : !adverse ? "favorable" : large ? "difference" : "small_difference";
      return { group: g, ...c, verdict };
    });
  }
  return { groups, controlled, ref, notProvided, total: base.length, missingPct: base.length ? notProvided / base.length : 0, metric: md };
}

/** How far apart two groups are at the AI stage and at the final decision, as distance of the ratio from 1. Describes; does not test. */
export function gapChange(aiRatio: number | null | undefined, finalRatio: number | null | undefined): "narrower" | "wider" | "similar" | null {
  if (aiRatio == null || finalRatio == null || !Number.isFinite(aiRatio) || !Number.isFinite(finalRatio)) return null;
  const d = Math.abs(1 - finalRatio) - Math.abs(1 - aiRatio); return Math.abs(d) < 0.02 ? "similar" : d < 0 ? "narrower" : "wider";
}

export function fairnessTrend(s: State, loans: Loan[], attr: Attr, metric: Metric, stage: Stage) {
  const ovSet = new Set(s.overrides.filter((o) => DIRECTIONAL.has(o.kind)).map((o) => o.loanId));
  const q = (t: number) => { const d = new Date(t); return `${d.getUTCFullYear()} Q${Math.floor(d.getUTCMonth() / 3) + 1}`; };
  const quarters = Array.from(new Set(loans.filter(decided).map((l) => q(l.appAt)))).sort();
  return quarters.map((qq) => {
    const ql = loans.filter((l) => decided(l) && q(l.appAt) === qq);
    const row: Record<string, number | string> = { q: qq };
    for (const g of GROUPS[attr]) { const v = ql.filter((l) => l.mon[attr] === g).map((l) => metricValue(l, metric, stage, ovSet)).filter((x) => x != null) as number[]; row[g] = v.length >= 8 ? mean(v) : NaN; row[g + "_n"] = v.length; }
    return row;
  });
}

export function reasonDistribution(loans: Loan[], attr: Attr) {
  const out: Record<string, Record<string, number>> = {};
  for (const l of loans.filter((x) => x.final === "declined")) for (const r of l.finalReasons) { (out[r.code] ||= {}); out[r.code][l.mon[attr]] = (out[r.code][l.mon[attr]] || 0) + 1; }
  return out;
}

// ---------------- comparables ----------------
export function comparables(s: State, l: Loan, opts: { scoreTol?: number; dtiTol?: number; incomeTol?: number; days?: number; limit?: number } = {}) {
  const st = opts.scoreTol ?? 20, dt = opts.dtiTol ?? 3, it = opts.incomeTol ?? 0.25, days = opts.days ?? 240;
  const out = s.loans.filter((x) => x.id !== l.id && decided(x) && x.product === l.product && Math.abs(x.score - l.score) <= st && Math.abs(x.dti - l.dti) <= dt && Math.abs(x.income - l.income) / l.income <= it && Math.abs(x.appAt - l.appAt) <= days * DAY && (l.ltv == null || x.ltv == null || Math.abs(x.ltv - l.ltv) <= 6) && x.delinq24 === l.delinq24)
    .map((x) => ({ loan: x, sim: 1 - (Math.abs(x.score - l.score) / st * 0.35 + Math.abs(x.dti - l.dti) / dt * 0.35 + Math.abs(x.income - l.income) / l.income / it * 0.2 + Math.abs(x.appAt - l.appAt) / (days * DAY) * 0.1), sameOutcome: isApproved(x) === isApproved(l), samePolicy: x.policyVersionId === l.policyVersionId }))
    .sort((a, b) => b.sim - a.sim).slice(0, opts.limit ?? 25);
  const approved = out.filter((x) => isApproved(x.loan)).length;
  return { matches: out, approved, declined: out.length - approved, differentOutcome: out.filter((x) => !x.sameOutcome).length };
}

// Pairs with similar legitimate characteristics but different outcomes (for disparity review)
export function divergentPairs(s: State, loans: Loan[], limit = 30) {
  const dec = loans.filter(decided);
  const pairs: { a: Loan; b: Loan; dScore: number; dDti: number }[] = [];
  const byProd = groupBy(dec, (l) => l.product + "|" + l.policyVersionId);
  for (const ls of Object.values(byProd)) {
    const den = ls.filter((l) => l.final === "declined"); const app = ls.filter(isApproved);
    for (const a of den) {
      let best: Loan | null = null; let bd = 1e9;
      for (const b of app) {
        if (b.delinq24 !== a.delinq24) continue;
        const ds = Math.abs(a.score - b.score), dd = Math.abs(a.dti - b.dti);
        if (ds > 12 || dd > 2.5 || Math.abs(a.income - b.income) / a.income > 0.2) continue;
        const d = ds / 12 + dd / 2.5; if (d < bd) { bd = d; best = b; }
      }
      if (best) pairs.push({ a, b: best, dScore: a.score - best.score, dDti: a.dti - best.dti });
    }
  }
  return pairs.sort((x, y) => (x.a.demo ? -1 : 0) - (y.a.demo ? -1 : 0) || Math.abs(x.dScore) + Math.abs(x.dDti) - Math.abs(y.dScore) - Math.abs(y.dDti)).slice(0, limit);
}

// ---------------- human oversight ----------------
export function overrideAnalytics(s: State, loans: Loan[], th: Thresholds) {
  const set = new Set(loans.map((l) => l.id));
  const ovs = s.overrides.filter((o) => set.has(o.loanId));
  const reviewers = EMPLOYEES.filter((e) => e.role === "underwriter");
  const rows = reviewers.map((e) => {
    const q = loans.filter((l) => decided(l) && l.queue === e.id);
    const aiApprovals = q.filter((l) => l.aiRec === "approve");
    const aiDeclines = q.filter((l) => l.aiRec === "decline");
    const mine = ovs.filter((o) => o.by === e.id);
    const a2d = mine.filter((o) => o.kind === "approve_to_decline"), d2a = mine.filter((o) => o.kind === "decline_to_approve");
    const reviewed = q.filter((l) => l.reviewer === e.id).length;
    return { emp: e, queue: q.length, reviewed, aiApprovals: aiApprovals.length, aiDeclines: aiDeclines.length, a2d: a2d.length, d2a: d2a.length, a2dRate: aiApprovals.length ? a2d.length / aiApprovals.length : 0, d2aRate: aiDeclines.length ? d2a.length / aiDeclines.length : 0, insufficient: mine.filter((o) => o.documentation !== "sufficient").length, exceeds: mine.filter((o) => !o.withinAuthority).length, total: mine.length, flagged: false, reason: "" };
  }).filter((r) => r.queue > 0);
  const medA2d = median(rows.filter((r) => r.aiApprovals >= 10).map((r) => r.a2dRate));
  const medD2a = median(rows.filter((r) => r.aiDeclines >= 10).map((r) => r.d2aRate));
  for (const r of rows) {
    const reasons: string[] = [];
    if (r.aiApprovals >= 10 && r.a2dRate > Math.max(medA2d * th.overrideRateMultiple, 0.03)) reasons.push(`approve→decline rate ${(r.a2dRate * 100).toFixed(1)}% vs peer median ${(medA2d * 100).toFixed(1)}%`);
    if (r.aiDeclines >= 10 && r.d2aRate > Math.max(medD2a * th.overrideRateMultiple, 0.05)) reasons.push(`decline→approve rate ${(r.d2aRate * 100).toFixed(1)}% vs peer median ${(medD2a * 100).toFixed(1)}%`);
    if (r.total >= 5 && r.insufficient / r.total > 0.3) reasons.push(`${r.insufficient} of ${r.total} overrides insufficiently documented`);
    if (r.exceeds > 0) reasons.push(`${r.exceeds} override(s) beyond approval authority`);
    r.flagged = reasons.length > 0; r.reason = reasons.join("; ");
  }
  const kinds = groupBy(ovs, (o) => o.kind);
  const dim = (f: (l: Loan) => string) => {
    const g = groupBy(loans.filter((l) => decided(l) && l.aiRec !== "refer"), f);
    const dset = new Set(ovs.filter((o) => DIRECTIONAL.has(o.kind)).map((o) => o.loanId));
    return Object.entries(g).map(([k, ls]) => ({ label: k, n: ls.length, overrides: ls.filter((l) => dset.has(l.id)).length, rate: ls.filter((l) => dset.has(l.id)).length / ls.length })).sort((a, b) => b.rate - a.rate);
  };
  const months = Array.from(new Set(loans.map((l) => monthKey(l.appAt)))).sort();
  const trend = months.map((m) => { const ml = loans.filter((l) => decided(l) && monthKey(l.appAt) === m); const mo = ovs.filter((o) => monthKey(o.at) === m); return { month: m, a2d: mo.filter((o) => o.kind === "approve_to_decline").length, d2a: mo.filter((o) => o.kind === "decline_to_approve").length, refer: mo.filter((o) => o.kind.startsWith("refer")).length, terms: mo.filter((o) => ["rate_change", "amount_change", "term_change", "condition_change"].includes(o.kind)).length, upheld: ml.filter((l) => l.reviewStatus === "upheld").length }; });
  const missingReview = loans.filter((l) => l.missing.includes("human_review") || (l.reviewRequired && l.reviewStatus === "not_reviewed" && l.final !== "pending"));
  return { rows, medA2d, medD2a, kinds, ovs, byBranch: dim((l) => l.branch), byProduct: dim((l) => l.product), byModel: dim((l) => l.modelVersionId), trend, upheld: loans.filter((l) => l.reviewStatus === "upheld").length, missingReview };
}

// ---------------- adverse action ----------------
export type AAIssue = "missing_notice" | "inconsistent_reason" | "unsupported_reason" | "missing_model_codes" | "ai_final_differ" | "late_notice" | "late_from_receipt" | "delivery_missing" | "pending_notice";
export const AA_LABEL: Record<AAIssue, string> = { missing_notice: "Missing notice", inconsistent_reason: "Inconsistent reason", unsupported_reason: "Unsupported reason", missing_model_codes: "Missing model reason codes", ai_final_differ: "AI ≠ final decision", late_notice: "Late against decision date", late_from_receipt: "Over 30 days from receipt", delivery_missing: "No delivery evidence", pending_notice: "Notice not yet issued" };
const CODE_BY_TEXT = Object.fromEntries(Object.entries(REASON_CODES).map(([k, v]) => [v, k]));

export function reasonSupported(code: string, l: Loan) {
  switch (code) {
    case "R01": return l.dti >= 36 || l.checks.some((c) => c.rule === "maxDti" && !c.pass);
    case "R02": return l.thinFile; case "R03": return l.delinq24 > 0; case "R04": return l.score < 680 || l.checks.some((c) => c.rule === "minScore" && !c.pass);
    case "R05": return l.utilization > 0.45; case "R06": return l.final === "counteroffer" || l.checks.some((c) => c.rule === "maxAmount" && !c.pass) || l.dti > 40;
    case "R07": return l.employmentYears < 1.5; case "R08": return (l.ltv ?? 0) > 80; case "R09": return (l.docAnalysis?.mismatchPct ?? 0) > 5; case "R10": return l.residenceYears < 2;
    default: return false;
  }
}

/**
 * 12 CFR 1002.9(a)(1)(i): notice of approval, counteroffer or adverse action within 30 days after receiving a COMPLETED
 * application. The records hold the date an application was received, not the date it became complete. Completion cannot
 * come before receipt, so 30 days or less from receipt is also 30 days or less from completion; more than 30 days from
 * receipt is only a prompt to look up the completion date.
 */
export const NOTICE_DAYS_FROM_COMPLETION = 30;
/** Whole-portfolio view of time from receipt to decision, for approvals and pending applications as well as denials. */
export function receiptTiming(loans: Loan[]) {
  const over = (l: Loan, end: number) => (end - l.appAt) / DAY > NOTICE_DAYS_FROM_COMPLETION;
  const now = (l: Loan) => (l.appAt > DEMO_NOW ? Date.now() : DEMO_NOW);
  return { limit: NOTICE_DAYS_FROM_COMPLETION, decidedLate: loans.filter((l) => decided(l) && over(l, l.finalAt)).length, pendingLate: loans.filter((l) => l.final === "pending" && over(l, now(l))).length };
}

export function aaAnalysis(s: State, l: Loan, th: Thresholds) {
  if (!(l.final === "declined" || l.final === "counteroffer")) return null;
  const notice = l.noticeId ? s.notices.find((n) => n.id === l.noticeId) : undefined;
  const issues: { issue: AAIssue; detail: string }[] = [];
  const finalCodes = l.finalReasons.map((r) => r.code);
  if (!notice) {
    const clock = l.finalAt > DEMO_NOW ? Date.now() : DEMO_NOW;
    const ageDays = (clock - l.finalAt) / DAY;
    if (ageDays <= th.aaNoticeDays) issues.push({ issue: "pending_notice", detail: `Decided ${Math.max(0, Math.round(ageDays))} day(s) ago; configured window ${th.aaNoticeDays} days. Notice expected from the LOS (LendTrace does not send notices).` });
    else issues.push({ issue: "missing_notice", detail: "No adverse action notice recorded for a declined/counteroffered application" });
  } else {
    const nCodes = notice.reasons.map((t) => CODE_BY_TEXT[t] || t);
    const notInFinal = nCodes.filter((c) => !finalCodes.includes(c));
    if (notInFinal.length) issues.push({ issue: "inconsistent_reason", detail: `Notice cites ${notInFinal.map((c) => `"${REASON_CODES[c] ?? c}"`).join(", ")} which is not among recorded decision reasons (${finalCodes.map((c) => REASON_CODES[c]).join("; ") || "none recorded"})` });
    const unsupported = nCodes.filter((c) => !reasonSupported(c, l));
    if (unsupported.length) issues.push({ issue: "unsupported_reason", detail: `Application data does not support: ${unsupported.map((c) => `"${REASON_CODES[c] ?? c}"`).join(", ")}` });
    if (notice.issuedAt && (notice.issuedAt - l.finalAt) / DAY > th.aaNoticeDays) issues.push({ issue: "late_notice", detail: `Issued ${Math.round((notice.issuedAt - l.finalAt) / DAY)} days after the decision (institution rule: ${th.aaNoticeDays} days from decision)` });
    if (!notice.delivered) issues.push({ issue: "delivery_missing", detail: "No delivery documentation recorded" });
  }
  const until = notice?.issuedAt ?? (notice ? null : l.finalAt > DEMO_NOW ? Date.now() : DEMO_NOW);
  const fromReceipt = until == null ? null : (until - l.appAt) / DAY;
  if (fromReceipt != null && fromReceipt > NOTICE_DAYS_FROM_COMPLETION) issues.push({ issue: "late_from_receipt", detail: `${notice ? "Notice issued" : "No notice yet"} ${Math.floor(fromReceipt)} days after the application was received. The general ${NOTICE_DAYS_FROM_COMPLETION}-day period (12 CFR 1002.9(a)(1)(i)) runs from receipt of a completed application, and the records do not say when this one became complete. Check the completion date and whether a notice of incompleteness was sent.` });
  if (l.aiSystemId && l.aiReasonCodes.filter((c) => c.code.startsWith("R")).length === 0 && l.aiRec !== "approve") issues.push({ issue: "missing_model_codes", detail: "AI recommendation recorded without reason codes" });
  const aiFinal = (l.aiRec === "approve" && l.final === "declined") || (l.aiRec === "decline" && l.final !== "declined");
  if (aiFinal) issues.push({ issue: "ai_final_differ", detail: `AI recommended ${l.aiRec}; final decision ${l.final}. Notice must reflect the actual reasons for the final decision.` });
  const finalUnsupported = finalCodes.filter((c) => !reasonSupported(c, l));
  if (finalUnsupported.length && !issues.some((i) => i.issue === "unsupported_reason")) issues.push({ issue: "unsupported_reason", detail: `Recorded decision reason(s) not supported by application data: ${finalUnsupported.map((c) => REASON_CODES[c]).join("; ")}` });
  return { notice, issues, fromReceipt, review: s.aaReviews.filter((r) => r.loanId === l.id).slice(-1)[0] };
}

// ---------------- model risk ----------------
function psi(a: number[], b: number[], edges: number[]) {
  const bin = (xs: number[]) => { const c = new Array(edges.length + 1).fill(0); for (const x of xs) { let i = 0; while (i < edges.length && x >= edges[i]) i++; c[i]++; } return c.map((v) => Math.max(v / Math.max(xs.length, 1), 0.0005)); };
  const pa = bin(a), pb = bin(b); return sum(pa.map((p, i) => (p - pb[i]) * Math.log(p / pb[i])));
}
/** Nearest-rank percentile; null when there is nothing to rank. */
export function percentile(xs: number[], q: number): number | null {
  if (!xs.length) return null; const v = [...xs].sort((a, b) => a - b); return v[Math.max(0, Math.ceil(q * v.length) - 1)];
}
export function modelRisk(s: State, systemId: string, th: Thresholds) {
  const versions = MODEL_VERSIONS.filter((m) => m.systemId === systemId);
  const loans = s.loans.filter((l) => decided(l) && l.aiSystemId === systemId);
  const evs = s.events.filter((e) => e.systemId === systemId);
  const baseline = versions[0];
  const baseLoans = loans.filter((l) => l.modelVersionId === baseline?.id);
  const dset = new Set(s.overrides.filter((o) => DIRECTIONAL.has(o.kind)).map((o) => o.loanId));
  const rows = versions.map((mv, i) => {
    const ml = loans.filter((l) => l.modelVersionId === mv.id);
    const scores = ml.map((l) => l.aiScore!).filter((x) => x != null);
    const prev = i > 0 ? loans.filter((l) => l.modelVersionId === versions[i - 1].id) : [];
    const dir = ml.filter((l) => l.aiRec !== "refer");
    const approvedOut = ml.filter((l) => isApproved(l) && l.defaulted12m != null);
    const sysEvents = evs.filter((e) => e.modelVersion === mv.version && e.type === "ai_model_execution").length;
    return {
      mv, n: ml.length, approve: ml.length ? ml.filter((l) => l.aiRec === "approve").length / ml.length : NaN, decline: ml.length ? ml.filter((l) => l.aiRec === "decline").length / ml.length : NaN,
      refer: ml.length ? ml.filter((l) => l.aiRec === "refer").length / ml.length : NaN,
      override: dir.length ? dir.filter((l) => dset.has(l.id)).length / dir.length : NaN, meanScore: scores.length ? mean(scores) : NaN,
      psiCredit: prev.length ? psi(prev.map((l) => l.score), ml.map((l) => l.score), [620, 660, 700, 740, 780]) : null,
      psiScore: prev.length && scores.length ? psi(prev.map((l) => l.aiScore!).filter((x) => x != null), scores, [500, 560, 600, 640, 680, 720]) : null,
      auc: aucFor(ml), outcomes: approvedOut.length, defaultRate: approvedOut.length ? approvedOut.filter((l) => l.defaulted12m).length / approvedOut.length : NaN,
      missingExec: ml.length ? ml.filter((l) => l.missing.includes("ai_model_execution")).length / ml.length : 0, captured: sysEvents,
      thinFile: ml.length ? ml.filter((l) => l.thinFile).length / ml.length : NaN, docMismatch: ml.filter((l) => l.docAnalysis).length ? ml.filter((l) => (l.docAnalysis?.mismatchPct ?? 0) > 5).length / ml.filter((l) => l.docAnalysis).length : NaN,
      turnaroundP95: percentile(ml.filter((l) => l.aiAt > 0).map((l) => (l.aiAt - l.appAt) / 60_000), 0.95), errorRate: systemId === "AIS-002" ? 0.012 : 0.002 + i * 0.001,
      reasonMix: Object.entries(groupBy(ml.filter((l) => l.aiRec !== "approve"), (l) => l.aiReasonCodes[0]?.code || "none")).map(([k, v]) => ({ code: k, share: v.length / Math.max(1, ml.filter((l) => l.aiRec !== "approve").length) })).sort((a, b) => b.share - a.share),
    };
  });
  const months = Array.from(new Set(loans.map((l) => monthKey(l.appAt)))).sort();
  const trend = months.map((m) => { const ml = loans.filter((l) => monthKey(l.appAt) === m); const dir = ml.filter((l) => l.aiRec !== "refer"); return { month: m, approve: ml.length ? ml.filter((l) => l.aiRec === "approve").length / ml.length : 0, override: dir.length ? dir.filter((l) => dset.has(l.id)).length / dir.length : 0, n: ml.length, version: ml[0] ? MODEL_VERSIONS.find((v) => v.id === ml[ml.length - 1].modelVersionId)?.version : "" }; });
  const indicators: { label: string; value: string; status: "ok" | "review"; note: string }[] = [];
  const last = rows[rows.length - 1], prev = rows[rows.length - 2];
  if (last && prev) {
    const shift = last.approve - prev.approve;
    indicators.push({ label: "AI approval-rate shift vs prior version", value: (shift * 100).toFixed(1) + " pp", status: Math.abs(shift) >= th.approvalShiftPp ? "review" : "ok", note: "A shift can reflect applicant mix, policy changes or model behavior. Indicator only." });
    indicators.push({ label: "Population stability (credit score), PSI", value: last.psiCredit?.toFixed(3) ?? "—", status: (last.psiCredit ?? 0) >= th.psiAlert ? "review" : "ok", note: "Input population stability between versions." });
    indicators.push({ label: "Score distribution shift, PSI", value: last.psiScore?.toFixed(3) ?? "—", status: (last.psiScore ?? 0) >= th.psiAlert ? "review" : "ok", note: "Change in model output distribution." });
    indicators.push({ label: "Directional override rate", value: isFinite(last.override) ? (last.override * 100).toFixed(1) + "%" : "—", status: last.override >= th.overrideRateAlert ? "review" : "ok", note: "Rising overrides may indicate reviewers disagree with the model." });
  }
  return { versions, rows, trend, indicators, baselineN: baseLoans.length };
}

// ---------------- readiness ----------------
export function readiness(s: State, th: Thresholds) {
  const cov = coverageSummary(s, s.loans);
  const v = s.lastVerification;
  const highSys = s.aiSystems.filter((x) => (x.risk === "high" || x.risk === "critical"));
  const sysOk = highSys.filter((x) => x.status === "approved" && MODEL_VERSIONS.filter((m) => m.systemId === x.id && !m.retiredAt).every((m) => m.validation === "validated"));
  const critV = s.vendors.filter((x) => x.criticality === "critical" || x.criticality === "high");
  const vOk = critV.filter((x) => x.documents.every((d) => d.status === "current" || d.status === "expiring"));
  const oldOpen = s.alerts.filter((a) => a.status !== "closed" && (a.severity === "high" || a.severity === "critical") && DEMO_NOW - a.at > 30 * DAY);
  const pendingPol = s.policyVersions.filter((p) => p.status === "pending_approval");
  const aaIssues = s.loans.filter((l) => l.final === "declined" || l.final === "counteroffer").map((l) => aaAnalysis(s, l, th)).filter((x) => x && x.issues.some((i) => i.issue !== "ai_final_differ" && i.issue !== "pending_notice") && !x.review).length;
  const overdueC = s.complaints.filter((c) => c.status === "open" && c.dueAt < (c.receivedAt > DEMO_NOW ? Date.now() : DEMO_NOW));
  const crit = [
    { id: "coverage", label: "Audit coverage ≥ 99% of expected decision events", weight: 20, score: cov.pct >= 0.99 ? 1 : cov.pct >= 0.97 ? 0.5 : 0, value: (cov.pct * 100).toFixed(2) + "%", route: "/app/ledger?view=coverage" },
    { id: "integrity", label: "Integrity verification run with zero failures", weight: 15, score: v ? (v.failures.length === 0 ? 1 : 0) : 0, value: v ? `${v.failures.length} failure(s) on last run` : "Not run this session", route: "/app/ledger?view=integrity" },
    { id: "systems", label: "High/critical AI systems approved with current validation", weight: 15, score: highSys.length ? sysOk.length / highSys.length : 1, value: `${sysOk.length}/${highSys.length}`, route: "/app/inventory" },
    { id: "vendors", label: "Critical/high vendors with current documentation", weight: 10, score: critV.length ? vOk.length / critV.length : 1, value: `${vOk.length}/${critV.length}`, route: "/app/vendors" },
    { id: "findings", label: "No high/critical alerts open > 30 days", weight: 15, score: oldOpen.length === 0 ? 1 : oldOpen.length <= 3 ? 0.5 : 0, value: `${oldOpen.length} open`, route: "/app" },
    { id: "policies", label: "No policy approvals pending", weight: 5, score: pendingPol.length === 0 ? 1 : 0.5, value: `${pendingPol.length} pending`, route: "/app/policies" },
    { id: "aa", label: "Adverse action issues reviewed", weight: 10, score: aaIssues === 0 ? 1 : aaIssues < 20 ? 0.5 : 0, value: `${aaIssues} unreviewed issue(s)`, route: "/app/adverse-action" },
    { id: "complaints", label: "No complaints past response deadline", weight: 10, score: overdueC.length === 0 ? 1 : overdueC.length <= 2 ? 0.5 : 0, value: `${overdueC.length} overdue`, route: "/app/complaints" },
  ];
  const total = sum(crit.map((c) => c.weight * c.score));
  return { crit, total, max: sum(crit.map((c) => c.weight)) };
}

export function alertCounts(alerts: Alert[]) {
  return { open: alerts.filter((a) => a.status !== "closed").length, critical: alerts.filter((a) => a.status !== "closed" && a.severity === "critical").length };
}
