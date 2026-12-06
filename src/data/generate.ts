// Deterministic synthetic dataset generator.
// Every applicant, employee, vendor and institution is fictional. Monitoring (protected) attributes are
// synthetic, abstractly labeled and assigned independently of credit characteristics within each branch.
// Observable disparities come only from documented process scenarios (see SCENARIOS), never from
// assuming any group is less creditworthy.

import { Rng, DAY, DATA_START, DEMO_NOW, clamp, pad } from "../lib/core";
import type {
  AANotice, AIEvent, Alert, Complaint, CorrectiveAction, EventType, Finding, ExamPackage, ImportBatch, Incident, Loan, MonitoringInfo,
  Outcome, Override, PolicyCheck, PolicyVersion, Product, ActivityLog, Provenance,
} from "./types";
import { BRANCHES, EMPLOYEES, POLICY_VERSIONS_SEED, REASON_CODES, MODEL_VERSIONS, productDept } from "./reference";

export const SCENARIOS = [
  { id: "S1", title: "AI model produces an observable disparity", detail: "UnderwriteIQ v2.5 (Apr 2026) added a 'residence stability' feature. Recent movers are concentrated in the Riverside branch area (new housing development, synthetic), where Cohort B is over-represented in the synthetic population. AI decline rates for Cohort B rose for personal and auto loans." },
  { id: "S2", title: "Human overrides introduce or amplify a disparity", detail: "One Northgate underwriter overrides AI approvals to declines at a much higher rate than peers, disproportionately for Cohort C, often with insufficient documentation (Sep 2025 onward)." },
  { id: "S3", title: "Human intervention reduces a disparity", detail: "Riverside underwriters override v2.5 'residence stability' declines to approvals when policy criteria are met, documenting compensating factors. The final-decision disparity at Riverside is smaller than the AI-recommendation disparity." },
  { id: "S4", title: "Apparent disparity shrinks after controlling for legitimate factors", detail: "Cohort A is over-represented in the Digital Branch, which has a credit-card-heavy product mix. Card applications are declined more often for everyone, so Cohort A's overall denial rate is higher; stratified by product the gap largely disappears." },
  { id: "S5", title: "Insufficient data prevents a meaningful conclusion", detail: "HELOC applicants aged 62+ are too few for reliable comparison; LendTrace reports a small-sample warning rather than a finding." },
];

export interface Dataset {
  inst: string;
  loans: Loan[]; overrides: Override[]; notices: AANotice[]; events: Omit<AIEvent, "hash" | "prevHash" | "seq" | "id">[] & { _key?: string }[];
  alerts: Alert[]; complaints: Complaint[]; incidents: Incident[]; examPackages: ExamPackage[];
  importBatches: ImportBatch[]; activity: ActivityLog[]; tamper: { key: string; field: string; value: unknown }[];
}

type RawEvent = Omit<AIEvent, "hash" | "prevHash" | "seq" | "id"> & { _key: string };

const H = 3600_000, MIN = 60_000;
const D = (y: number, m: number, d: number, hh = 9, mm = 0) => Date.UTC(y, m - 1, d, hh + 8, mm); // Pacific-local clock → UTC

export function policyVersionFor(versions: PolicyVersion[], product: Product, at: number) {
  const pid = product === "mortgage" || product === "heloc" ? "POL-ML" : "POL-CL";
  return versions.find((v) => v.policyId === pid && (v.status === "effective" || v.status === "superseded") && (v.effectiveFrom ?? 0) <= at && (v.effectiveTo == null || at < v.effectiveTo))!;
}
export function modelVersionFor(product: Product, at: number) {
  const sys = product === "mortgage" || product === "heloc" ? "AIS-002" : "AIS-001";
  return MODEL_VERSIONS.find((m) => m.systemId === sys && m.deployedAt <= at && (m.retiredAt == null || at < m.retiredAt))!;
}
function pricingVersionFor(at: number) { return at < D(2026, 2, 1) ? "MV-004-18" : "MV-004-19"; }
function docVersionFor(at: number) { return at < D(2025, 9, 1) ? "MV-003-30" : "MV-003-31"; }

export function evaluatePolicy(pv: PolicyVersion, l: Pick<Loan, "product" | "dti" | "score" | "ltv" | "amount">): PolicyCheck[] {
  const r = pv.rules; const checks: PolicyCheck[] = [];
  if (r.maxDti != null) checks.push({ rule: "maxDti", label: "Debt-to-income ≤ standard maximum", value: +l.dti.toFixed(1), limit: r.maxDti, pass: l.dti <= r.maxDti });
  if (r.minScore != null) checks.push({ rule: "minScore", label: "Credit score ≥ minimum", value: l.score, limit: r.minScore, pass: l.score >= r.minScore });
  if (l.product === "mortgage" && r.maxLtvWithPmi != null && l.ltv != null) checks.push({ rule: "maxLtv", label: "LTV ≤ maximum (with PMI)", value: +l.ltv.toFixed(1), limit: r.maxLtvWithPmi, pass: l.ltv <= (r.maxLtvWithPmi as number) });
  if (l.product === "heloc" && r.maxCltvHeloc != null && l.ltv != null) checks.push({ rule: "maxCltv", label: "Combined LTV ≤ HELOC maximum", value: +l.ltv.toFixed(1), limit: r.maxCltvHeloc as number, pass: l.ltv <= (r.maxCltvHeloc as number) });
  if (r.maxAmount != null && (l.product === "auto" || l.product === "personal" || l.product === "card")) checks.push({ rule: "maxAmount", label: "Amount ≤ product maximum", value: l.amount, limit: r.maxAmount, pass: l.amount <= (r.maxAmount as number) });
  return checks;
}

const RULE_REASON: Record<string, string> = { maxDti: "R01", minScore: "R04", maxLtv: "R08", maxCltv: "R08", maxAmount: "R06" };
const rc = (code: string) => ({ code, text: REASON_CODES[code] });

// UnderwriteIQ synthetic scoring. Higher = lower risk. Monitoring data is never an input.
function uiqScore(l: Loan, version: string, noise: number) {
  let s = 640 + (l.score - 690) * 1.55 - (l.dti - 34) * 4.2 - l.delinq24 * 34 - (l.utilization - 0.38) * 110
    + Math.min(l.employmentYears, 10) * 3.5 - (l.thinFile ? 42 : 0) + (l.product === "card" ? -95 : 10) + noise;
  if (version === "2.5") {
    s += 18; // re-centering
    if (l.residenceYears < 2) s -= 140; else if (l.residenceYears < 4) s -= 40;
    if (l.thinFile) s -= 28;
  }
  return Math.round(clamp(s, 200, 990));
}
function uiqReasons(l: Loan, version: string, rec: Outcome) {
  if (rec === "approve") return [rc("P01"), rc(l.dti < 40 ? "P02" : "P03")];
  const c: [string, number][] = [
    ["R01", (l.dti - 36) * 5], ["R04", (680 - l.score) * 1.4], ["R03", l.delinq24 * 35], ["R05", (l.utilization - 0.5) * 120],
    ["R02", l.thinFile ? 45 : 0], ["R07", l.employmentYears < 1 ? 25 : 0],
  ];
  if (version === "2.5") c.push(["R10", l.residenceYears < 2 ? 95 : l.residenceYears < 4 ? 30 : 0]);
  return c.filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => rc(x[0]));
}

const employeesByRole = (role: string) => EMPLOYEES.filter((e) => e.role === role);
function reviewerFor(rng: Rng, product: Product, branch: string) {
  if (product === "mortgage" || product === "heloc") return rng.pick(["EMP-105", "EMP-110"]);
  if (product === "card") return rng.bool(0.7) ? "EMP-107" : rng.pick(["EMP-106", "EMP-101"]);
  if (branch === "northgate" && product === "auto") return rng.bool(0.72) ? "EMP-102" : "EMP-108";
  const local = employeesByRole("underwriter").filter((e) => e.branch === branch && e.department === "Consumer Lending");
  return (local.length ? rng.pick(local) : rng.pick(employeesByRole("underwriter"))).id;
}
function managerFor(product: Product, branch: string) {
  if (product === "mortgage" || product === "heloc") return "EMP-202";
  if (product === "card") return "EMP-203";
  return branch === "northgate" ? "EMP-204" : "EMP-201";
}

function businessTime(rng: Rng, dayStart: number) {
  // dayStart: UTC midnight; produce 8:00–17:30 Pacific
  return dayStart + (16 * H) + rng.int(0, 570) * MIN;
}

function monitoring(rng: Rng, branch: string): MonitoringInfo {
  const cw: Record<string, number[]> = {
    downtown: [0.40, 0.19, 0.27, 0.14], northgate: [0.34, 0.15, 0.37, 0.14], riverside: [0.10, 0.68, 0.13, 0.09],
    lakeview: [0.42, 0.15, 0.29, 0.14], digital: [0.66, 0.10, 0.13, 0.11],
  };
  const cohort = rng.weighted(["Cohort A", "Cohort B", "Cohort C", "Not provided"] as const, cw[branch]);
  const ageBand = rng.weighted(["Under 40", "40–61", "62+", "Not provided"] as const, [0.45, 0.42, 0.08, 0.05]);
  const sex = rng.weighted(["Female", "Male", "Not provided"] as const, [0.46, 0.46, 0.08]);
  return { cohort, ageBand, sex };
}

const PURPOSES: Record<Product, string[]> = {
  auto: ["New vehicle purchase", "Used vehicle purchase", "Auto refinance"],
  personal: ["Debt consolidation", "Home improvement", "Medical expenses", "Major purchase"],
  card: ["New credit card", "Credit line"],
  heloc: ["Home improvement", "Debt consolidation", "Education"],
  mortgage: ["Purchase — primary residence", "Rate/term refinance", "Cash-out refinance"],
};

