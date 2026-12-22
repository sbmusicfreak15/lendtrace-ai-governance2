import { can } from "../permissions";
import type { RoleId } from "../types";
import type { Note, Results } from "./analysis";
/** Viewing needs the aggregate fair-lending permission; creating a saved run needs manage_fairness. */
export function analysisAccess(role: RoleId) {
  const view = role !== "external_examiner" && can(role, "view_fairness_aggregate");
  return { view, create: view && can(role, "manage_fairness") };
}

const dp = (v: number | null, digits: number) => (v == null ? null : Number(v.toFixed(digits)) || 0);
/**
 * A saved run as shown to a role without loan-level monitoring access: no counts or raw rates by group, and estimates
 * with the digits the page displays. Two runs that differ by one application otherwise give away that applicant's group,
 * by subtraction of the counts or by which coefficient moved.
 */
export function aggregateResults(r: Results): Results {
  const perGroup = new Set(["no_monitoring", "no_monitoring_or_small_group", "group_not_estimable"]);
  const noCount = (w: Note): Note => (["small_group", "few_outcomes", "small_reference"].includes(w.code) ? { code: w.code, data: Object.fromEntries(Object.entries(w.data ?? {}).filter(([k]) => k !== "n")) } : w.code === "many_not_provided" ? { code: w.code, data: { share: Math.round(Number(w.data?.share)) } } : w.code === "group_vif" ? { code: w.code, data: { vif: Math.round(Number(w.data?.vif)) } } : w);
  return { ...r, models: r.models.map((m) => {
    const hidden = m.dropped.filter((d) => perGroup.has(d.reason)).reduce((s, d) => s + d.n, 0);
    return { ...m, refN: null, notProvided: null, pseudoR2: dp(m.pseudoR2, 2), r2: dp(m.r2, 2), logLik: null, condition: dp(m.condition, 0), maxLeverage: null, maxVif: null, warnings: m.warnings.map(noCount),
      dropped: [...m.dropped.filter((d) => !perGroup.has(d.reason)), ...(hidden ? [{ reason: "no_monitoring_or_small_group", n: hidden }] : [])],
      coefficients: m.coefficients.filter((c) => c.tier !== "group").map((c) => ({ ...c, coef: dp(c.coef, 2), se: dp(c.se, 2), p: dp(c.p, 3), vif: null })),
      comparisons: m.comparisons.map((c) => ({ ...c, n: null, raw: null, refRaw: null, rawDiff: null, coef: c.coef == null ? null : Math.sign(c.coef), se: null, warnings: c.warnings.map(noCount),
        oddsRatio: dp(c.oddsRatio, 2), orLo: dp(c.orLo, 2), orHi: dp(c.orHi, 2), effect: dp(c.effect, 1), effectSe: null, effectLo: dp(c.effectLo, 1), effectHi: dp(c.effectHi, 1), detectable: dp(c.detectable, 1), p: dp(c.p, 3), pAdj: dp(c.pAdj, 3) })) };
  }) };
}
