// Plain-language text for the codes stored in a run. Kept out of the results so wording can improve without changing a hash.
import type { Comparison, Dropped, ModelResult, Note } from "./analysis";

const list = (v: unknown) => (Array.isArray(v) ? v.join("; ") : String(v ?? ""));
export function reasonText(r?: Note): string {
  const d = (r?.data ?? {}) as Record<string, any>;
  switch (r?.code) {
    case "group_too_small": return `Fewer than ${d.min} usable applications in ${d.group}.`;
    case "group_few_outcomes": return `Fewer than ${d.min} ${d.outcome} in ${d.group}, so the odds cannot be estimated reliably.`;
    case "reference_too_small": return `The reference group (${d.group}) has fewer than ${d.min} usable applications.`;
    case "reference_few_outcomes": return `The reference group (${d.group}) has fewer than ${d.min} ${d.outcome}.`;
    case "no_group_left": return "No comparison group has enough data.";
    case "too_few_rows": return `Fewer than ${d.min} usable applications.`;
    case "too_many_variables": return `Too little data for this many controls: ${Number(d.perVariable).toFixed(1)} per variable, at least ${d.min} needed. Use fewer controls or a wider selection.`;
    case "group_tied_to_controls": return `The controls determine membership of ${list(d.groups)} exactly, so the two cannot be told apart.`;
    case "collinear": return "The controls carry nearly the same information as each other, so the model has no stable solution.";
    case "separation": return `Some factor predicts the outcome perfectly, so no finite estimate exists${d.terms ? `: ${list(d.terms)}` : ""}.`;
    case "no_convergence": return "The estimation did not settle on a solution.";
    case "leverage": return "At least one application is fitted exactly, so robust standard errors are undefined.";
    default: return r ? `Not estimable (${r.code}).` : "";
  }
}
export function warningText(w: Note): string {
  const d = (w.data ?? {}) as Record<string, any>;
  switch (w.code) {
    case "downstream_controls": return `Includes factors produced by the decision process (${list(d.terms)}). They can hide a difference. Treat this run as a sensitivity check, not as primary evidence.`;
    case "caution_controls": return `Includes factors that may carry part of the pattern under review (${list(d.terms)}). Compare with a run that leaves them out.`;
    case "many_not_provided": return `Monitoring information is missing for ${Number(d.share).toFixed(1)}% of applications with an outcome. Results describe only applicants who provided it.`;
    case "low_per_variable": return `Only ${Number(d.perVariable).toFixed(1)} outcomes or rows per variable (10 or more is preferred). Estimates may be unstable.`;
    case "high_condition": return `Some controls overlap (condition number ${Number(d.condition).toFixed(0)}). Check the variance inflation factors.`;
    case "referrals_excluded": return `${Number(d.n).toLocaleString("en-US")} applications referred for human review have no approve or decline recommendation and are left out. If referral rates differ between groups, this model does not show it.`;
    case "small_reference": return d.n == null ? "The reference group is small." : `The reference group has only ${d.n} applications.`;
    case "small_group": return d.n == null ? "Small sample." : `Small sample: ${d.n} applications (${d.min} or more is preferred).`;
    case "few_outcomes": return d.n == null ? `Few ${d.outcome} in this group.` : `Only ${d.n} ${d.outcome} in this group (10 or more is preferred).`;
    case "group_vif": return `Group membership overlaps strongly with the controls (VIF ${Number(d.vif).toFixed(1)}).`;
    default: return w.code;
  }
}
const DROPS: Record<string, string> = {
  pending: "Decision still pending", ai_referred: "AI referred the application for human review", withdrawn: "Withdrawn by the applicant", counteroffer: "Counteroffer",
  no_final_decision: "No final decision recorded", denied_no_rate: "Denied, so no note rate exists", missing_rate: "Note rate not recorded", missing_control: "Missing value",
  no_monitoring: "Monitoring information not provided", no_monitoring_or_small_group: "Monitoring information not provided, or group too small to report",
  group_not_estimable: "Group left out because it cannot be estimated", level_same_outcome: "Every application in this category had the same outcome", level_single_row: "Only application in its category",
};
export const droppedText = (d: Dropped) => (DROPS[d.reason] ?? d.reason) + (d.detail ? ` (${d.detail})` : "");

/** What the odds ratio is about: a denial by the lender, or a decline recommendation by the AI. */
export const oddsOf = (m: Pick<ModelResult, "outcome">) => (m.outcome === "ai_denial" ? "a decline recommendation" : "denial");
/** Interval ends more than this many times apart: too imprecise to say how large a difference is, whatever the p-value. */
const WIDE = 20;

/** Short reading of a comparison. Never a legal conclusion. */
export function readingText(m: ModelResult, c: Comparison): string {
  if (c.status !== "estimated") return "Not estimable. " + reasonText(c.reason);
  const wide = m.kind === "logit" && c.orLo != null && c.orHi != null && !(c.orHi <= WIDE * c.orLo)
    ? " The interval for the odds ratio is very wide, which usually means very few unexpected outcomes. The size of the difference is not known, and the p-value is less reliable than usual." : "";
  if (c.signal === "difference") {
    const more = (c.coef ?? 0) > 0;
    return `Statistical difference after controls: ${m.kind === "ols" ? (more ? "higher note APR" : "lower note APR") : `${more ? "higher" : "lower"} odds of ${oddsOf(m)}`} than ${c.reference}. For review by counsel.${wide}`;
  }
  const raw = c.p != null && c.p < 0.05 ? ` On its own this comparison would fall below 0.05 (p = ${c.p < 0.001 ? "under 0.001" : c.p.toFixed(3)}), but not after adjusting for the other comparisons in this run. That depends on which comparisons were run together, so read the size and interval as well.` : "";
  return `No statistical difference after controls at this sample size. That does not show the groups are treated the same: a true difference of ${c.detectable == null ? "?" : c.detectable.toFixed(1)} ${m.effectUnit} would be noticed about four times in five before that adjustment, and a smaller one less often.${raw}${wide}`;
}

export type ReproductionReason = "dataset_replaced" | "actions_missing" | "record_altered" | "actions_altered" | "records_altered" | "fingerprint_key" | "computation" | "method_version";
/** Why a recomputed run is not the same as the saved one. */
export function reproductionReason(r: ReproductionReason): string {
  switch (r) {
    case "dataset_replaced": return "The dataset has been loaded again with different content since the run, so the records it used no longer exist here. The saved result can be read but not recomputed.";
    case "actions_missing": return "Some of the recorded actions the run included can no longer be read, so its records cannot be rebuilt.";
    case "record_altered": return "The saved run itself was changed after it was stored: it no longer matches its own hash.";
    case "actions_altered": return "A recorded action no longer matches the ledger, so the rebuilt records are not the ones the run used.";
    case "records_altered": return "The dataset and actions are the ones recorded, but an application or its monitoring information was changed in the database.";
    case "fingerprint_key": return "The results are identical. Only the data fingerprint differs, which happens when the server's master key has been replaced.";
    case "computation": return "The records are identical but the calculation gives a different result on this server. Compare the software versions.";
    case "method_version": return "The records are identical. The calculation method has changed since the run was saved.";
  }
}
