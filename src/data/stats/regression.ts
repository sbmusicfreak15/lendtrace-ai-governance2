// Logistic regression (IRLS), OLS with HC3 standard errors, average marginal effects and Benjamini-Hochberg.
// Pure numerical code: no knowledge of loans, groups or policies. Reference values: tests/fixtures/stats.

import { crossprod, invSpd, matVec, symMatVec, tMatVec, type Mat } from "./linalg";
import { normalTwoSided, tCritical, tTwoSided, Z975 } from "./dist";

export type FitStatus = "ok" | "separation" | "singular" | "no_convergence";

export interface LogitFit {
  status: FitStatus; coef: Float64Array; cov: Float64Array; se: Float64Array; p: Float64Array;
  logLik: number; logLikNull: number; pseudoR2: number; iterations: number;
  /** Columns still moving when the fit was abandoned (separation or non-convergence). */
  unstable: number[];
}

const MAX_ITER = 50;
/** Largest change of any coefficient, times its column's root mean square, at which the fit counts as converged. */
export const LOGIT_TOL = 1e-10;

function logLikOf(eta: Float64Array, y: ArrayLike<number>) {
  // log p = -log(1 + exp(-eta)); log(1 - p) = -log(1 + exp(eta)); written to avoid overflow
  let s = 0;
  for (let i = 0; i < eta.length; i++) { const e = y[i] ? -eta[i] : eta[i]; s -= e > 0 ? e + Math.log1p(Math.exp(-e)) : Math.log1p(Math.exp(e)); }
  return s;
}

/**
 * Maximum likelihood logistic regression of y (0/1) on X (include the intercept column), by Newton/IRLS with step halving.
 *
 * The log-likelihood of a full-rank design is strictly concave, so a finite maximum exists exactly when Newton's method
 * settles. Under complete or quasi-complete separation at least one coefficient keeps growing by about one unit on the
 * linear-predictor scale per iteration while the likelihood barely moves. Convergence is therefore judged on the
 * coefficients, never on the likelihood, and a fit that does not settle is reported as such instead of returning the
 * last iterate as if it were an estimate.
 */
export function fitLogit(X: Mat, y: ArrayLike<number>, maxIter = MAX_ITER): LogitFit {
  const { n, k, a } = X;
  const rms = new Float64Array(k); for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) rms[j] += a[i * k + j] ** 2 / n;
  for (let j = 0; j < k; j++) rms[j] = Math.sqrt(rms[j]);
  let events = 0; for (let i = 0; i < n; i++) events += y[i];
  const nan = (m: number) => new Float64Array(m).fill(NaN);
  const llNull = events > 0 && events < n ? events * Math.log(events / n) + (n - events) * Math.log(1 - events / n) : 0;
  const fail = (status: FitStatus, unstable: number[], iterations: number): LogitFit =>
    ({ status, coef: nan(k), cov: nan(k * k), se: nan(k), p: nan(k), logLik: NaN, logLikNull: llNull, pseudoR2: NaN, iterations, unstable });
  if (events === 0 || events === n) return fail("separation", [], 0);

  let beta = new Float64Array(k); let eta = new Float64Array(n); let ll = logLikOf(eta, y);
  const w = new Float64Array(n), r = new Float64Array(n); let step = new Float64Array(k);
  const weights = () => { for (let i = 0; i < n; i++) { const e = Math.exp(-Math.abs(eta[i])); w[i] = e / ((1 + e) * (1 + e)); const tail = e / (1 + e); r[i] = eta[i] >= 0 ? (y[i] ? tail : tail - 1) : y[i] ? 1 - tail : -tail; } };
  const moving = () => { const m: number[] = []; for (let j = 0; j < k; j++) if (Math.abs(step[j]) * rms[j] > 1e-3) m.push(j); return m; };
  const extreme = () => { let m = 0; for (let i = 0; i < n; i++) m = Math.max(m, Math.abs(eta[i])); return m > 12; };

  for (let it = 1; it <= maxIter; it++) {
    weights();
    const inv = invSpd(crossprod(X, w), k);
    if (!inv) return fail(extreme() ? "separation" : "singular", moving(), it);
    step = symMatVec(inv, k, tMatVec(X, r)) as Float64Array<ArrayBuffer>;
    let scale = 1, next = beta, nextEta = eta, nextLl = -Infinity;
    for (let h = 0; h < 30; h++, scale /= 2) {
      next = beta.map((b, j) => b + scale * step[j]) as Float64Array<ArrayBuffer>; nextEta = matVec(X, next) as Float64Array<ArrayBuffer>; nextLl = logLikOf(nextEta, y);
      if (nextLl >= ll - 1e-10 * Math.abs(ll)) break;
    }
    beta = next; eta = nextEta; ll = nextLl;
    let delta = 0; for (let j = 0; j < k; j++) delta = Math.max(delta, Math.abs(step[j]) * rms[j]);
    if (!Number.isFinite(delta)) return fail(extreme() ? "separation" : "no_convergence", moving(), it);
    if (delta < LOGIT_TOL) {
      weights();
      const cov = invSpd(crossprod(X, w), k); if (!cov) return fail(extreme() ? "separation" : "singular", [], it);
      const se = new Float64Array(k), p = new Float64Array(k);
      for (let j = 0; j < k; j++) { se[j] = Math.sqrt(cov[j * k + j]); p[j] = normalTwoSided(beta[j] / se[j]); }
      return { status: "ok", coef: beta, cov, se, p, logLik: ll, logLikNull: llNull, pseudoR2: 1 - ll / llNull, iterations: it, unstable: [] };
    }
  }
  return fail(extreme() ? "separation" : "no_convergence", moving(), maxIter);
}

