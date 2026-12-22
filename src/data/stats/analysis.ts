// Fair-lending regression runs: from loan rows to rounded, reproducible results.
// Pure and deterministic. The caller supplies rows; nothing here reads or stores data.
//
// Determinism: rows are sorted by application id, columns are built in a fixed order, category base levels are chosen by
// count then name, and every reported number is rounded to SIG significant digits before hashing. Fits are iterated far
// beyond the rounding precision. Any change that can alter a result must change METHOD_VERSION.
import { canonical } from "../../lib/core";
import { conditionNumber, independentColumns, vifs, type Mat } from "./linalg";
import { averageMarginalEffect, benjaminiHochberg, fitLogit, fitOlsHc3 } from "./regression";
import { Z975 } from "./dist";
import { DEFAULT_CONTROLS, SCORE_BANDS, levelLabel, VARIABLES, variableById, type AnalysisRow, type Tier, type Variable } from "./variables";

export const METHOD_VERSION = "fl-regression-1.0.0";
export const SIG = 6;

export type OutcomeId = "denial" | "ai_denial" | "apr";
export type AttributeId = "cohort" | "ageBand" | "sex";
export type CounterofferRule = "exclude" | "approved" | "denied";

export const OUTCOMES: { id: OutcomeId; label: string; kind: "logit" | "ols"; question: string }[] = [
  { id: "denial", label: "Final decision: denied or approved", kind: "logit", question: "Among applications with a final approval or denial, do the odds of denial differ between groups with the same recorded credit factors?" },
  { id: "ai_denial", label: "AI recommendation: decline or approve", kind: "logit", question: "Among applications where the AI recommended approve or decline, do the odds of a decline recommendation differ between groups with the same recorded credit factors?" },
  { id: "apr", label: "Note APR on approved loans", kind: "ols", question: "Among approved loans, does the note APR differ between groups with the same recorded credit factors?" },
];
export const ATTRIBUTES: { id: AttributeId; label: string; groups: string[]; reference: string }[] = [
  { id: "cohort", label: "Cohort", groups: ["Cohort A", "Cohort B", "Cohort C"], reference: "Cohort A" },
  { id: "ageBand", label: "Age band", groups: ["Under 40", "40–61", "62+"], reference: "40–61" },
  { id: "sex", label: "Sex", groups: ["Female", "Male"], reference: "Male" },
];
const PRODUCT_IDS = ["auto", "personal", "card", "heloc", "mortgage"];
const BRANCH_IDS = ["downtown", "northgate", "riverside", "lakeview", "digital"];

/** Limits applied before and after fitting. Documented in docs/FAIR-LENDING-METHODS.md. */
export const GATES = Object.freeze({
  minRows: 50, minGroupRows: 10, smallGroupRows: 30, minGroupOutcomes: 5, smallGroupOutcomes: 10,
  minPerVariable: 5, lowPerVariable: 10, maxCondition: 1e6, highCondition: 30, highVif: 10, highNotProvided: 0.1, alpha: 0.05,
});

export interface Params {
  outcomes: OutcomeId[]; attributes: AttributeId[]; references: Partial<Record<AttributeId, string>>;
  controls: string[]; scoreForm: "linear" | "bands"; counteroffers: CounterofferRule; allowDownstream: boolean;
  filters: { product: string | null; branch: string | null; from: string | null; to: string | null };
}
/**
 * The standard set, fixed in writing before anyone looks at results: every outcome by every characteristic, all
 * applications, the credit and loan factors as controls. Adjusted p-values mean what they say only for comparisons chosen
 * in advance, so any other choice is saved and shown as exploratory. Changing this set needs a new id.
 */