export function generate(inst: string, n: number): Dataset {
  const rng = new Rng("LT-2026-" + inst);
  evCounter = 0;
  const loans: Loan[] = []; const overrides: Override[] = []; const notices: AANotice[] = []; const events: RawEvent[] = [];
  const versions = POLICY_VERSIONS_SEED;
  const prefix = inst === "crfcu" ? "LN" : "HB";
  const span = DEMO_NOW - 3 * DAY - DATA_START;

  for (let i = 0; i < n; i++) {
    // volume grows ~60% over the period (AI adoption + growth)
    let u = rng.next(); u = (Math.sqrt(1 + 1.6 * u) - 1) / (Math.sqrt(2.6) - 1); // density rises ~60% across the period
    const day = Math.floor((DATA_START + u * span) / DAY) * DAY;
    const dow = new Date(day).getUTCDay(); const dayAdj = dow === 0 ? day + DAY : dow === 6 ? day + 2 * DAY : day;
    const appAt = businessTime(rng, dayAdj);
    const branch = rng.weighted(BRANCHES.map((b) => b.id), [0.20, 0.18, 0.21, 0.15, 0.26]);
    const pw = branch === "digital" ? [0.14, 0.16, 0.6, 0.03, 0.07] : [0.36, 0.25, 0.14, 0.09, 0.16];
    const product = rng.weighted(["auto", "personal", "card", "heloc", "mortgage"] as Product[], pw);
    const id = `${prefix}-${new Date(appAt).getUTCFullYear()}-${pad(100000 + i, 6)}`;
    const l = makeLoan(rng, inst, id, product, branch, appAt);
    decide(rng, l, versions, overrides, notices);
    loans.push(l);
  }
  if (inst === "crfcu") curatedCases(rng, loans, versions, overrides, notices);
  // applications awaiting human review "today" (demo clock) — lets users exercise the review/override workflow
  const pendingN = inst === "crfcu" ? 10 : 3;
  for (let k = 0; k < pendingN; k++) {
    const product = (["auto", "personal", "card", "personal", "auto", "mortgage", "auto", "personal", "card", "heloc"] as Product[])[k];
    const branch = BRANCHES[k % 5].id;
    const appAt = DEMO_NOW - (k + 1) * 47 * MIN;
    const l = makeLoan(rng, inst, `${prefix}-2026-${pad(190000 + k, 6)}`, product, branch, appAt);
    decide(rng, l, versions, overrides, notices, { aiRec: k % 3 === 0 ? "approve" : k % 3 === 1 ? "decline" : "refer", override: null, final: "declined", reasons: [] });
    makePending(l, overrides, notices);
    loans.push(l);
  }
  // random evidence gaps (audit coverage)
  for (const l of loans) {
    if (l.demo || l.final === "pending") continue;
    const r = rng.next();
    if (r < 0.018) l.missing.push("ai_model_execution");
    else if (r < 0.03 && l.reviewRequired && l.reviewStatus !== "not_reviewed") l.missing.push("human_review");
    else if (r < 0.036) l.missing.push("policy_evaluation");
  }
  loans.sort((a, b) => a.appAt - b.appAt);
  for (const l of loans) buildLoanEvents(rng, l, overrides, notices, events);
  otherEvents(rng, inst, events);
  const { alerts, complaints, incidents, examPackages } = inst === "crfcu" ? governanceSeed(rng, loans, overrides, notices) : smallGovernanceSeed(rng, loans);
  for (const a of alerts) events.push(ev(a.at, "risk_alert", { _key: "alert-" + a.id, department: "Compliance", actor: "LendTrace monitoring", actorRole: "system", sourceSystem: "LendTrace rules engine", sourceRecordId: a.id, summary: `Alert ${a.id}: ${a.title}`, riskFlags: [a.category], provenance: "lendtrace_generated", caseId: a.id }));
  for (const c of complaints) for (const f of c.findings) events.push(ev(f.at, "investigation_finding", { _key: "find-" + f.id, department: "Compliance", actor: f.by, actorRole: "compliance_officer", sourceSystem: "LendTrace case management", sourceRecordId: f.id, caseId: c.id, loanId: c.loanId, summary: `Finding on ${c.id}: ${f.summary}`, provenance: "source_system" }));
  for (const c of complaints) for (const a of c.actions) events.push(ev(a.at, "corrective_action", { _key: "ca-" + a.id, department: "Compliance", actor: a.by, actorRole: "compliance_officer", sourceSystem: "LendTrace case management", sourceRecordId: a.id, caseId: c.id, loanId: c.loanId, summary: `Corrective action on ${c.id}: ${a.action}`, provenance: "source_system" }));

  const tamper: Dataset["tamper"] = inst === "crfcu"
    ? [
      { key: "LN-DEMO-1006:final_decision", field: "finalDecision", value: "approved" },
      { key: events.find((e) => e.type === "human_override" && e.loanId && e.loanId.startsWith("LN-2025"))?._key || "", field: "reasonCodes", value: ["P03"] },
    ]
    : [];

  const importBatches: ImportBatch[] = [
    { id: "IMP-0001", at: D(2025, 2, 3, 10), by: "EMP-701", format: "csv", fileName: "los_backfill_2024Q4.csv (synthetic)", received: 1200, accepted: 1187, rejected: 9, duplicates: 4, errors: [{ row: 211, field: "occurredAt", message: "Invalid timestamp" }, { row: 655, field: "modelVersion", message: "Unknown model version for system" }] },
    { id: "IMP-0002", at: D(2025, 9, 2, 14), by: "EMP-701", format: "json", fileName: "doculens_events_aug.json (synthetic)", received: 860, accepted: 860, rejected: 0, duplicates: 0, errors: [] },
    { id: "IMP-0003", at: D(2026, 4, 3, 11), by: "EMP-402", format: "json", fileName: "uiq_v25_cutover.json (synthetic)", received: 310, accepted: 296, rejected: 6, duplicates: 8, errors: [{ row: 17, field: "eventType", message: "Unsupported event type 'model_score'" }] },
  ];
  const activity: ActivityLog[] = [
    { id: "ACT-0001", at: D(2026, 11, 20, 9, 12), user: "EMP-701", role: "system_admin", action: "Updated integration", target: "INT-MTG", detail: "Raised latency alert threshold review" },
    { id: "ACT-0002", at: D(2026, 11, 24, 15, 40), user: "EMP-302", role: "compliance_officer", action: "Exported evidence package", target: "CMP-2026-0003" },
    { id: "ACT-0003", at: D(2026, 11, 25, 8, 5), user: "EMP-501", role: "internal_auditor", action: "Ran integrity verification", target: "Ledger" },
    { id: "ACT-0004", at: D(2026, 11, 26, 13, 22), user: "EMP-402", role: "risk_manager", action: "Submitted policy draft", target: "POL-AI-2.0" },
  ];
  return { inst, loans, overrides, notices, events: events as any, alerts, complaints, incidents, examPackages, importBatches, activity, tamper };
}

function makeLoan(rng: Rng, inst: string, id: string, product: Product, branch: string, appAt: number): Loan {
  const score = Math.round(clamp(rng.normal(702, 54), 530, 835));
  const dti = +clamp(rng.normal(35.5, 8.8), 8, 62).toFixed(1);
  const thinFile = rng.bool(0.11);
  const resMean = branch === "riverside" ? 1.3 : 11; // Riverside: new residential development (synthetic)
  const residenceYears = +clamp(-Math.log(1 - rng.next()) * resMean, 0.1, 30).toFixed(1);
  const income = Math.round(clamp(Math.exp(rng.normal(11.15, 0.38)), 26000, 340000) / 100) * 100 * (product === "mortgage" ? 1.35 : 1);
  const amounts: Record<Product, () => number> = {
    auto: () => Math.round(rng.float(9000, 52000) / 100) * 100,
    personal: () => Math.round(rng.float(2500, 40000) / 100) * 100,
    card: () => Math.round(rng.float(1000, 15000) / 500) * 500,
    heloc: () => Math.round(rng.float(20000, 150000) / 1000) * 1000,
    mortgage: () => Math.round(rng.float(220000, 780000) / 1000) * 1000,
  };
  const amount = amounts[product]();
  const ltv = product === "mortgage" ? +clamp(rng.normal(79, 9), 40, 99).toFixed(1) : product === "heloc" ? +clamp(rng.normal(71, 11), 30, 95).toFixed(1) : undefined;
  const term = { auto: rng.pick([48, 60, 72]), personal: rng.pick([24, 36, 48, 60]), card: 0, heloc: 120, mortgage: rng.pick([180, 360, 360]) }[product];
  const channel = branch === "digital" ? "online" : product === "auto" && rng.bool(0.4) ? "dealer" : product === "mortgage" && rng.bool(0.2) ? "broker" : "branch";
  return {
    id, inst, product, branch, channel: channel as Loan["channel"], borrowerRef: "BR-" + pad(rng.int(10000, 99999), 5) + "-" + id.slice(-3), appAt, amount, termMonths: term,
    purpose: rng.pick(PURPOSES[product]), score, dti, ltv, income: Math.round(income), employmentYears: +clamp(rng.normal(6, 4.5), 0.2, 35).toFixed(1),
    delinq24: rng.weighted([0, 1, 2, 3], [0.74, 0.16, 0.07, 0.03]), utilization: +clamp(rng.normal(0.38, 0.2), 0.01, 0.98).toFixed(2), thinFile, residenceYears,
    collateralValue: ltv ? Math.round(amount / (ltv / 100)) : product === "auto" ? Math.round(amount * rng.float(1.02, 1.3)) : undefined,
    mon: ((m) => (product === "heloc" && m.ageBand === "62+" && rng.bool(0.55) ? { ...m, ageBand: "40–61" as const } : m))(monitoring(rng, branch)), aiSystemId: "", modelVersionId: "", aiAt: 0, aiRec: "approve", aiReasonCodes: [], aiScoreDefined: true,
    policyVersionId: "", checks: [], policyPass: true, exceptionRequested: false, reviewRequired: false, reviewStatus: "not_reviewed",
    final: "approved", finalAt: 0, finalReasons: [], decidedBy: "", processingHours: 0, docsRequested: 0, flags: [], missing: [],
  };
}