const expit = (e: number) => (e >= 0 ? 1 / (1 + Math.exp(-e)) : Math.exp(e) / (1 + Math.exp(e)));

/**
 * Average marginal effect of moving every row from the reference category to category `target`, holding the other
 * columns at their observed values: mean of P(y=1 | target) - P(y=1 | reference). `set` lists all indicator columns of
 * the same factor; they are zeroed first so a row belonging to a third category is not counted in two at once.
 * Standard error by the delta method (covariates treated as fixed).
 */
export function averageMarginalEffect(X: Mat, fit: Pick<LogitFit, "coef" | "cov">, target: number, set: number[]) {
  const { n, k, a } = X; const { coef, cov } = fit; const others = new Set(set);
  const g = new Float64Array(k); let eff = 0;
  for (let i = 0; i < n; i++) {
    let e0 = 0; for (let j = 0; j < k; j++) if (!others.has(j)) e0 += a[i * k + j] * coef[j];
    const p0 = expit(e0), p1 = expit(e0 + coef[target]); const d0 = p0 * (1 - p0), d1 = p1 * (1 - p1);
    eff += p1 - p0;
    for (let j = 0; j < k; j++) if (!others.has(j)) g[j] += (d1 - d0) * a[i * k + j];
    g[target] += d1;
  }
  for (let j = 0; j < k; j++) g[j] /= n;
  let v = 0; const Vg = symMatVec(cov, k, g); for (let j = 0; j < k; j++) v += g[j] * Vg[j];
  const est = eff / n, se = Math.sqrt(v);
  return { est, se, lo: est - Z975 * se, hi: est + Z975 * se };
}

export interface OlsFit {
  status: "ok" | "singular" | "leverage"; coef: Float64Array; cov: Float64Array; se: Float64Array; p: Float64Array;
  df: number; tCrit: number; r2: number; adjR2: number; sigma: number; maxLeverage: number;
}

/** Ordinary least squares with the HC3 heteroskedasticity-consistent covariance matrix and t(n - k) inference. */
export function fitOlsHc3(X: Mat, y: ArrayLike<number>): OlsFit {
  const { n, k, a } = X; const nan = (m: number) => new Float64Array(m).fill(NaN);
  const fail = (status: OlsFit["status"], maxLeverage = NaN): OlsFit => ({ status, coef: nan(k), cov: nan(k * k), se: nan(k), p: nan(k), df: n - k, tCrit: NaN, r2: NaN, adjR2: NaN, sigma: NaN, maxLeverage });
  if (n <= k) return fail("singular");
  const inv = invSpd(crossprod(X), k); if (!inv) return fail("singular");
  const coef = symMatVec(inv, k, tMatVec(X, y));
  const resid = () => { const f = matVec(X, coef); const e = new Float64Array(n); for (let i = 0; i < n; i++) e[i] = y[i] - f[i]; return e; };
  let e = resid(); const fix = symMatVec(inv, k, tMatVec(X, e)); for (let j = 0; j < k; j++) coef[j] += fix[j]; e = resid(); // one refinement step
  let ym = 0; for (let i = 0; i < n; i++) ym += y[i] / n;
  let rss = 0, tss = 0; for (let i = 0; i < n; i++) { rss += e[i] ** 2; tss += (y[i] - ym) ** 2; }
  const w = new Float64Array(n); let maxH = 0;
  for (let i = 0; i < n; i++) {
    let h = 0; for (let p = 0; p < k; p++) { const v = a[i * k + p]; if (v === 0) continue; for (let q = 0; q < k; q++) h += v * inv[p * k + q] * a[i * k + q]; }
    maxH = Math.max(maxH, h); w[i] = (e[i] / (1 - h)) ** 2;
  }
  if (maxH > 1 - 1e-8) return fail("leverage", maxH);
  const M = crossprod(X, w), T = new Float64Array(k * k), cov = new Float64Array(k * k);
  for (let p = 0; p < k; p++) for (let q = 0; q < k; q++) { let s = 0; for (let m = 0; m < k; m++) s += inv[p * k + m] * M[m * k + q]; T[p * k + q] = s; }
  for (let p = 0; p < k; p++) for (let q = 0; q < k; q++) { let s = 0; for (let m = 0; m < k; m++) s += T[p * k + m] * inv[m * k + q]; cov[p * k + q] = s; }
  const df = n - k; const se = new Float64Array(k), p = new Float64Array(k);
  for (let j = 0; j < k; j++) { se[j] = Math.sqrt(cov[j * k + j]); p[j] = tTwoSided(coef[j] / se[j], df); }
  const r2 = tss > 0 ? 1 - rss / tss : NaN;
  return { status: "ok", coef, cov, se, p, df, tCrit: tCritical(df), r2, adjR2: 1 - ((1 - r2) * (n - 1)) / df, sigma: Math.sqrt(rss / df), maxLeverage: maxH };
}

/** Benjamini-Hochberg adjusted p-values, in the input order. */
export function benjaminiHochberg(p: number[]): number[] {
  const m = p.length; const order = p.map((_, i) => i).sort((i, j) => p[j] - p[i] || j - i); // largest first
  const out = new Array<number>(m); let run = 1;
  order.forEach((i, r) => { run = Math.min(run, (p[i] * m) / (m - r)); out[i] = run; });
  return out;
}