export const STANDARD_ID = "standard-1";
export const EXPLORATORY = "exploratory";
export const isStandardDesign = (design: string) => design !== EXPLORATORY;
/** Which design a complete parameter set is: the standard set exactly, or exploratory. */
export const designOf = (p: Params): string => (canonical(p) === canonical(defaultParams()) ? STANDARD_ID : EXPLORATORY);
export const defaultParams = (): Params => ({
  outcomes: ["denial", "ai_denial", "apr"], attributes: ["cohort", "ageBand", "sex"], references: { cohort: "Cohort A", ageBand: "40–61", sex: "Male" },
  controls: [...DEFAULT_CONTROLS], scoreForm: "linear", counteroffers: "exclude", allowDownstream: false,
  filters: { product: null, branch: null, from: null, to: null },
});

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(Date.parse(v)).toISOString().slice(0, 10) === v;

/** Validates untrusted input strictly and returns the complete, canonical parameter set (fixed order, every default filled). */
export function normalizeParams(input: unknown): { params: Params } | { error: string } {
  if (!isObj(input)) return { error: "params must be an object" };
  const d = defaultParams(); const allowed = Object.keys(d);
  const extra = Object.keys(input).find((k) => !allowed.includes(k)); if (extra) return { error: `Unknown parameter: ${extra.slice(0, 40)}` };
  const pick = (key: string, value: unknown, ids: string[], dflt: string[]): string[] | string => {
    if (value === undefined) return dflt;
    if (!Array.isArray(value) || !value.length || value.length > ids.length) return `${key} must be a non-empty list`;
    if (value.some((v) => typeof v !== "string" || !ids.includes(v))) return `${key} contains an unknown value`;
    return ids.filter((id) => value.includes(id));
  };
  const outcomes = pick("outcomes", input.outcomes, OUTCOMES.map((o) => o.id), d.outcomes); if (typeof outcomes === "string") return { error: outcomes };
  const attributes = pick("attributes", input.attributes, ATTRIBUTES.map((a) => a.id), d.attributes); if (typeof attributes === "string") return { error: attributes };
  const controls = Array.isArray(input.controls) && !input.controls.length ? [] : pick("controls", input.controls, VARIABLES.map((v) => v.id), d.controls); if (typeof controls === "string") return { error: controls };
  const references: Params["references"] = {};
  if (input.references !== undefined && !isObj(input.references)) return { error: "references must be an object" };
  const refs = (input.references ?? {}) as Record<string, unknown>;
  if (Object.keys(refs).some((k) => !ATTRIBUTES.some((a) => a.id === k))) return { error: "references names an unknown attribute" };
  for (const a of ATTRIBUTES) {
    const r = refs[a.id]; if (r !== undefined && (typeof r !== "string" || !a.groups.includes(r))) return { error: `Unknown reference group for ${a.id}` };
    if (attributes.includes(a.id)) references[a.id] = (r as string) ?? a.reference;
  }
  if (input.scoreForm !== undefined && input.scoreForm !== "linear" && input.scoreForm !== "bands") return { error: "scoreForm must be linear or bands" };
  if (input.counteroffers !== undefined && !["exclude", "approved", "denied"].includes(input.counteroffers as string)) return { error: "counteroffers must be exclude, approved or denied" };
  if (input.allowDownstream !== undefined && typeof input.allowDownstream !== "boolean") return { error: "allowDownstream must be true or false" };
  if (controls.some((c) => variableById(c)!.tier === "downstream") && input.allowDownstream !== true) return { error: "A selected control is produced by the decision process. Set allowDownstream to run it as a flagged sensitivity check." };
  if (input.filters !== undefined && !isObj(input.filters)) return { error: "filters must be an object" };
  const f = (input.filters ?? {}) as Record<string, unknown>;
  if (Object.keys(f).some((k) => !["product", "branch", "from", "to"].includes(k))) return { error: "Unknown filter" };
  const val = (v: unknown) => (v === undefined || v === "" ? null : v);
  const product = val(f.product), branch = val(f.branch), from = val(f.from), to = val(f.to);
  if (product !== null && !PRODUCT_IDS.includes(product as string)) return { error: "Unknown product" };
  if (branch !== null && !BRANCH_IDS.includes(branch as string)) return { error: "Unknown branch" };
  if ((from !== null && !isDay(from)) || (to !== null && !isDay(to))) return { error: "Dates must be YYYY-MM-DD" };
  if (from !== null && to !== null && (from as string) > (to as string)) return { error: "The start date is after the end date" };
  return { params: {
    outcomes: outcomes as OutcomeId[], attributes: attributes as AttributeId[], references, controls,
    scoreForm: (input.scoreForm as Params["scoreForm"]) ?? d.scoreForm, counteroffers: (input.counteroffers as CounterofferRule) ?? d.counteroffers,
    allowDownstream: controls.some((c) => variableById(c)!.tier === "downstream"),
    filters: { product: product as string | null, branch: branch as string | null, from: from as string | null, to: to as string | null },
  } };
}