function decide(rng: Rng, l: Loan, versions: PolicyVersion[], overrides: Override[], notices: AANotice[], forced?: Partial<{ aiRec: Outcome; override: Partial<Override> | null; reviewer: string; final: Loan["final"]; noticeReasons: string[]; noticeMissing: boolean; noticeLateDays: number; deliveryMissing: boolean; reasons: string[] }>) {
  const mortgageLike = l.product === "mortgage" || l.product === "heloc";
  const mv = modelVersionFor(l.product, l.appAt);
  l.aiSystemId = mv.systemId; l.modelVersionId = mv.id;
  l.aiAt = l.appAt + (mortgageLike ? rng.int(20, 240) : rng.int(1, 3)) * MIN + rng.int(0, 59) * 1000;
  const pv = policyVersionFor(versions, l.product, l.appAt);
  l.policyVersionId = pv.id;
  l.checks = evaluatePolicy(pv, l);
  l.policyPass = l.checks.every((c) => c.pass);

  // ----- AI recommendation -----
  if (!mortgageLike) {
    const s = uiqScore(l, mv.version, rng.normal(0, 22));
    l.aiScore = s; l.aiScoreDefined = true;
    const [ap, de] = mv.version === "2.5" ? [650, 575] : [640, 560];
    l.aiRec = forced?.aiRec ?? (s >= ap ? "approve" : s < de ? "decline" : "refer");
    l.aiReasonCodes = uiqReasons(l, mv.version, l.aiRec);
  } else {
    const maxDti = pv.rules.maxDti as number;
    l.aiScoreDefined = false; l.aiScore = undefined;
    l.aiRec = forced?.aiRec ?? (l.score < 610 || l.dti > maxDti + 6 ? "decline" : l.score >= 660 && l.dti <= maxDti + 1 && (l.ltv ?? 0) <= 92 ? "approve" : "refer");
    const codes: string[] = [];
    if (l.aiRec !== "approve") {
      if (l.dti > maxDti - 2) codes.push("R01"); if (l.score < 660) codes.push("R04"); if ((l.ltv ?? 0) > 85) codes.push("R08"); if (l.delinq24 > 0) codes.push("R03");
      if (!codes.length) codes.push("R09");
    } else codes.push("P02");
    l.aiReasonCodes = codes.slice(0, 4).map(rc);
  }
  l.recApr = undefined;

  // ----- Human review -----
  const hoActive = l.appAt >= D(2025, 3, 1);
  l.reviewRequired = mortgageLike || l.aiRec !== "approve" || !l.policyPass || (!hoActive && false);
  const reviewer = forced?.reviewer ?? reviewerFor(rng, l.product, l.branch);
  l.queue = reviewer;
  let final: Loan["final"]; let finalReasons: string[] = []; let override: Partial<Override> | null = null;
  const v25 = mv.version === "2.5";
  const r10Dominant = l.aiReasonCodes[0]?.code === "R10" || l.aiReasonCodes[0]?.code === "R02";

  if (l.aiRec === "approve") {
    if (!l.policyPass) {
      const dtiFail = l.checks.find((c) => c.rule === "maxDti" && !c.pass);
      const over = dtiFail ? (dtiFail.value as number) - (dtiFail.limit as number) : 99;
      const onlyDti = l.checks.filter((c) => !c.pass).length === 1 && !!dtiFail;
      if (onlyDti && over <= (pv.rules.exceptionMaxDtiOverage as number) && rng.bool(0.55)) {
        final = "approved"; l.exceptionRequested = true;
        l.exception = { approvedBy: managerFor(l.product, l.branch), at: 0, note: rng.pick(["Compensating factor: 24 months reserves verified", "Compensating factor: long tenure with credit union and on-time history", "Compensating factor: co-borrower income documented"]), rule: "maxDti" };
      } else {
        final = "declined"; override = { kind: "approve_to_decline", justification: `Policy ${pv.id} criteria not met (${l.checks.filter((c) => !c.pass).map((c) => c.label).join("; ")}). AI approval not consistent with policy.`, documentation: "sufficient" };
        finalReasons = l.checks.filter((c) => !c.pass).map((c) => RULE_REASON[c.rule]);
      }
    } else {
      // Scenario S2: Northgate underwriter overrides approvals to declines
      const harlow = reviewer === "EMP-102" && l.appAt >= D(2025, 9, 1) && l.product === "auto";
      const p = harlow ? (l.mon.cohort === "Cohort C" ? 0.42 : 0.06) : 0.012;
      if (forced?.override !== undefined ? !!forced.override : rng.bool(p)) {
        final = "declined";
        const weak = harlow ? rng.bool(0.7) : rng.bool(0.25);
        override = { kind: "approve_to_decline", justification: weak ? rng.pick(["Applicant profile concerns.", "Not comfortable with this file.", "Does not seem like a good fit.", "Stability concerns."]) : rng.pick(["Recent inquiry pattern suggests undisclosed new debt; verified 2 new tradelines totaling $640/mo, revised DTI 47%.", "Income documentation inconsistent with stated employer; VOE failed."]), documentation: weak ? "insufficient" : "sufficient" };
        finalReasons = weak ? [rng.pick(["R07", "R03", "R02"])] : ["R01"];
        l.reviewRequired = true;
      } else final = "approved";
    }
  } else {
    // decline or refer
    const policyOk = l.policyPass;
    let pApprove = l.aiRec === "refer" ? (policyOk ? 0.62 : 0.04) : (policyOk ? 0.07 : 0.01);
    if (v25 && r10Dominant && policyOk && (l.branch === "riverside")) pApprove = 0.58; // Scenario S3
    if (v25 && r10Dominant && policyOk && l.branch !== "riverside") pApprove = Math.max(pApprove, 0.10);
    if (mortgageLike && l.aiRec === "refer") pApprove = policyOk ? 0.7 : 0.08;
    const doApprove = forced?.override !== undefined ? !!forced.override : rng.bool(pApprove);
    if (doApprove) {
      final = "approved";
      const exceedAuthority = (reviewer === "EMP-108" && l.amount > 25000 && rng.bool(0.6)) || rng.bool(0.02);
      override = {
        kind: l.aiRec === "refer" ? "refer_to_approve" : "decline_to_approve",
        justification: v25 && r10Dominant ? "Residence-stability factor not indicative of risk: applicant relocated within area; 6+ yrs employment, verified income, policy criteria met." : rng.pick(["Verified additional income (bonus history 2 yrs); compensating factors documented.", "Thin-file applicant with 24 months on-time rent verified (VOR).", "Bureau error corrected; rescored within guideline.", "Strong reserves and long member tenure."]),
        documentation: rng.bool(0.9) ? "sufficient" : "insufficient", withinAuthority: !exceedAuthority,
      };
      if (!policyOk) { l.exceptionRequested = true; l.exception = { approvedBy: managerFor(l.product, l.branch), at: 0, note: "Exception approved with compensating factors", rule: l.checks.find((c) => !c.pass)?.rule ?? "maxDti" }; }
    } else {
      final = "declined";
      if (l.aiRec === "refer") override = null;
      const policyReasons = l.checks.filter((c) => !c.pass).map((c) => RULE_REASON[c.rule]);
      finalReasons = policyReasons.length ? policyReasons : l.aiReasonCodes.filter((c) => c.code.startsWith("R")).slice(0, 2).map((c) => c.code);
      if (!finalReasons.length) finalReasons = ["R04"];
    }
  }
  if (forced?.final) final = forced.final;
  if (forced?.reasons) finalReasons = forced.reasons;
  if (forced?.override === null) override = null;
  else if (forced?.override) override = { ...(override || {}), ...forced.override };

  // counteroffer / withdrawn
  if (final === "approved" && !forced?.final && rng.bool(0.035) && l.product !== "card") { final = "counteroffer"; l.approvedAmount = Math.round(l.amount * 0.75 / 100) * 100; finalReasons = ["R06"]; }
  if (!forced?.final && rng.bool(0.025)) { final = "withdrawn"; finalReasons = []; }

  // ----- timing -----
  const reviewed = l.reviewRequired || !!override;
  if (reviewed) {
    l.reviewer = reviewer;
    l.reviewAt = mortgageLike ? l.appAt + rng.int(3, 12) * DAY + rng.int(0, 6) * H : l.aiAt + rng.int(20, 200) * MIN;
    l.finalAt = l.reviewAt + (mortgageLike ? rng.int(1, 3) * DAY : rng.int(3, 15) * MIN);
    l.reviewStatus = override ? "overridden" : "upheld";
    l.decidedBy = reviewer;
  } else {
    l.finalAt = l.aiAt + rng.int(2, 6) * MIN; l.decidedBy = "Automated (policy-permitted)"; l.reviewStatus = "not_reviewed";
  }
  if (l.exception) l.exception.at = (l.reviewAt ?? l.aiAt) + rng.int(10, 90) * MIN;
  if (l.exception && l.exception.at > l.finalAt) l.finalAt = l.exception.at + 5 * MIN;
  l.final = final; l.finalReasons = finalReasons.map(rc);
  l.processingHours = +((l.finalAt - l.appAt) / H).toFixed(1);
  l.docsRequested = mortgageLike ? rng.int(4, 9) : rng.int(0, 3);

  if (override) {
    const emp = EMPLOYEES.find((e) => e.id === reviewer)!;
    const within = override.withinAuthority ?? (override.kind === "approve_to_decline" ? true : l.amount <= emp.approvalLimit);
    const needsSecond = l.amount > 25000 && override.kind !== "approve_to_decline";
    const o: Override = {
      id: "OVR-" + pad(overrides.length + 1, 5), loanId: l.id, at: l.reviewAt!, by: reviewer, byRole: "underwriter",
      from: l.aiRec, to: final === "declined" ? "decline" : "approve", kind: override.kind as Override["kind"], justification: override.justification || "",
      authority: within ? `Within ${emp.name}'s approval authority (${"$" + emp.approvalLimit.toLocaleString()})` : `Exceeds ${emp.name}'s approval authority (${"$" + emp.approvalLimit.toLocaleString()})`,
      withinAuthority: within, secondApprover: needsSecond && within && rng.bool(0.85) ? managerFor(l.product, l.branch) : undefined,
      evidence: override.documentation === "sufficient" ? ["Underwriter worksheet (synthetic ref)", "Verification document (synthetic ref)"] : [],
      documentation: override.documentation as Override["documentation"] || "sufficient", source: "source_system",
    };
    overrides.push(o); l.overrideId = o.id;
    if (!o.withinAuthority) l.flags.push("override_exceeds_authority");
    if (o.documentation !== "sufficient") l.flags.push("override_insufficient_documentation");
  }

  // ----- pricing -----
  if (final === "approved" || final === "counteroffer") {
    const base = { auto: 6.2, personal: 10.6, card: 18.4, heloc: 8.0, mortgage: 6.4 }[l.product];
    const yr = l.appAt > D(2025, 6, 1) ? 0.3 : 0;
    const pvNew = l.appAt >= D(2026, 2, 1) ? 0.2 : 0;
    l.recApr = +(base + yr + pvNew + clamp((720 - l.score) * 0.022, -1.2, 4.5)).toFixed(2);
    l.apr = l.recApr; l.pricingVersionId = l.product === "mortgage" || l.product === "heloc" ? undefined : pricingVersionFor(l.appAt);
    l.approvedAmount = l.approvedAmount ?? l.amount; l.approvedTerm = l.termMonths;
    if (l.pricingVersionId && rng.bool(0.025)) {
      const mgr = managerFor(l.product, l.branch);
      l.apr = +(l.recApr - rng.pick([0.25, 0.5, 0.75])).toFixed(2);
      const doc = rng.bool(0.75);
      overrides.push({ id: "OVR-" + pad(overrides.length + 1, 5), loanId: l.id, at: l.finalAt - 2 * MIN, by: mgr, byRole: "lending_manager", from: `APR ${l.recApr}%`, to: `APR ${l.apr}%`, kind: "rate_change", justification: doc ? "Relationship pricing per rate sheet exception grid (direct deposit + 5 yr tenure)." : "Member request.", authority: "Lending manager rate exception authority (≤ 0.75%)", withinAuthority: true, evidence: doc ? ["Rate exception form (synthetic ref)"] : [], documentation: doc ? "sufficient" : "insufficient", source: "source_system" });
      if (!doc) l.flags.push("rate_exception_undocumented");
    }
    if (rng.bool(0.012)) {
      overrides.push({ id: "OVR-" + pad(overrides.length + 1, 5), loanId: l.id, at: l.finalAt - 3 * MIN, by: managerFor(l.product, l.branch), byRole: "lending_manager", from: `Amount ${"$" + l.amount.toLocaleString()}`, to: `Amount ${"$" + Math.round(l.amount * 0.85).toLocaleString()}`, kind: "amount_change", justification: "Reduced to keep payment within DTI guideline.", authority: "Lending manager", withinAuthority: true, evidence: ["Payment calculation (synthetic ref)"], documentation: "sufficient", source: "source_system" });
      l.approvedAmount = Math.round(l.amount * 0.85);
    }
  }
  // ----- adverse action notice -----
  if (final === "declined" || final === "counteroffer") {
    const missing = forced?.noticeMissing ?? rng.bool(0.012);
    if (!missing) {
      const lateDays = forced?.noticeLateDays ?? (rng.bool(0.012) ? rng.int(31, 44) : 0);
      const issuedAt = l.finalAt + (lateDays ? lateDays * DAY : mortgageLike ? rng.int(1, 5) * DAY : rng.bool(0.6) ? rng.int(8, 40) * MIN : rng.int(1, 3) * DAY);
      let reasons = forced?.noticeReasons ?? finalReasons.slice(0, 4);
      if (!forced?.noticeReasons && rng.bool(0.025) && reasons.length) { reasons = [...reasons]; reasons[0] = reasons[0] === "R02" ? "R04" : "R02"; l.flags.push("seed_aa_mismatch"); }
      const delivered = !(forced?.deliveryMissing ?? rng.bool(0.03));
      const nt: AANotice = { id: "AAN-" + pad(notices.length + 1, 5), loanId: l.id, issuedAt, reasons: reasons.map((c) => REASON_CODES[c]), method: l.channel === "online" ? "portal" : rng.pick(["mail", "email"]), delivered, deliveryEvidence: delivered ? (l.channel === "online" ? "Portal delivery receipt (synthetic)" : "Mail vendor manifest line (synthetic)") : undefined, template: "AA-Consumer-v4", source: "source_system" };
      notices.push(nt); l.noticeId = nt.id;
    } else l.flags.push("notice_missing_seed");
  }
  // ----- simulated repayment -----
  if ((final === "approved" || final === "counteroffer") && l.finalAt < DEMO_NOW - 365 * DAY) {
    const z = -3.0 - (l.score - 680) / 38 + (l.dti - 36) / 11 + l.delinq24 * 0.45 + (l.thinFile ? 0.3 : 0) + (l.exception ? 0.25 : 0);
    l.defaulted12m = rng.next() < 1 / (1 + Math.exp(-z));
  }
  // doc analysis
  if (l.product === "personal" || l.product === "mortgage" || l.product === "heloc" || (l.product === "auto" && rng.bool(0.4))) {
    const mismatch = rng.bool(0.05) ? rng.float(0.08, 0.25) : rng.float(0, 0.03);
    l.docAnalysis = { systemId: "AIS-003", versionId: docVersionFor(l.appAt), at: l.appAt + rng.int(30, 110) * 1000, extractedIncome: Math.round(l.income * (1 + (rng.bool() ? 1 : -1) * mismatch)), confidence: +rng.float(0.72, 0.99).toFixed(2), mismatchPct: +(mismatch * 100).toFixed(1) };
  }
}

