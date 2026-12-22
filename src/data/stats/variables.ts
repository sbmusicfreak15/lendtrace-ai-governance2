// The loan facts a fair-lending regression may use, and which of them are legitimate controls.
//   standard    known at application, before any decision; a documented credit or structural factor
//   caution     known before the decision, but may carry part of the pattern under review (proxy or policy effect)
//   downstream  produced by the decision process itself. Controlling for it can hide the difference being tested.
import type { Loan, MonitoringInfo } from "../types";

export interface AnalysisRow {
  id: string; appAt: number; product: string; branch: string; channel: string;
  score: number | null; dti: number | null; ltv: number | null; amount: number | null; termMonths: number | null;
  income: number | null; employmentYears: number | null; utilization: number | null; delinq24: number | null; thinFile: boolean | null; residenceYears: number | null;
  policyPass: boolean | null; aiRec: string; aiScore: number | null; recApr: number | null; override: boolean; exception: boolean; reviewed: boolean;
  final: string; apr: number | null;
  cohort: string; ageBand: string; sex: string;
}

const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const b = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

export function toRow(l: Loan, mon: MonitoringInfo | undefined): AnalysisRow {
  return {
    id: l.id, appAt: l.appAt, product: l.product, branch: l.branch, channel: l.channel,
    score: n(l.score), dti: n(l.dti), ltv: n(l.ltv), amount: n(l.amount), termMonths: n(l.termMonths),
    income: n(l.income), employmentYears: n(l.employmentYears), utilization: n(l.utilization), delinq24: n(l.delinq24), thinFile: b(l.thinFile), residenceYears: n(l.residenceYears),
    policyPass: b(l.policyPass), aiRec: l.aiRec, aiScore: n(l.aiScore), recApr: n(l.recApr), override: !!l.overrideId, exception: !!l.exception, reviewed: l.reviewStatus !== "not_reviewed",
    final: l.final, apr: n(l.apr),
    cohort: mon?.cohort ?? "Not provided", ageBand: mon?.ageBand ?? "Not provided", sex: mon?.sex ?? "Not provided",
  };
}

export type Tier = "standard" | "caution" | "downstream";
export interface Variable {
  id: string; label: string; tier: Tier; kind: "numeric" | "binary" | "categorical"; unit?: string; why: string;
  /** null = missing: the row is dropped and counted. */
  value: (r: AnalysisRow) => number | string | null;
}
const LEVELS: Record<string, string> = { auto: "auto", personal: "personal loan", card: "credit card", heloc: "HELOC", mortgage: "mortgage", branch: "branch", online: "online", dealer: "dealer", broker: "broker" };
export const levelLabel = (v: string) => LEVELS[v] ?? v;

const SECURED_BY_REAL_ESTATE = new Set(["mortgage", "heloc"]);
export const quarterOf = (t: number) => { const d = new Date(t); return `${d.getUTCFullYear()} Q${Math.floor(d.getUTCMonth() / 3) + 1}`; };
const bandOf = (s: number) => (s < 620 ? "below 620" : s < 660 ? "620-659" : s < 700 ? "660-699" : s < 740 ? "700-739" : "740 and above");
const scaled = (v: number | null, c: number, s: number) => (v == null ? null : (v - c) / s);
const logOver = (v: number | null, c: number) => (v == null || v <= 0 ? null : Math.log(v / c));
const flag = (v: boolean | null) => (v == null ? null : v ? 1 : 0);

