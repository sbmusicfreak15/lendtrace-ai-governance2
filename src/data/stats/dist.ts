// Probability distributions used by the regression module. No dependencies.
// Tail probabilities come from the regularized incomplete gamma and beta functions, so very small p-values keep
// their relative precision (1 - cdf(z) would not). Checked against SciPy in tests/stats.test.mjs.

const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

/** ln Γ(x) for x > 0 (Lanczos, g = 7). */
export function lnGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  const z = x - 1; let a = LANCZOS[0]; const t = z + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i] / (z + i);
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Upper regularized incomplete gamma Q(a, x). */
export function gammaQ(a: number, x: number): number {
  if (!(x > 0)) return 1;
  const front = Math.exp(-x + a * Math.log(x) - lnGamma(a));
  if (x < a + 1) {
    let ap = a, del = 1 / a, s = del;
    for (let i = 0; i < 1000; i++) { ap++; del *= x / ap; s += del; if (Math.abs(del) < Math.abs(s) * 1e-17) break; }
    return 1 - s * front;
  }
  // Lentz continued fraction
  const tiny = 1e-300; let b = x + 1 - a, c = 1 / tiny, d = 1 / b, h = d;
  for (let i = 1; i < 10000; i++) {
    const an = -i * (i - a); b += 2;
    d = an * d + b; if (Math.abs(d) < tiny) d = tiny;
    c = b + an / c; if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d; const del = d * c; h *= del;
    if (Math.abs(del - 1) < 1e-16) break;
  }
  return front * h;
}

/** Two-sided p-value for a standard normal statistic. */
export function normalTwoSided(z: number): number {
  return Number.isFinite(z) ? Math.min(1, gammaQ(0.5, (z * z) / 2)) : Number.isNaN(z) ? NaN : 0;
}

function betaCf(a: number, b: number, x: number): number {
  const tiny = 1e-300; const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - (qab * x) / qap; if (Math.abs(d) < tiny) d = tiny; d = 1 / d; let h = d;
  for (let m = 1; m < 10000; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < tiny) d = tiny; c = 1 + aa / c; if (Math.abs(c) < tiny) c = tiny; d = 1 / d; h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < tiny) d = tiny; c = 1 + aa / c; if (Math.abs(c) < tiny) c = tiny; d = 1 / d;
    const del = d * c; h *= del;
    if (Math.abs(del - 1) < 1e-16) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b), given both x and 1 - x to keep precision near the ends. */
export function betaI(a: number, b: number, x: number, xc = 1 - x): number {
  if (x <= 0) return 0; if (xc <= 0) return 1;
  const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(xc));
  return x < (a + 1) / (a + b + 2) ? (front * betaCf(a, b, x)) / a : 1 - (front * betaCf(b, a, xc)) / b;
}

/** Two-sided p-value for Student's t with df degrees of freedom. */
export function tTwoSided(t: number, df: number): number {
  if (Number.isNaN(t)) return NaN; if (!Number.isFinite(t)) return 0;
  const t2 = t * t; return Math.min(1, betaI(df / 2, 0.5, df / (df + t2), t2 / (df + t2)));
}

/** 97.5th percentile of the standard normal distribution. */
export const Z975 = 1.959963984540054;

/** Two-sided critical value: the t with tTwoSided(t, df) = alpha (bisection). */
export function tCritical(df: number, alpha = 0.05): number {
  let lo = 0, hi = 1; while (tTwoSided(hi, df) > alpha) hi *= 2;
  for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2; if (m === lo || m === hi) break; if (tTwoSided(m, df) > alpha) lo = m; else hi = m; }
  return (lo + hi) / 2;
}