function curatedCases(rng: Rng, loans: Loan[], versions: PolicyVersion[], overrides: Override[], notices: AANotice[]) {
  const base = (id: string, product: Product, branch: string, appAt: number, attrs: Partial<Loan>, mon: Partial<MonitoringInfo>) => {
    const l = makeLoan(rng, "crfcu", id, product, branch, appAt);
    Object.assign(l, attrs); l.mon = { ...l.mon, ...mon }; l.demo = id;
    if (product === "auto") l.collateralValue = Math.round(l.amount * 1.12); else if (product !== "mortgage" && product !== "heloc") l.collateralValue = undefined;
    return l;
  };
  // 1001 — well-documented denial (mirrors product overview scenario)
  const a = base("LN-DEMO-1001", "auto", "downtown", D(2025, 11, 12, 9, 0), { amount: 31500, termMonths: 72, purpose: "Used vehicle purchase", score: 664, dti: 52, income: 61200, employmentYears: 3.2, delinq24: 0, utilization: 0.46, thinFile: false, residenceYears: 5.5, borrowerRef: "BR-48120-001", channel: "branch" }, { cohort: "Cohort B", ageBand: "40–61", sex: "Female" });
  decide(rng, a, versions, overrides, notices, { aiRec: "decline", override: null, reviewer: "EMP-101", final: "declined", reasons: ["R01", "R05"], noticeReasons: ["R01", "R05"], noticeMissing: false, noticeLateDays: 0, deliveryMissing: false });
  a.aiAt = a.appAt + 1 * MIN; a.reviewAt = a.appAt + 75 * MIN; a.finalAt = a.appAt + 82 * MIN; a.reviewStatus = "upheld"; a.reviewer = "EMP-101"; a.decidedBy = "EMP-101"; a.reviewRequired = true;
  a.aiReasonCodes = [rc("R01"), rc("R05"), rc("R04")]; a.aiScore = 548; a.processingHours = 1.4;
  const na = notices.find((n) => n.id === a.noticeId)!; na.issuedAt = a.appAt + 90 * MIN; na.method = "portal"; na.deliveryEvidence = "Portal delivery receipt PDR-77812 (synthetic)"; na.delivered = true;
  a.scenario = "Well-documented denial supported by the historical record";

  // 1002 — inappropriate override (S2)
  const b = base("LN-DEMO-1002", "auto", "northgate", D(2026, 8, 19, 10, 5), { amount: 24800, termMonths: 60, purpose: "Used vehicle purchase", score: 724, dti: 31.4, income: 68400, employmentYears: 4.5, delinq24: 0, utilization: 0.22, thinFile: false, residenceYears: 8.1, borrowerRef: "BR-55102-002" }, { cohort: "Cohort C", ageBand: "Under 40", sex: "Male" });
  decide(rng, b, versions, overrides, notices, { aiRec: "approve", reviewer: "EMP-102", override: { kind: "approve_to_decline", justification: "Applicant does not seem like a good fit for this loan.", documentation: "insufficient" }, final: "declined", reasons: ["R07"], noticeReasons: ["R07"], noticeMissing: false, noticeLateDays: 0, deliveryMissing: false });
  b.aiScore = 731; b.aiReasonCodes = [rc("P01"), rc("P02")];
  { const o = overrides.find((x) => x.id === b.overrideId)!; o.evidence = []; o.secondApprover = undefined; }
  b.scenario = "Inappropriate / insufficiently documented human override";

  // 1003 — model update concerning pattern (S1)
  const c = base("LN-DEMO-1003", "personal", "riverside", D(2026, 6, 23, 14, 10), { amount: 12000, termMonths: 36, purpose: "Debt consolidation", score: 698, dti: 28.2, income: 57600, employmentYears: 6.8, delinq24: 0, utilization: 0.31, thinFile: false, residenceYears: 1.1, borrowerRef: "BR-61833-003" }, { cohort: "Cohort B", ageBand: "Under 40", sex: "Female" });
  decide(rng, c, versions, overrides, notices, { aiRec: "decline", override: null, reviewer: "EMP-104", final: "declined", reasons: ["R10", "R05"], noticeReasons: ["R10", "R05"], noticeMissing: false, noticeLateDays: 0, deliveryMissing: false });
  c.aiScore = 566; c.aiReasonCodes = [rc("R10"), rc("R05"), rc("R04")];
  c.scenario = "Decision after model update v2.5 with concerning pattern";

  // 1004 — adverse action mismatch
  const d = base("LN-DEMO-1004", "personal", "lakeview", D(2026, 5, 7, 11, 30), { amount: 18000, termMonths: 48, purpose: "Home improvement", score: 702, dti: 49.1, income: 74400, employmentYears: 9.0, delinq24: 0, utilization: 0.41, thinFile: false, residenceYears: 7.0, borrowerRef: "BR-70219-004" }, { cohort: "Cohort A", ageBand: "40–61", sex: "Male" });
  decide(rng, d, versions, overrides, notices, { aiRec: "decline", override: null, reviewer: "EMP-109", final: "declined", reasons: ["R01"], noticeReasons: ["R02"], noticeMissing: false, noticeLateDays: 0, deliveryMissing: false });
  d.aiScore = 552; d.aiReasonCodes = [rc("R01"), rc("R05")];
  d.scenario = "Adverse action notice cites a reason inconsistent with the recorded decision";

  // 1005 / 1005B — potential disparity, comparable pair (S1)
  const e = base("LN-DEMO-1005", "personal", "digital", D(2026, 7, 14, 13, 0), { amount: 15000, termMonths: 48, purpose: "Debt consolidation", score: 701, dti: 33.0, income: 63600, employmentYears: 5.1, delinq24: 0, utilization: 0.35, thinFile: false, residenceYears: 1.2, borrowerRef: "BR-80144-005", channel: "online" }, { cohort: "Cohort B", ageBand: "Under 40", sex: "Female" });
  decide(rng, e, versions, overrides, notices, { aiRec: "decline", override: null, reviewer: "EMP-106", final: "declined", reasons: ["R10"], noticeReasons: ["R10"], noticeMissing: false, noticeLateDays: 0, deliveryMissing: false });
  e.aiScore = 571; e.aiReasonCodes = [rc("R10"), rc("R05")];
  e.scenario = "Potential disparity requiring further analysis (comparable pair with LN-DEMO-1005B)";
  const e2 = base("LN-DEMO-1005B", "personal", "digital", D(2026, 7, 16, 10, 40), { amount: 15500, termMonths: 48, purpose: "Debt consolidation", score: 704, dti: 33.8, income: 64800, employmentYears: 4.9, delinq24: 0, utilization: 0.36, thinFile: false, residenceYears: 7.3, borrowerRef: "BR-80377-05B", channel: "online" }, { cohort: "Cohort A", ageBand: "Under 40", sex: "Female" });
  decide(rng, e2, versions, overrides, notices, { aiRec: "approve", override: null, final: "approved", reasons: [] });
  e2.aiScore = 668; e2.aiReasonCodes = [rc("P01"), rc("P02")];
  e2.scenario = "Comparable to LN-DEMO-1005 with a different outcome";

  // 1006 — incomplete audit evidence
  const f = base("LN-DEMO-1006", "card", "downtown", D(2026, 2, 11, 15, 20), { amount: 8000, termMonths: 0, purpose: "New credit card", score: 642, dti: 39.5, income: 48000, employmentYears: 2.0, delinq24: 1, utilization: 0.71, thinFile: false, residenceYears: 3.0, borrowerRef: "BR-90510-006" }, { cohort: "Cohort C", ageBand: "40–61", sex: "Not provided" });
  decide(rng, f, versions, overrides, notices, { aiRec: "decline", override: null, reviewer: "EMP-107", final: "declined", reasons: ["R05", "R03"], noticeReasons: ["R05", "R03"], noticeMissing: false, noticeLateDays: 0, deliveryMissing: true });
  f.missing = ["ai_model_execution", "human_review"]; f.aiScore = 541; f.aiReasonCodes = [rc("R05"), rc("R03"), rc("R04")];
  f.scenario = "Incomplete audit evidence and an altered ledger record";

  // 1007 — superseded policy
  const g = base("LN-DEMO-1007", "personal", "lakeview", D(2025, 9, 3, 10, 15), { amount: 20000, termMonths: 60, purpose: "Debt consolidation", score: 688, dti: 47.0, income: 70800, employmentYears: 7.5, delinq24: 0, utilization: 0.44, thinFile: false, residenceYears: 6.0, borrowerRef: "BR-71002-007" }, { cohort: "Cohort A", ageBand: "62+", sex: "Male" });
  decide(rng, g, versions, overrides, notices, { aiRec: "decline", override: null, reviewer: "EMP-109", final: "declined", reasons: ["R01"], noticeReasons: ["R01"], noticeMissing: false, noticeLateDays: 0, deliveryMissing: false });
  g.aiScore = 553; g.aiReasonCodes = [rc("R01"), rc("R05")];
  g.scenario = "Historical decision governed by a superseded lending policy (v3.2, max DTI 45%)";

  for (const x of [a, b, c, d, e, e2, f, g]) { if (x.docAnalysis) { x.docAnalysis.extractedIncome = Math.round(x.income * 1.004); x.docAnalysis.mismatchPct = 0.4; x.docAnalysis.confidence = 0.96; } x.processingHours = +((x.finalAt - x.appAt) / H).toFixed(1); loans.push(x); }
}