/** The rows a run covers (before exclusions), in a fixed order. Dates are application dates in UTC, both ends included. */
export function selectRows(rows: AnalysisRow[], p: Params): AnalysisRow[] {
  const lo = p.filters.from ? Date.parse(p.filters.from) : -Infinity, hi = p.filters.to ? Date.parse(p.filters.to) + 86_399_999 : Infinity;
  return rows.filter((r) => r.appAt >= lo && r.appAt <= hi && (!p.filters.product || r.product === p.filters.product) && (!p.filters.branch || r.branch === p.filters.branch))
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}
/** Every fact of a row in a fixed order: the input to the snapshot fingerprint. */
export const ROW_FIELDS = ["id", "appAt", "product", "branch", "channel", "score", "dti", "ltv", "amount", "termMonths", "income", "employmentYears", "utilization", "delinq24", "thinFile", "residenceYears", "policyPass", "aiRec", "aiScore", "recApr", "override", "exception", "reviewed", "final", "apr", "cohort", "ageBand", "sex"] as const;
export const rowValues = (r: AnalysisRow) => ROW_FIELDS.map((k) => r[k]);

// ---------------------------------------------------------------- results

export interface Note { code: string; data?: Record<string, string | number | string[]> }
export interface Dropped { reason: string; n: number; detail?: string }
export interface Comparison {
  group: string; reference: string; status: "estimated" | "not_estimable"; reason?: Note;
  /** null when the group has fewer than GATES.minGroupRows rows (small counts are not shown). */
  n: number | null; raw: number | null; refRaw: number | null; rawDiff: number | null;
  coef: number | null; se: number | null; oddsRatio: number | null; orLo: number | null; orHi: number | null;
  effect: number | null; effectSe: number | null; effectLo: number | null; effectHi: number | null; detectable: number | null;
  p: number | null; pAdj: number | null; signal: "difference" | "no_difference" | null; warnings: Note[];
}
export interface ModelResult {
  key: string; outcome: OutcomeId; attribute: AttributeId; reference: string; kind: "logit" | "ols"; effectUnit: "percentage points" | "basis points";
  status: "estimated" | "not_estimable"; reason?: Note;
  selected: number; n: number; dropped: Dropped[]; notProvided: { n: number; raw: number | null } | null; refN: number | null;
  events: number | null; variables: number | null; perVariable: number | null; iterations: number | null;
  pseudoR2: number | null; r2: number | null; logLik: number | null; condition: number | null; maxVif: { term: string; value: number } | null; maxLeverage: number | null;
  removedControls: { term: string; why: "constant" | "redundant" }[];
  coefficients: { term: string; tier: Tier | "group" | "intercept"; coef: number | null; se: number | null; p: number | null; vif: number | null }[];
  comparisons: Comparison[]; warnings: Note[];
}
export interface Results { methodVersion: string; models: ModelResult[]; family: { method: "Benjamini-Hochberg"; planned: number; tested: number; alpha: number } }

/** Rounding policy: SIG significant digits; negative zero becomes zero; anything not finite becomes null. */
export function round(x: number | null | undefined): number | null {
  if (x == null || !Number.isFinite(x)) return null; const v = Number(x.toPrecision(SIG)); return v === 0 ? 0 : v;
}

type Obs = { r: AnalysisRow; y: number; g: string };