// Order matters: when two controls carry the same information, the later one is removed. Constants only shift or scale
// a column; they do not affect any group estimate.
export const VARIABLES: Variable[] = [
  { id: "score", label: "Credit score", tier: "standard", kind: "numeric", unit: "per 10 points", why: "Primary measure of repayment history used in policy minimums and pricing.", value: (r) => scaled(r.score, 700, 10) },
  { id: "dti", label: "Debt-to-income ratio", tier: "standard", kind: "numeric", unit: "per point", why: "Capacity to repay; policy sets a maximum.", value: (r) => scaled(r.dti, 36, 1) },
  { id: "ltv", label: "Loan-to-value ratio (mortgage and HELOC)", tier: "standard", kind: "numeric", unit: "per 5 points", why: "Collateral coverage. Exists only for real-estate products; zero for the others, whose level is absorbed by the product control.", value: (r) => (SECURED_BY_REAL_ESTATE.has(r.product) ? scaled(r.ltv, 75, 5) : 0) },
  { id: "delinq24", label: "Delinquencies, last 24 months", tier: "standard", kind: "numeric", unit: "per delinquency", why: "Recent payment performance.", value: (r) => r.delinq24 },
  { id: "utilization", label: "Revolving utilization", tier: "standard", kind: "numeric", unit: "per 10 points", why: "Share of revolving credit in use.", value: (r) => scaled(r.utilization, 0.4, 0.1) },
  { id: "thin_file", label: "Thin credit file", tier: "standard", kind: "binary", why: "Limited credit history. Review whether the factor itself has a disparate effect.", value: (r) => flag(r.thinFile) },
  { id: "income", label: "Income (log)", tier: "standard", kind: "numeric", unit: "per log unit", why: "Capacity to repay.", value: (r) => logOver(r.income, 70000) },
  { id: "employment", label: "Years employed", tier: "standard", kind: "numeric", unit: "per year", why: "Stability of income.", value: (r) => scaled(r.employmentYears, 5, 1) },
  { id: "product", label: "Product", tier: "standard", kind: "categorical", why: "Products have different criteria, approval rates and rates.", value: (r) => r.product },
  { id: "amount", label: "Amount requested (log)", tier: "standard", kind: "numeric", unit: "per log unit", why: "Exposure requested.", value: (r) => logOver(r.amount, 20000) },
  { id: "term", label: "Term", tier: "standard", kind: "numeric", unit: "per year", why: "Length of the obligation; zero for open-end cards.", value: (r) => scaled(r.termMonths, 0, 12) },
  { id: "channel", label: "Channel", tier: "standard", kind: "categorical", why: "Branch, online, dealer and broker applications arrive through different processes.", value: (r) => r.channel },
  { id: "period", label: "Application quarter", tier: "standard", kind: "categorical", why: "Policy versions, model versions and base rates change over time.", value: (r) => quarterOf(r.appAt) },
  { id: "branch", label: "Branch", tier: "caution", kind: "categorical", why: "Branch follows geography, which can stand in for a protected characteristic. Including it compares applicants within the same branch only.", value: (r) => r.branch },
  { id: "residence", label: "Years at residence", tier: "caution", kind: "numeric", unit: "per year", why: "An input to UnderwriteIQ v2.5. Controlling for it removes any difference that works through this factor, which may be the question.", value: (r) => r.residenceYears },
  { id: "policy_fail", label: "Outside written policy", tier: "caution", kind: "binary", why: "Result of the policy rules on application facts. Controlling for it treats the policy itself as not in question.", value: (r) => (r.policyPass == null ? null : r.policyPass ? 0 : 1) },
  { id: "ai_score", label: "AI model score", tier: "downstream", kind: "numeric", unit: "per 10 points", why: "Output of the model under review.", value: (r) => scaled(r.aiScore, 640, 10) },
  { id: "ai_rec", label: "AI recommendation", tier: "downstream", kind: "categorical", why: "Output of the model under review.", value: (r) => r.aiRec },
  { id: "rec_apr", label: "Recommended APR", tier: "downstream", kind: "numeric", unit: "per point", why: "Output of the pricing model under review; missing for denials.", value: (r) => r.recApr },
  { id: "override", label: "Human override", tier: "downstream", kind: "binary", why: "A step in the decision, and discretionary.", value: (r) => (r.override ? 1 : 0) },
  { id: "exception", label: "Policy exception granted", tier: "downstream", kind: "binary", why: "A favourable discretionary outcome.", value: (r) => (r.exception ? 1 : 0) },
  { id: "reviewed", label: "Sent to human review", tier: "downstream", kind: "binary", why: "Triggered by the recommendation.", value: (r) => (r.reviewed ? 1 : 0) },
];
export const variableById = (id: string) => VARIABLES.find((v) => v.id === id);
export const SCORE_BANDS: Variable = { id: "score", label: "Credit score band", tier: "standard", kind: "categorical", why: "Score entered as bands, so the effect need not be a straight line.", value: (r) => (r.score == null ? null : bandOf(r.score)) };
export const DEFAULT_CONTROLS = VARIABLES.filter((v) => v.tier === "standard").map((v) => v.id);