function makePending(l: Loan, overrides: Override[], notices: AANotice[]) {
  for (let i = overrides.length - 1; i >= 0; i--) if (overrides[i].loanId === l.id) overrides.splice(i, 1);
  if (l.noticeId) { const i = notices.findIndex((n) => n.id === l.noticeId); if (i >= 0) notices.splice(i, 1); }
  l.final = "pending"; l.finalReasons = []; l.noticeId = undefined; l.overrideId = undefined; l.reviewStatus = "not_reviewed";
  l.reviewAt = undefined; l.finalAt = 0; l.decidedBy = ""; l.apr = undefined; l.approvedAmount = undefined; l.exception = undefined; l.exceptionRequested = !l.policyPass;
  l.reviewRequired = true; l.defaulted12m = undefined; l.flags = []; l.processingHours = 0;
  l.reviewer = l.reviewer || "EMP-101";
}

let evCounter = 0;
function ev(at: number, type: EventType, p: Partial<RawEvent> & { _key: string; department: string; actor: string; actorRole: string; sourceSystem: string; sourceRecordId: string; summary: string }): RawEvent {
  evCounter++;
  const lag = p.provenance === "imported" ? 26 * H : (evCounter % 97 === 0 ? 30 * H : (2 + (evCounter % 40)) * 1000);
  return { inst: "", type, at, ingestedAt: at + lag, reviewStatus: "unreviewed", provenance: "source_system", coverage: lag > 24 * H ? "late" : "captured", ...p } as RawEvent;
}

function buildLoanEvents(rng: Rng, l: Loan, overrides: Override[], notices: AANotice[], out: RawEvent[]) {
  const dept = productDept(l.product);
  const mv = MODEL_VERSIONS.find((m) => m.id === l.modelVersionId)!;
  const vendor = mv.systemId === "AIS-001" ? "Meridian Credit Analytics" : "Keystone Decision Systems";
  const base = { loanId: l.id, department: dept, branch: l.branch };
  out.push(ev(l.appAt, "application_received", { ...base, _key: `${l.id}:application_received`, actor: "Loan origination system", actorRole: "system", sourceSystem: "LOS (simulated)", sourceRecordId: "LOS-" + l.id.slice(-6), inputRef: `vault://applications/${l.id}/snapshot.json`, summary: `Application received: ${l.product} ${"$" + l.amount.toLocaleString()} (${l.purpose})` }));
  if (l.docAnalysis) {
    out.push(ev(l.docAnalysis.at, "document_analysis", { ...base, _key: `${l.id}:document_analysis`, actor: "DocuLens Income Verification", actorRole: "ai_system", provider: "Northwind DocAI", systemId: "AIS-003", modelVersion: MODEL_VERSIONS.find((m) => m.id === l.docAnalysis!.versionId)?.version, purpose: "Income extraction", sourceSystem: "DocuLens (simulated)", sourceRecordId: "DL-" + l.id.slice(-6), documents: ["Pay stub (synthetic ref)", "Bank statement (synthetic ref)"], outputRef: `vault://doc-analysis/${l.id}.json`, confidence: l.docAnalysis.confidence, confidenceDefinition: "Vendor field-extraction confidence (0–1), not a credit metric", riskFlags: l.docAnalysis.mismatchPct > 5 ? ["income_mismatch"] : [], summary: `Income extracted ${"$" + l.docAnalysis.extractedIncome.toLocaleString()} (${l.docAnalysis.mismatchPct}% vs stated)` }));
  }
  if (!l.missing.includes("ai_model_execution")) {
    out.push(ev(l.aiAt, "ai_model_execution", { ...base, _key: `${l.id}:ai_model_execution`, actor: mv.systemId === "AIS-001" ? "UnderwriteIQ Consumer Credit" : "MortgageAssist AUS Connector", actorRole: "ai_system", provider: vendor, systemId: mv.systemId, modelVersion: mv.version, purpose: "Credit recommendation (approved use)", sourceSystem: mv.systemId === "AIS-001" ? "UnderwriteIQ API (simulated)" : "MortgageAssist (simulated)", sourceRecordId: "EXE-" + l.id.slice(-6), inputRef: `vault://model-inputs/${l.id}.json`, outputRef: `vault://model-outputs/${l.id}.json`, prompt: null, recommendation: l.aiRec, reasonCodes: l.aiReasonCodes.map((c) => c.code), confidence: l.aiScoreDefined ? l.aiScore : null, confidenceDefinition: l.aiScoreDefined ? "Vendor risk score 0–1000 (higher = lower risk); not a probability" : "Not provided by source system", policyVersion: l.policyVersionId, summary: `AI recommended ${l.aiRec.toUpperCase()} (${mv.systemId === "AIS-001" ? "UnderwriteIQ" : "MortgageAssist"} v${mv.version})` }));
  }
  if (l.recApr != null && l.pricingVersionId) {
    out.push(ev(l.finalAt - 60_000, "automated_recommendation", { ...base, _key: `${l.id}:pricing`, actor: "PriceOptima Loan Pricing", actorRole: "ai_system", provider: "Internal Data Science", systemId: "AIS-004", modelVersion: MODEL_VERSIONS.find((m) => m.id === l.pricingVersionId)?.version, purpose: "APR recommendation", sourceSystem: "PriceOptima (simulated)", sourceRecordId: "PRC-" + l.id.slice(-6), recommendation: `APR ${l.recApr}%`, summary: `Pricing model recommended APR ${l.recApr}%` }));
  }
  if (!l.missing.includes("policy_evaluation")) {
    out.push(ev(l.aiAt + 3 * MIN, "policy_evaluation", { ...base, _key: `${l.id}:policy_evaluation`, actor: "Policy rules engine", actorRole: "system", sourceSystem: "LOS rules (simulated)", sourceRecordId: "PE-" + l.id.slice(-6), policyVersion: l.policyVersionId, recommendation: l.policyPass ? "within_policy" : "outside_policy", riskFlags: l.checks.filter((c) => !c.pass).map((c) => c.rule), summary: `Evaluated against ${l.policyVersionId}: ${l.policyPass ? "all checks passed" : l.checks.filter((c) => !c.pass).map((c) => `${c.label} (${c.value} vs ${c.limit})`).join("; ")}` }));
  }
  const o = l.overrideId ? overrides.find((x) => x.id === l.overrideId) : undefined;
  if (l.reviewStatus !== "not_reviewed" && !l.missing.includes("human_review")) {
    if (o) {
      out.push(ev(o.at, "human_override", { ...base, _key: `${l.id}:human_override`, actor: o.by, actorRole: "underwriter", sourceSystem: "LOS (simulated)", sourceRecordId: o.id, recommendation: l.aiRec, finalDecision: o.to, humanStatus: "overridden", reasonCodes: l.finalReasons.map((c) => c.code), evidence: o.evidence, riskFlags: [...(o.documentation !== "sufficient" ? ["insufficient_documentation"] : []), ...(!o.withinAuthority ? ["exceeds_authority"] : [])], summary: `Human override ${o.from} → ${o.to}: "${o.justification}"` }));
    } else {
      out.push(ev(l.reviewAt!, "human_review", { ...base, _key: `${l.id}:human_review`, actor: l.reviewer!, actorRole: "underwriter", sourceSystem: "LOS (simulated)", sourceRecordId: "HR-" + l.id.slice(-6), recommendation: l.aiRec, humanStatus: "upheld", summary: `Human review completed — AI recommendation upheld` }));
    }
  }
  if (l.exception) out.push(ev(l.exception.at, "exception_approval", { ...base, _key: `${l.id}:exception`, actor: l.exception.approvedBy, actorRole: "lending_manager", sourceSystem: "LOS (simulated)", sourceRecordId: "EXC-" + l.id.slice(-6), policyVersion: l.policyVersionId, summary: `Policy exception approved (${l.exception.rule}): ${l.exception.note}` }));
  for (const ro of overrides.filter((x) => x.loanId === l.id && (x.kind === "rate_change" || x.kind === "amount_change"))) {
    out.push(ev(ro.at, "human_override", { ...base, _key: `${l.id}:${ro.id}`, actor: ro.by, actorRole: "lending_manager", sourceSystem: "LOS (simulated)", sourceRecordId: ro.id, recommendation: ro.from, finalDecision: ro.to, humanStatus: "modified_terms", evidence: ro.evidence, riskFlags: ro.documentation !== "sufficient" ? ["insufficient_documentation"] : [], summary: `Terms changed ${ro.from} → ${ro.to}: "${ro.justification}"` }));
  }
  if (l.final === "pending") return;
  out.push(ev(l.finalAt, "final_decision", { ...base, _key: `${l.id}:final_decision`, actor: l.decidedBy, actorRole: l.decidedBy.startsWith("EMP") ? "underwriter" : "system", sourceSystem: "LOS (simulated)", sourceRecordId: "FD-" + l.id.slice(-6), recommendation: l.aiRec, finalDecision: l.final, reasonCodes: l.finalReasons.map((c) => c.code), policyVersion: l.policyVersionId, humanStatus: l.reviewStatus, summary: `Final decision: ${l.final.toUpperCase()}${l.finalReasons.length ? " — " + l.finalReasons.map((r) => r.text).join("; ") : ""}` }));
  if (l.noticeId) {
    const n = notices.find((x) => x.id === l.noticeId)!;
    out.push(ev(n.issuedAt!, "adverse_action_notice", { ...base, _key: `${l.id}:adverse_action_notice`, actor: "Notice generation (LOS)", actorRole: "system", sourceSystem: "LOS (simulated)", sourceRecordId: n.id, reasonCodes: n.reasons, outputRef: `vault://notices/${n.id}.pdf`, evidence: n.delivered ? [n.deliveryEvidence!] : [], riskFlags: n.delivered ? [] : ["delivery_evidence_missing"], summary: `Adverse action notice issued via ${n.method}${n.delivered ? "" : " — no delivery evidence"}` }));
  }
}