function outcomeOf(r: AnalysisRow, o: OutcomeId, co: CounterofferRule): { y: number } | { drop: string } {
  if (r.final === "pending") return { drop: "pending" };
  if (o === "ai_denial") return r.aiRec === "decline" ? { y: 1 } : r.aiRec === "approve" ? { y: 0 } : { drop: "ai_referred" };
  if (r.final === "withdrawn") return { drop: "withdrawn" };
  if (r.final === "counteroffer") {
    if (co === "exclude") return { drop: "counteroffer" };
    if (o === "denial") return { y: co === "denied" ? 1 : 0 };
    if (co === "denied") return { drop: "counteroffer" };
  }
  if (o === "denial") return r.final === "declined" ? { y: 1 } : r.final === "approved" ? { y: 0 } : { drop: "no_final_decision" };
  if (r.final === "declined") return { drop: "denied_no_rate" };
  return r.apr == null ? { drop: "missing_rate" } : { y: r.apr };
}

const count = <T,>(xs: T[], f: (x: T) => string) => { const m = new Map<string, number>(); for (const x of xs) { const k = f(x); m.set(k, (m.get(k) ?? 0) + 1); } return m; };
const meanY = (xs: Obs[]) => { let s = 0; for (const x of xs) s += x.y; return xs.length ? s / xs.length : NaN; };
const byName = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