function otherEvents(rng: Rng, inst: string, out: RawEvent[]) {
  // compliance / enterprise AI interactions
  const topics = ["Summarize Regulation B §1002.9 notification timing", "Compare counteroffer notice requirements", "Draft internal memo on HMDA data fields (for review)", "List FCRA risk-based pricing notice triggers", "Summarize NCUA AI resources for board briefing", "Outline record retention requirements under §1002.12", "Explain special purpose credit program rules", "Summarize interagency model risk guidance"];
  for (let t = D(2025, 5, 5); t < DEMO_NOW; t += rng.int(10, 22) * H) {
    const isWork = t > D(2026, 1, 20) && rng.bool(0.45);
    const flagged = isWork && rng.bool(0.03);
    out.push(ev(t, "compliance_ai_interaction", { _key: "ai-int-" + t, department: isWork ? rng.pick(["Consumer Lending", "Member Services", "Compliance"]) : "Compliance", actor: isWork ? rng.pick(["EMP-101", "EMP-106", "EMP-201", "EMP-303", "EMP-109"]) : rng.pick(["EMP-301", "EMP-302", "EMP-303"]), actorRole: "employee", provider: "Lumen Language Labs", systemId: isWork ? "AIS-009" : "AIS-007", modelVersion: isWork ? "2026.01" : "2025.05", purpose: isWork ? "Productivity assistant" : "Regulatory research", sourceSystem: "Enterprise AI gateway (simulated)", sourceRecordId: "GW-" + (t % 1e7), prompt: isWork ? (flagged ? "[Withheld — DLP flagged possible member PII]" : "[Not retained — metadata only per AI Use Policy]") : rng.pick(topics), outputRef: isWork ? undefined : `vault://ai-outputs/${t}.md`, riskFlags: flagged ? ["possible_member_pii"] : [], summary: isWork ? (flagged ? "WorkMate interaction flagged by DLP (simulated) for possible member PII" : "WorkMate interaction (metadata only)") : "RegScout research interaction" }));
  }
  for (const mv of MODEL_VERSIONS) {
    if (mv.deployedAt < DATA_START) continue;
    out.push(ev(mv.deployedAt, "model_update", { _key: "mu-" + mv.id, department: "Fraud & Risk", actor: "EMP-402", actorRole: "risk_manager", systemId: mv.systemId, modelVersion: mv.version, sourceSystem: "Model inventory", sourceRecordId: mv.id, summary: `Model version ${mv.version} deployed: ${mv.changeSummary} (validation: ${mv.validation.replace(/_/g, " ")})` }));
  }
  const vendorReviews: [number, string, string][] = [[D(2025, 3, 12), "VEN-01", "Annual due diligence completed"], [D(2025, 11, 4), "VEN-02", "Annual due diligence completed"], [D(2026, 3, 20), "VEN-01", "Annual due diligence completed"], [D(2026, 6, 18), "VEN-04", "Annual due diligence completed"], [D(2026, 9, 3), "VEN-08", "Use restricted pending SOC documentation"]];
  for (const [at, v, note] of vendorReviews) out.push(ev(at, "vendor_approval", { _key: "va-" + v + at, department: "Fraud & Risk", actor: "EMP-401", actorRole: "risk_manager", sourceSystem: "Vendor management", sourceRecordId: v, summary: `Vendor ${v}: ${note}` }));
  for (let k = 0; k < 6; k++) {
    const at = D(2026, 6 + Math.floor(k / 2), 3 + k * 4, 11);
    out.push(ev(at, "unauthorized_ai_alert", { _key: "uai-" + k, department: rng.pick(["Consumer Lending", "Member Services"]), actor: "Sablewood DLP feed (simulated)", actorRole: "integration", provider: "Sablewood Security Labs", sourceSystem: "DLP (simulated)", sourceRecordId: "DLP-" + (5000 + k), riskFlags: ["unapproved_ai_tool"], summary: "Simulated DLP alert: traffic to unregistered AI writing extension detected", simulated: false }));
  }
}