function runModel(all: AnalysisRow[], outcome: OutcomeId, attribute: AttributeId, p: Params): { m: ModelResult; rawP: (number | null)[] } {
  const kind = OUTCOMES.find((o) => o.id === outcome)!.kind; const attr = ATTRIBUTES.find((a) => a.id === attribute)!;
  const reference = p.references[attribute] ?? attr.reference; const others = attr.groups.filter((g) => g !== reference);
  const rawScale = kind === "logit" ? 100 : 1; // rates in percent; APR already in percent
  const dropped = new Map<string, Dropped>();
  const drop = (reason: string, k = 1, detail?: string) => { const key = reason + "|" + (detail ?? ""); const d = dropped.get(key) ?? { reason, n: 0, ...(detail ? { detail } : {}) }; d.n += k; dropped.set(key, d); };
  const vars: Variable[] = p.controls.map((id) => (id === "score" && p.scoreForm === "bands" ? SCORE_BANDS : variableById(id)!));

  const m: ModelResult = {
    key: `${outcome}:${attribute}`, outcome, attribute, reference, kind, effectUnit: kind === "logit" ? "percentage points" : "basis points", status: "not_estimable",
    selected: all.length, n: 0, dropped: [], notProvided: null, refN: null, events: null, variables: null, perVariable: null, iterations: null,
    pseudoR2: null, r2: null, logLik: null, condition: null, maxVif: null, maxLeverage: null, removedControls: [], coefficients: [], comparisons: [], warnings: [],
  };
  const comps = new Map<string, Comparison>(others.map((g) => [g, {
    group: g, reference, status: "not_estimable", n: null, raw: null, refRaw: null, rawDiff: null, coef: null, se: null, oddsRatio: null, orLo: null, orHi: null,
    effect: null, effectSe: null, effectLo: null, effectHi: null, detectable: null, p: null, pAdj: null, signal: null, warnings: [],
  } as Comparison]));
  const rawP = new Map<string, number>();
  const done = (reason?: Note) => {
    if (reason) { m.status = "not_estimable"; m.reason = reason; for (const c of comps.values()) if (!c.reason) c.reason = reason; }
    m.dropped = [...dropped.values()].filter((d) => d.n > 0).sort((x, y) => y.n - x.n || byName(x.reason + (x.detail ?? ""), y.reason + (y.detail ?? "")));
    m.comparisons = others.map((g) => comps.get(g)!);
    return { m, rawP: others.map((g) => rawP.get(g) ?? null) };
  };

  // ---- sample: outcome, monitoring information, complete controls
  let obs: Obs[] = []; const noInfo: Obs[] = [];
  for (const r of all) {
    const o = outcomeOf(r, outcome, p.counteroffers); if ("drop" in o) { drop(o.drop); continue; }
    const g = r[attribute]; const rec = { r, y: o.y, g };
    if (!attr.groups.includes(g)) { noInfo.push(rec); continue; }
    const miss = vars.find((v) => v.value(r) == null); if (miss) { drop("missing_control", 1, miss.label); continue; }
    obs.push(rec);
  }
  const withOutcome = obs.length + noInfo.length;

  // ---- groups and category levels that cannot contribute, removed until nothing changes
  const removed = new Set<string>(); let tiny = 0;
  const removeGroup = (g: string, reason: Note) => { const c = comps.get(g)!; c.reason = reason; removed.add(g); const k = obs.filter((o) => o.g === g).length; if (reason.code === "group_too_small") tiny += k; else { c.n = k; drop("group_not_estimable", k, g); } obs = obs.filter((o) => o.g !== g); };
  for (let changed = true; changed;) {
    changed = false;
    for (const g of [reference, ...others]) {
      if (removed.has(g)) continue; const xs = obs.filter((o) => o.g === g); let reason: Note | null = null;
      if (xs.length < GATES.minGroupRows) reason = { code: "group_too_small", data: { group: g, min: GATES.minGroupRows } };
      else if (kind === "logit") {
        const ev = xs.filter((o) => o.y === 1).length;
        if (Math.min(ev, xs.length - ev) < GATES.minGroupOutcomes) reason = { code: "group_few_outcomes", data: { group: g, min: GATES.minGroupOutcomes, outcome: ev < xs.length - ev ? "denials" : "approvals" } };
      }
      if (!reason) continue;
      if (g === reference) { m.n = obs.length; if (noInfo.length + tiny) drop("no_monitoring_or_small_group", noInfo.length + tiny); return done({ code: "reference_" + reason.code.slice(6), data: reason.data }); }
      removeGroup(g, reason); changed = true;
    }
    for (const v of vars) {
      if (v.kind === "numeric") continue;
      const lv = new Map<string, Obs[]>(); for (const o of obs) { const k = String(v.value(o.r)); (lv.get(k) ?? lv.set(k, []).get(k)!).push(o); }
      if (lv.size < 2) continue;
      for (const [k, xs] of [...lv].sort((x, y) => byName(x[0], y[0]))) {
        const useless = kind === "logit" ? xs.every((o) => o.y === xs[0].y) : xs.length === 1;
        if (!useless) continue;
        const label = v.kind === "binary" ? `${v.label}: ${k === "1" ? "yes" : "no"}` : `${v.label}: ${levelLabel(k)}`;
        drop(kind === "logit" ? "level_same_outcome" : "level_single_row", xs.length, label);
        const gone = new Set(xs); obs = obs.filter((o) => !gone.has(o)); changed = true;
      }
    }
  }
  if (tiny) drop("no_monitoring_or_small_group", noInfo.length + tiny); else if (noInfo.length) drop("no_monitoring", noInfo.length);
  if (!tiny && noInfo.length >= GATES.minGroupRows) m.notProvided = { n: noInfo.length, raw: round(meanY(noInfo) * rawScale) };
  if (withOutcome && noInfo.length / withOutcome > GATES.highNotProvided) m.warnings.push({ code: "many_not_provided", data: { share: round((noInfo.length / withOutcome) * 100)! } });
  m.n = obs.length;
  const active = others.filter((g) => !removed.has(g));
  if (!active.length) return done({ code: "no_group_left" });
  if (obs.length < GATES.minRows) return done({ code: "too_few_rows", data: { min: GATES.minRows } });

  // ---- descriptive figures on the estimation sample
  const refObs = obs.filter((o) => o.g === reference), refRaw = meanY(refObs) * rawScale; m.refN = refObs.length;
  for (const g of active) { const xs = obs.filter((o) => o.g === g), c = comps.get(g)!; const raw = meanY(xs) * rawScale; c.n = xs.length; c.raw = round(raw); c.refRaw = round(refRaw); c.rawDiff = round(raw - refRaw); }
  if (kind === "logit") m.events = obs.filter((o) => o.y === 1).length;

  // ---- design matrix: intercept, controls in registry order, group indicators last
  type Col = { term: string; tier: ModelResult["coefficients"][number]["tier"]; v: (o: Obs) => number; group?: string };
  const cols: Col[] = [{ term: "Intercept", tier: "intercept", v: () => 1 }];
  for (const v of vars) {
    if (v.kind === "categorical") {
      const lv = [...count(obs, (o) => String(v.value(o.r)))].sort((x, y) => y[1] - x[1] || byName(x[0], y[0]));
      if (lv.length < 2) { m.removedControls.push({ term: v.label, why: "constant" }); continue; }
      const base = lv[0][0];
      for (const [k] of lv.slice(1).sort((x, y) => byName(x[0], y[0]))) cols.push({ term: `${v.label}: ${levelLabel(k)} (vs ${levelLabel(base)})`, tier: v.tier, v: (o) => (String(v.value(o.r)) === k ? 1 : 0) });
    } else {
      const first = v.value(obs[0].r); if (obs.every((o) => v.value(o.r) === first)) { m.removedControls.push({ term: v.label, why: "constant" }); continue; }
      cols.push({ term: v.unit ? `${v.label}, ${v.unit}` : v.label, tier: v.tier, v: (o) => v.value(o.r) as number });
    }
  }
  for (const g of active) cols.push({ term: `${attr.label}: ${g} (vs ${reference})`, tier: "group", v: (o) => (o.g === g ? 1 : 0), group: g });
  const build = (cs: Col[]): Mat => { const a = new Float64Array(obs.length * cs.length); obs.forEach((o, i) => cs.forEach((c, j) => { a[i * cs.length + j] = c.v(o); })); return { n: obs.length, k: cs.length, a }; };
  const indep = independentColumns(build(cols));
  const tied = cols.filter((c, j) => !indep[j] && c.group).map((c) => c.group!);
  cols.forEach((c, j) => { if (!indep[j] && !c.group) m.removedControls.push({ term: c.term, why: "redundant" }); });
  if (tied.length) return done({ code: "group_tied_to_controls", data: { groups: tied } });
  const kept = cols.filter((_, j) => indep[j]); const X = build(kept), y = Float64Array.from(obs, (o) => o.y); const k = kept.length;
  m.variables = k - 1;
  const basis = kind === "logit" ? Math.min(m.events!, obs.length - m.events!) : obs.length; m.perVariable = round(basis / (k - 1));
  if (basis / (k - 1) < GATES.minPerVariable) return done({ code: "too_many_variables", data: { perVariable: round(basis / (k - 1))!, min: GATES.minPerVariable } });
  if (basis / (k - 1) < GATES.lowPerVariable) m.warnings.push({ code: "low_per_variable", data: { perVariable: round(basis / (k - 1))! } });
  const cond = conditionNumber(X); m.condition = round(cond);
  if (!(cond < GATES.maxCondition)) return done({ code: "collinear" });
  if (cond > GATES.highCondition) m.warnings.push({ code: "high_condition", data: { condition: round(cond)! } });
  const vif = vifs(X); let top = 0; vif.forEach((v, j) => { if (v > vif[top]) top = j; }); m.maxVif = { term: kept[top + 1].term, value: round(vif[top])! };

  // ---- fit
  const groupCols = kept.map((c, j) => (c.group ? j : -1)).filter((j) => j >= 0);
  let coef: Float64Array, se: Float64Array, pv: Float64Array;
  if (kind === "logit") {
    const f = fitLogit(X, y); m.iterations = f.iterations;
    if (f.status !== "ok") return done({ code: f.status === "singular" ? "collinear" : f.status, ...(f.unstable.length ? { data: { terms: f.unstable.map((j) => kept[j].term) } } : {}) });
    ({ coef, se, p: pv } = f); m.pseudoR2 = round(f.pseudoR2); m.logLik = round(f.logLik);
    for (const j of groupCols) {
      const c = comps.get(kept[j].group!)!, e = averageMarginalEffect(X, f, j, groupCols);
      c.oddsRatio = round(Math.exp(coef[j])); c.orLo = round(Math.exp(coef[j] - Z975 * se[j])); c.orHi = round(Math.exp(coef[j] + Z975 * se[j]));
      c.effect = round(e.est * 100); c.effectSe = round(e.se * 100); c.effectLo = round(e.lo * 100); c.effectHi = round(e.hi * 100); c.detectable = round(DETECTABLE * e.se * 100);
    }
  } else {
    const f = fitOlsHc3(X, y); if (Number.isFinite(f.maxLeverage)) m.maxLeverage = round(f.maxLeverage);
    if (f.status !== "ok") return done({ code: f.status === "leverage" ? "leverage" : "collinear" });
    ({ coef, se, p: pv } = f); m.r2 = round(f.r2);
    for (const j of groupCols) {
      const c = comps.get(kept[j].group!)!;
      c.effect = round(coef[j] * 100); c.effectSe = round(se[j] * 100); c.effectLo = round((coef[j] - f.tCrit * se[j]) * 100); c.effectHi = round((coef[j] + f.tCrit * se[j]) * 100); c.detectable = round(DETECTABLE * se[j] * 100);
    }
  }
  m.status = "estimated";
  m.coefficients = kept.map((c, j) => ({ term: c.term, tier: c.tier, coef: round(coef[j]), se: round(se[j]), p: round(pv[j]), vif: j ? round(vif[j - 1]) : null }));
  for (const j of groupCols) {
    const g = kept[j].group!, c = comps.get(g)!; c.status = "estimated"; c.coef = round(coef[j]); c.se = round(se[j]); c.p = round(pv[j]); rawP.set(g, pv[j]);
    if (c.n! < GATES.smallGroupRows) c.warnings.push({ code: "small_group", data: { n: c.n!, min: GATES.smallGroupRows } });
    if (kind === "logit") { const ev = obs.filter((o) => o.g === g && o.y === 1).length, few = Math.min(ev, c.n! - ev); if (few < GATES.smallGroupOutcomes) c.warnings.push({ code: "few_outcomes", data: { n: few, outcome: ev <= c.n! - ev ? "denials" : "approvals" } }); }
    if (vif[j - 1] > GATES.highVif) c.warnings.push({ code: "group_vif", data: { vif: round(vif[j - 1])! } });
  }
  if (m.refN < GATES.smallGroupRows) m.warnings.push({ code: "small_reference", data: { n: m.refN, min: GATES.smallGroupRows } });
  return done();
}
/** z(0.975) + z(0.80): the true difference a two-sided 5% test would detect four times in five, in standard errors. */
const DETECTABLE = 2.801585218112969;