// ---------------- governance seed ----------------
function governanceSeed(rng: Rng, loans: Loan[], overrides: Override[], notices: AANotice[]) {
  const byId = (id: string) => loans.find((l) => l.id === id)!;
  const alerts: Alert[] = [];
  let ai = 0;
  const A = (p: Omit<Alert, "id" | "inst">) => { const a = { id: "ALR-" + pad(++ai, 4), inst: "crfcu", ...p } as Alert; alerts.push(a); return a; };
  const harlowDeclines = overrides.filter((o) => o.by === "EMP-102" && o.kind === "approve_to_decline").map((o) => o.loanId);
  const v25riv = loans.filter((l) => l.modelVersionId === "MV-001-25" && l.aiRec === "decline" && l.aiReasonCodes[0]?.code === "R10").map((l) => l.id);
  A({ at: D(2026, 7, 2, 8), category: "fair_lending", severity: "high", title: "Potential disparity: AI decline rate, personal & auto loans after UnderwriteIQ v2.5", detail: "Cohort B AI approval-rate ratio fell below the configured 0.80 review threshold after the v2.5 deployment. Descriptive signal; requires investigation.", classification: "requires_investigation", status: "under_review", loanIds: ["LN-DEMO-1005", "LN-DEMO-1003", ...v25riv.slice(0, 8)], route: "/app/fairness?product=personal&stage=ai&from=2026-04-01", owner: "EMP-302", related: [{ kind: "scenario", id: "S1" }] });
  A({ at: D(2026, 9, 2, 8), category: "override", severity: "high", title: "Unusual override pattern: Daniel Harlow (Northgate) approval→decline overrides", detail: "Reviewer's approve→decline override rate is several times the peer median for auto loans; many overrides lack sufficient documentation. An unusual rate is not by itself evidence of discrimination.", classification: "requires_investigation", status: "open", loanIds: ["LN-DEMO-1002", ...harlowDeclines.slice(0, 12)], route: "/app/oversight?reviewer=EMP-102", owner: "EMP-302", related: [{ kind: "scenario", id: "S2" }] });
  A({ at: D(2026, 8, 20, 8), category: "fair_lending", severity: "medium", title: "Potential disparity: final auto-loan decisions at Northgate (Cohort C)", detail: "Final approval rate for Cohort C at Northgate is materially below the AI-recommended rate; overrides appear to amplify the gap.", classification: "potential_disparity", status: "open", loanIds: harlowDeclines.slice(0, 10), route: "/app/fairness?product=auto&branch=northgate&stage=final", owner: "EMP-302" });
  A({ at: D(2026, 9, 15, 8), category: "fair_lending", severity: "low", title: "Statistical anomaly: overall denial rate, Cohort A (all products)", detail: "Cohort A shows a higher overall denial rate. Product-stratified analysis indicates the gap is largely explained by product mix (card-heavy Digital Branch). Retained for documentation.", classification: "statistical_anomaly", status: "closed", disposition: "Dismissed following review: difference attributable to product mix after stratification (see controlled analysis).", loanIds: [], route: "/app/fairness?stage=final&control=product", owner: "EMP-303", related: [{ kind: "scenario", id: "S4" }] });
  A({ at: D(2026, 10, 1, 8), category: "fair_lending", severity: "low", title: "Insufficient evidence: HELOC, applicants aged 62+", detail: "Sample too small for a meaningful comparison. Continue monitoring.", classification: "insufficient_evidence", status: "open", loanIds: [], route: "/app/fairness?product=heloc&attr=ageBand", owner: "EMP-303", related: [{ kind: "scenario", id: "S5" }] });
  A({ at: D(2026, 5, 12, 8), category: "adverse_action", severity: "high", title: "Adverse action reason inconsistent with recorded decision — LN-DEMO-1004", detail: "Recorded decision reason: DTI too high. Notice cited: insufficient credit history.", classification: "suspected_policy_inconsistency", status: "open", loanIds: ["LN-DEMO-1004"], route: "/app/adverse-action?loan=LN-DEMO-1004", owner: "EMP-303" });
  const missingNotice = loans.filter((l) => l.flags.includes("notice_missing_seed")).map((l) => l.id);
  A({ at: D(2026, 11, 3, 8), category: "adverse_action", severity: "high", title: `Missing adverse action notices (${missingNotice.length} declined applications)`, detail: "Declined or counteroffered applications have no recorded notice.", classification: "requires_investigation", status: "open", loanIds: missingNotice.slice(0, 30), route: "/app/adverse-action?issue=missing_notice", owner: "EMP-303" });
  A({ at: D(2026, 11, 3, 8, 5), category: "adverse_action", severity: "medium", title: "Notices without delivery documentation", detail: "Notices recorded as issued without delivery evidence.", classification: "requires_investigation", status: "open", loanIds: notices.filter((n) => !n.delivered).map((n) => n.loanId).slice(0, 30), route: "/app/adverse-action?issue=delivery_missing", owner: "EMP-303" });
  A({ at: D(2026, 11, 3, 8, 10), category: "adverse_action", severity: "medium", title: "Potential notification timing issues (> configured 30 days)", detail: "Configurable rule (institution-validated) — review whether exceptions apply.", classification: "requires_investigation", status: "open", loanIds: [], route: "/app/adverse-action?issue=late", owner: "EMP-303" });
  A({ at: D(2026, 5, 20, 8), category: "model_risk", severity: "high", title: "UnderwriteIQ v2.5: recommendation distribution shift", detail: "AI approval rate for personal loans fell after v2.5; override rate rose at Riverside. Indicator requiring review, not proof of drift.", classification: "requires_investigation", status: "under_review", loanIds: ["LN-DEMO-1003"], route: "/app/model-risk?system=AIS-001", owner: "EMP-402" });
  A({ at: D(2026, 2, 5, 8), category: "model_risk", severity: "medium", title: "PriceOptima v1.9 deployed with expired validation", detail: "Annual validation lapsed (last validated Jan 2025).", classification: "remediation_required", status: "open", loanIds: [], route: "/app/model-risk?system=AIS-004", owner: "EMP-402" });
  A({ at: D(2026, 11, 28, 8), category: "model_risk", severity: "medium", title: "MortgageAssist AUS latency and error rate elevated", detail: "p95 latency above threshold; 14 errors in 24h (simulated integration).", classification: "statistical_anomaly", status: "open", loanIds: [], route: "/app/integrations", owner: "EMP-701" });
  A({ at: D(2026, 11, 30, 8), category: "audit_coverage", severity: "high", title: "Expected audit events missing", detail: "Applications lack an expected model-execution, policy-evaluation or human-review record.", classification: "requires_investigation", status: "open", loanIds: loans.filter((l) => l.missing.length).map((l) => l.id).slice(0, 40), route: "/app/ledger?view=coverage", owner: "EMP-501" });
  A({ at: D(2026, 11, 30, 8, 30), category: "integrity", severity: "critical", title: "Integrity verification failure: altered ledger record(s)", detail: "Stored record content no longer matches its recorded hash. Possible unauthorized modification outside the application.", classification: "requires_investigation", status: "open", loanIds: ["LN-DEMO-1006"], route: "/app/ledger?view=integrity", owner: "EMP-501" });
  A({ at: D(2026, 4, 1, 8), category: "vendor", severity: "high", title: "Lumen Language Labs: due diligence overdue; assurance report expired", detail: "Vendor-provided controls report expired Apr 2026; contingency plan missing.", classification: "remediation_required", status: "open", loanIds: [], route: "/app/vendors?id=VEN-05", owner: "EMP-401" });
  A({ at: D(2026, 11, 2, 8), category: "vendor", severity: "medium", title: "Keystone Decision Systems: assurance report expired Nov 1, 2026", detail: "Bridge letter requested.", classification: "remediation_required", status: "open", loanIds: [], route: "/app/vendors?id=VEN-02", owner: "EMP-202" });
  A({ at: D(2026, 11, 20, 8), category: "vendor", severity: "medium", title: "Northwind DocAI contract renews Dec 20, 2026 with assessment outstanding", detail: "Complete security assessment before renewal.", classification: "requires_investigation", status: "open", loanIds: [], route: "/app/vendors?id=VEN-03", owner: "EMP-201" });
  A({ at: D(2026, 10, 2, 8), category: "unauthorized_ai", severity: "critical", title: "Unregistered AI writing extension detected (simulated DLP feed)", detail: "Traffic from lending staff workstations to an unapproved consumer AI tool. Registered as AIS-015 pending review.", classification: "requires_investigation", status: "escalated", loanIds: [], route: "/app/inventory?id=AIS-015", owner: "EMP-701" });
  A({ at: D(2026, 9, 18, 8), category: "privacy", severity: "high", title: "Possible member PII entered into WorkMate (simulated DLP)", detail: "AI Use Policy v1.1 prohibits member PII in this tool.", classification: "requires_investigation", status: "under_review", loanIds: [], route: "/app/ledger?type=compliance_ai_interaction&flag=possible_member_pii", owner: "EMP-301" });
  const exceed = overrides.filter((o) => !o.withinAuthority);
  A({ at: D(2026, 10, 10, 8), category: "override", severity: "high", title: `Overrides exceeding approval authority (${exceed.length})`, detail: "Decline→approve overrides above the reviewer's approval limit without a recorded secondary approval.", classification: "suspected_policy_inconsistency", status: "open", loanIds: exceed.map((o) => o.loanId).slice(0, 30), route: "/app/oversight?filter=exceeds_authority", owner: "EMP-201" });
  const insuff = overrides.filter((o) => o.documentation !== "sufficient");
  A({ at: D(2026, 10, 10, 8, 10), category: "override", severity: "medium", title: `Overrides lacking sufficient documentation (${insuff.length})`, detail: "Justification text does not reference verifiable facts or evidence is absent.", classification: "requires_investigation", status: "open", loanIds: insuff.map((o) => o.loanId).slice(0, 30), route: "/app/oversight?filter=insufficient_documentation", owner: "EMP-201" });
  A({ at: D(2026, 10, 12, 8), category: "override", severity: "medium", title: "Undocumented rate exceptions", detail: "APR reduced below model recommendation without documented rationale.", classification: "requires_investigation", status: "open", loanIds: loans.filter((l) => l.flags.includes("rate_exception_undocumented")).map((l) => l.id).slice(0, 20), route: "/app/oversight?filter=rate_change", owner: "EMP-201" });
  const noReview = loans.filter((l) => l.missing.includes("human_review")).map((l) => l.id);
  A({ at: D(2026, 10, 15, 8), category: "policy", severity: "high", title: "Decisions without required human review record", detail: "Human Oversight Standard requires documented review for AI declines/refers and all mortgage/HELOC files.", classification: "suspected_policy_inconsistency", status: "open", loanIds: noReview.slice(0, 30), route: "/app/oversight?filter=missing_review", owner: "EMP-301" });
  A({ at: D(2026, 6, 10, 8), category: "policy", severity: "low", title: "Consumer Lending Policy v4.0 effective — historical decisions remain under prior versions", detail: "Informational: decisions before Jun 1, 2026 remain linked to v3.1/v3.2.", classification: "dismissed", status: "closed", disposition: "Informational", loanIds: ["LN-DEMO-1007"], route: "/app/policies?id=POL-CL" , owner: "EMP-301" });
  A({ at: D(2026, 1, 15, 8), category: "fair_lending", severity: "medium", title: "Pricing review: APR spread by cohort, auto loans Q4 2025", detail: "Mean APR difference within 10 bps after controlling for score band.", classification: "dismissed", status: "closed", disposition: "Dismissed following review — no material difference after controls.", loanIds: [], route: "/app/fairness?metric=apr&product=auto", owner: "EMP-302" });
  A({ at: D(2025, 10, 20, 8), category: "fair_lending", severity: "medium", title: "Processing time difference, mortgage (Cohort C)", detail: "Median processing time longer for Cohort C; driven by broker channel documentation cycle.", classification: "dismissed", status: "closed", disposition: "Dismissed following review — channel effect documented.", loanIds: [], route: "/app/fairness?metric=processing&product=mortgage", owner: "EMP-302" });
  A({ at: D(2026, 11, 25, 8), category: "audit_coverage", severity: "medium", title: "Late-ingested events (> 24h after occurrence)", detail: "Events received more than 24 hours after they occurred reduce timeliness of monitoring.", classification: "statistical_anomaly", status: "open", loanIds: [], route: "/app/ledger?view=coverage", owner: "EMP-701" });
  A({ at: D(2026, 9, 30, 8), category: "model_risk", severity: "low", title: "DocuLens income mismatch rate above 5% for gig income", detail: "Extraction-vs-stated income mismatch above threshold for a subset of files.", classification: "statistical_anomaly", status: "open", loanIds: loans.filter((l) => (l.docAnalysis?.mismatchPct ?? 0) > 8).map((l) => l.id).slice(0, 20), route: "/app/model-risk?system=AIS-003", owner: "EMP-402" });
  A({ at: D(2026, 7, 22, 8), category: "fair_lending", severity: "medium", title: "Human review reduced AI disparity at Riverside (v2.5)", detail: "Final-decision approval ratio for Cohort B at Riverside is higher than the AI-recommendation ratio. Documented for model owner feedback.", classification: "statistical_anomaly", status: "closed", disposition: "Documented; supports remediation of the v2.5 feature.", loanIds: [], route: "/app/fairness?product=personal&branch=riverside&stage=compare", owner: "EMP-302", related: [{ kind: "scenario", id: "S3" }] });

  // ---- complaints ----
  const STAGE_NOTES = ["Complaint logged", "Investigator assigned", "Legal hold applied; evidence snapshot preserved", "Preliminary review of decision record", "Comparable applications analyzed", "Findings documented", "Corrective action initiated", "Independent review completed", "Investigation closed"];
  const complaints: Complaint[] = [];
  let ci = 0, fi = 0, cai = 0;
  const C = (loanId: string | undefined, source: Complaint["source"], type: string, allegation: string, received: number, stage: number, priority: Complaint["priority"], investigator: string, findings: [number, Finding["classification"], string][] = [], actions: [string, string, CorrectiveAction_status][] = [], outcome?: string) => {
    const id = "CMP-" + new Date(received).getUTCFullYear() + "-" + pad(++ci, 4);
    const due = received + (source === "CFPB" ? 15 : 30) * DAY;
    const stages = [] as Complaint["stages"];
    for (let s = 1; s <= stage; s++) stages.push({ stage: s, at: Math.min(received + (s - 1) * rng.int(1, 4) * DAY + s * H, DEMO_NOW - (stage - s + 1) * 5 * H), by: s === 1 ? "EMP-303" : investigator, note: STAGE_NOTES[s - 1] });
    const c: Complaint = { id, inst: "crfcu", loanId, source, type, allegation, receivedAt: received, investigator, priority, dueAt: due, stage, status: stage >= 9 ? "closed" : "open", legalHold: stage >= 3, stages, findings: findings.map(([s, cls, sum]) => ({ id: "FND-" + pad(++fi, 4), at: stages[Math.min(s, stages.length) - 1]?.at ?? received, by: investigator, classification: cls, summary: sum, evidence: [] })), actions: actions.map(([a, owner, st]) => ({ id: "CA-" + pad(++cai, 4), at: stages[Math.min(7, stages.length) - 1]?.at ?? received, by: investigator, action: a, owner, due: received + 75 * DAY, status: st })), notes: [], outcome, closedAt: stage >= 9 ? stages[8].at : undefined, evidence: [] };
    complaints.push(c); return c;
  };
  type CorrectiveAction_status = "planned" | "in_progress" | "completed" | "verified";
  C("LN-DEMO-1001", "CFPB", "Alleged discrimination — automated underwriting", "Consumer alleges the credit union's automated underwriting system denied her auto loan because of a protected characteristic and that no person reviewed the decision.", D(2026, 11, 18, 9), 5, "urgent", "EMP-302", [[4, "insufficient_evidence", "Preliminary review: record shows AI decline, documented human review, DTI 52% vs 45% policy maximum. Comparative analysis in progress."]]);
  const harlowLoan = harlowDeclines.find((id) => byId(id)?.mon.cohort === "Cohort C" && !byId(id).demo) || harlowDeclines[0];
  C(harlowLoan, "Internal member complaint", "Unfair treatment — loan denial", "Member states he was approved online, then told by a loan officer he was denied without a clear reason.", D(2026, 11, 2, 11), 6, "high", "EMP-302", [[6, "substantiated", "Override from AI approve to decline lacked documented, verifiable rationale; notice reason not supported by file."], [5, "potential_disparity", "Reviewer's approve→decline override rate for Cohort C exceeds peers; pattern referred to fair lending review."]], [["Re-underwrite application under policy in effect; offer reconsideration", "EMP-201", "in_progress"], ["Retrain reviewer; require second approval for approve→decline overrides at Northgate", "EMP-204", "planned"]]);
  C("LN-DEMO-1004", "State regulator", "Inaccurate adverse action reasons", "Applicant states the denial letter cited insufficient credit history although she has a 20-year credit history.", D(2026, 10, 28, 10), 7, "high", "EMP-303", [[6, "substantiated", "Notice cited R02 'Insufficient credit history'; recorded decision reason was R01 'DTI too high'. Mapping error in ReasonCode Mapper template."]], [["Issue corrected notice (human-approved; not auto-sent)", "EMP-303", "completed"], ["Fix ReasonCode Mapper template; look-back review of notices since May 2026", "EMP-402", "in_progress"]]);
  C("LN-DEMO-1007", "Internal member complaint", "Request for reconsideration — policy change", "Member asks why she was denied in 2025 when the credit union now allows DTI up to 50%.", D(2026, 7, 1, 13), 9, "low", "EMP-303", [[6, "dismissed", "Decision consistent with Consumer Lending Policy v3.2 (max DTI 45%) effective at the time. New policy v4.0 not retroactive. Member invited to reapply."]], [["Member contacted with explanation and invitation to reapply", "EMP-201", "verified"]], "Decision supported by policy in effect; member invited to reapply.");
  C("LN-DEMO-1005", "CFPB", "Alleged discrimination — personal loan", "Consumer alleges denial was due to where she lives, and that a coworker with a similar profile was approved.", D(2026, 11, 20, 9), 5, "urgent", "EMP-302", [[5, "potential_disparity", "Comparable application LN-DEMO-1005B with similar credit characteristics approved. Difference driven by v2.5 'residence stability' reason code R10. Model feature under review."]]);
  C("LN-DEMO-1006", "Internal audit", "Record integrity", "Internal audit sample found a card application whose ledger record failed integrity verification and lacks model-execution evidence.", D(2026, 11, 30, 9), 3, "high", "EMP-501");
  C("LN-DEMO-1003", "NCUA", "Examiner inquiry — model change", "Examiner requested documentation on how the institution monitored the UnderwriteIQ v2.5 update for fair lending impact.", D(2026, 11, 5, 9), 4, "high", "EMP-302");
  // generic complaints
  const declined = loans.filter((l) => l.final === "declined" && !l.demo);
  const pool = declined;
  const templates: [Complaint["source"], string, string][] = [
    ["CFPB", "Denial dispute", "Consumer disputes denial and asks for the specific reasons."],
    ["Internal member complaint", "Pricing concern", "Member believes the APR offered was higher than advertised."],
    ["Internal member complaint", "Process delay", "Member complains the application took too long."],
    ["State regulator", "Denial dispute", "Applicant disputes the accuracy of information used."],
    ["CFPB", "Credit reporting", "Consumer alleges inaccurate bureau data was used."],
    ["Attorney letter", "Alleged discrimination", "Counsel alleges the denial was based on age."],
    ["Internal member complaint", "Notice not received", "Member states no denial letter was received."],
    ["NCUA", "Member inquiry forwarded", "Regulator forwarded a member inquiry regarding a loan decision."],
  ];
  for (let k = 0; k < 17; k++) {
    const l = pool[Math.floor(rng.next() * pool.length)];
    const [src, type, alleg] = templates[k % templates.length];
    const rec = DEMO_NOW - rng.int(5, 330) * DAY;
    const stage = rec < DEMO_NOW - 120 * DAY ? 9 : rng.int(1, 8);
    const dismissed = rng.bool(0.7);
    const f: [number, Finding["classification"], string][] = stage >= 6 ? [[6, dismissed ? "dismissed" : "substantiated", dismissed ? "Decision consistent with recorded evidence and policy in effect; comparable applications treated consistently." : "Documentation gap identified; corrective action required."]] : [];
    const acts: [string, string, CorrectiveAction_status][] = !dismissed && stage >= 7 ? [["Correct documentation and confirm notice accuracy", "EMP-201", stage >= 9 ? "verified" : "in_progress"]] : [];
    C(l.id, src, type, alleg, rec, stage, rng.pick(["low", "medium", "medium", "high"]), rng.pick(["EMP-302", "EMP-303"]), f, acts, stage >= 9 ? (dismissed ? "Closed — decision supported by evidence." : "Closed — corrected and verified.") : undefined);
  }
  complaints.sort((a, b) => b.receivedAt - a.receivedAt);

  // ---- incidents ----
  const incidents: Incident[] = [];
  let ii = 0;
  const I = (type: string, title: string, severity: Incident["severity"], owner: string, discovered: number, status: Incident["status"], related: Incident["related"], root?: string, fromAlert?: string) => {
    const order: Incident["status"][] = ["detected", "investigating", "remediating", "verification", "closed"];
    const hist: Incident["history"] = []; let t = discovered;
    for (let s = 1; s <= order.indexOf(status); s++) { t += rng.int(2, 9) * DAY; hist.push({ at: t, by: owner, from: order[s - 1], to: order[s], note: ["Investigation opened", "Remediation plan approved", "Submitted for independent verification", "Verified and closed"][s - 1] }); }
    const inc: Incident = { id: "INC-" + pad(++ii, 4), inst: "crfcu", type, title, severity, owner, discoveredAt: discovered, dueAt: discovered + (severity === "critical" ? 14 : severity === "high" ? 30 : 60) * DAY, status, related, rootCause: root, notes: [], remediation: status === "detected" || status === "investigating" ? [] : [{ at: hist[1]?.at ?? discovered, by: owner, action: "Remediation plan documented", status: status === "closed" || status === "verification" ? "done" : "planned" }], verification: status === "closed" ? { at: hist[hist.length - 1].at, by: "EMP-501", result: "Independently verified by Internal Audit" } : undefined, history: hist, fromAlert };
    incidents.push(inc); return inc;
  };
  I("Potential fair lending disparity", "UnderwriteIQ v2.5 residence-stability feature — potential disparate impact", "high", "EMP-402", D(2026, 7, 3), "remediating", [{ kind: "alert", id: "ALR-0001" }, { kind: "system", id: "AIS-001" }], "New feature correlated with branch geography; not validated for fair lending prior to deployment.", "ALR-0001");
  I("Adverse action mismatch", "ReasonCode Mapper template error (R01→R02)", "high", "EMP-303", D(2026, 5, 13), "verification", [{ kind: "loan", id: "LN-DEMO-1004" }], "Template row mapping error introduced in May 2026 change.", "ALR-0006");
  I("Audit integrity failure", "Ledger record hash mismatch — LN-DEMO-1006", "critical", "EMP-501", D(2026, 11, 30), "investigating", [{ kind: "loan", id: "LN-DEMO-1006" }], undefined, "ALR-0014");
  I("Unauthorized AI usage", "Unregistered AI writing extension on lending workstations", "critical", "EMP-701", D(2026, 10, 2), "remediating", [{ kind: "system", id: "AIS-015" }], "Browser extension policy not enforced on a workstation image.", "ALR-0018");
  I("Sensitive data exposure", "Possible member PII in WorkMate prompts", "high", "EMP-301", D(2026, 9, 18), "investigating", [{ kind: "system", id: "AIS-009" }], undefined, "ALR-0019");
  I("Missing human review", "Required human review records missing", "high", "EMP-301", D(2026, 10, 15), "investigating", [], undefined, "ALR-0023");
  I("Model performance anomaly", "PriceOptima v1.9 running with lapsed validation", "medium", "EMP-402", D(2026, 2, 6), "remediating", [{ kind: "system", id: "AIS-004" }], "Validation calendar not linked to deployment approval.");
  I("Vendor security concern", "Lumen Language Labs assurance report expired", "high", "EMP-401", D(2026, 4, 2), "investigating", [{ kind: "vendor", id: "VEN-05" }]);
  I("Missing decision records", "LOS outage Mar 2025 — events backfilled by CSV", "medium", "EMP-701", D(2025, 3, 18), "closed", [], "Webhook queue overflow during LOS upgrade.");
  I("Invalid model output", "DocuLens null income fields on scanned statements", "low", "EMP-402", D(2025, 10, 7), "closed", [{ kind: "system", id: "AIS-003" }], "OCR failure on low-resolution scans.");
  I("Policy inconsistency", "Approve→decline overrides without documented rationale (Northgate)", "high", "EMP-302", D(2026, 9, 3), "investigating", [{ kind: "alert", id: "ALR-0002" }], undefined, "ALR-0002");
  I("Model performance anomaly", "MortgageAssist latency degradation", "medium", "EMP-701", D(2026, 11, 28), "detected", [{ kind: "system", id: "AIS-002" }], undefined, "ALR-0012");
  I("Missing decision records", "Missing adverse action notices", "high", "EMP-303", D(2026, 11, 3), "investigating", [], undefined, "ALR-0007");

  const examPackages: ExamPackage[] = [
    { id: "EXP-0001", name: "2026 Fair Lending Examination — Request Item 3 (AI-assisted underwriting)", createdAt: D(2026, 11, 18), createdBy: "EMP-301", sharedWithExaminer: true, note: "Shared with examiner via LendTrace evidence room (synthetic).", items: [{ kind: "loan", id: "LN-DEMO-1001" }, { kind: "complaint", id: complaints.find((c) => c.loanId === "LN-DEMO-1001")!.id }, { kind: "policy", id: "POL-CL-3.2" }, { kind: "system", id: "AIS-001" }, { kind: "report", id: "fair_lending" }, { kind: "report", id: "integrity" }] },
    { id: "EXP-0002", name: "Model change management — UnderwriteIQ v2.5 (draft)", createdAt: D(2026, 11, 26), createdBy: "EMP-302", sharedWithExaminer: false, note: "Not yet shared.", items: [{ kind: "loan", id: "LN-DEMO-1003" }, { kind: "system", id: "AIS-001" }] },
  ];
  return { alerts, complaints, incidents, examPackages };
}

function smallGovernanceSeed(rng: Rng, loans: Loan[]) {
  const alerts: Alert[] = [
    { id: "ALR-H001", inst: "hcb", at: D(2026, 10, 2), category: "audit_coverage", severity: "medium", title: "Expected audit events missing", detail: "Some applications lack a model-execution record.", classification: "requires_investigation", status: "open", loanIds: loans.filter((l) => l.missing.length).map((l) => l.id).slice(0, 20), route: "/app/ledger?view=coverage" },
    { id: "ALR-H002", inst: "hcb", at: D(2026, 11, 2), category: "vendor", severity: "medium", title: "Keystone Decision Systems: assurance report expired", detail: "Bridge letter requested.", classification: "remediation_required", status: "open", loanIds: [], route: "/app/vendors?id=VEN-02" },
  ];
  const declined = loans.filter((l) => l.final === "declined");
  const complaints: Complaint[] = [0, 1, 2].map((k): Complaint => ({ id: "CMP-H-" + pad(k + 1, 4), inst: "hcb", loanId: declined[k * 7]?.id, source: "Internal member complaint", type: "Denial dispute", allegation: "Customer disputes denial.", receivedAt: DEMO_NOW - (20 + k * 30) * DAY, investigator: "EMP-303", priority: "medium", dueAt: DEMO_NOW + 10 * DAY, stage: 2, status: "open", legalHold: false, stages: [{ stage: 1, at: DEMO_NOW - (20 + k * 30) * DAY, by: "EMP-303", note: "Complaint logged" }, { stage: 2, at: DEMO_NOW - (19 + k * 30) * DAY, by: "EMP-303", note: "Investigator assigned" }], findings: [], actions: [], notes: [], evidence: [] }));
  return { alerts, complaints, incidents: [] as Incident[], examPackages: [] as ExamPackage[] };
}

export function makeEvent(at: number, type: EventType, p: Partial<AIEvent> & { department: string; actor: string; actorRole: string; sourceSystem: string; sourceRecordId: string; summary: string; provenance?: Provenance }) {
  return ev(at, type, { _key: "x-" + at + Math.random(), ...p } as any);
}