/** Runs every outcome x attribute model on the selected rows and adjusts all group comparisons together. */
export function runAnalysis(rows: AnalysisRow[], p: Params): Results {
  const sel = selectRows(rows, p); const parts = p.outcomes.flatMap((o) => p.attributes.map((a) => runModel(sel, o, a, p)));
  const tests: { c: Comparison; p: number }[] = [];
  for (const { m, rawP } of parts) {
    for (const t of ["caution", "downstream"] as const) { const v = p.controls.map((id) => variableById(id)!).filter((x) => x.tier === t).map((x) => x.label); if (v.length) m.warnings.unshift({ code: t + "_controls", data: { terms: v } }); }
    const referred = m.dropped.find((d) => d.reason === "ai_referred"); if (referred) m.warnings.push({ code: "referrals_excluded", data: { n: referred.n } });
    m.comparisons.forEach((c, i) => { if (rawP[i] != null) tests.push({ c, p: rawP[i]! }); });
  }
  benjaminiHochberg(tests.map((t) => t.p)).forEach((q, i) => { tests[i].c.pAdj = round(q); tests[i].c.signal = q < GATES.alpha ? "difference" : "no_difference"; });
  const planned = parts.reduce((s, x) => s + x.m.comparisons.length, 0);
  return { methodVersion: METHOD_VERSION, models: parts.map((x) => x.m), family: { method: "Benjamini-Hochberg", planned, tested: tests.length, alpha: GATES.alpha } };
}
