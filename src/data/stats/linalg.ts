// Small dense linear algebra for regression designs (thousands of rows, tens of columns). No dependencies.

/** Row-major matrix: n rows, k columns. */
export interface Mat { n: number; k: number; a: Float64Array }

export function fromRows(rows: ArrayLike<number>[], k = rows[0]?.length ?? 0): Mat {
  const a = new Float64Array(rows.length * k);
  rows.forEach((r, i) => { for (let j = 0; j < k; j++) a[i * k + j] = r[j]; });
  return { n: rows.length, k, a };
}

/** X'WX (w omitted means W = I), as a full symmetric k x k matrix. */
export function crossprod(X: Mat, w?: ArrayLike<number>): Float64Array {
  const { n, k, a } = X; const S = new Float64Array(k * k);
  for (let i = 0; i < n; i++) {
    const o = i * k, wi = w ? w[i] : 1;
    for (let p = 0; p < k; p++) { const v = a[o + p] * wi; if (v === 0) continue; for (let q = p; q < k; q++) S[p * k + q] += v * a[o + q]; }
  }
  for (let p = 0; p < k; p++) for (let q = 0; q < p; q++) S[p * k + q] = S[q * k + p];
  return S;
}

export function matVec(X: Mat, b: ArrayLike<number>): Float64Array {
  const { n, k, a } = X; const out = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < k; j++) s += a[i * k + j] * b[j]; out[i] = s; }
  return out;
}
export function tMatVec(X: Mat, v: ArrayLike<number>): Float64Array {
  const { n, k, a } = X; const out = new Float64Array(k);
  for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) out[j] += a[i * k + j] * v[i];
  return out;
}

/** Inverse of a symmetric positive definite matrix (Cholesky on the unit-diagonal scaling); null when it is not. */
export function invSpd(S: Float64Array, k: number, tol = 1e-13): Float64Array | null {
  const d = new Float64Array(k);
  for (let i = 0; i < k; i++) { const v = S[i * k + i]; if (!(v > 0) || !Number.isFinite(v)) return null; d[i] = 1 / Math.sqrt(v); if (!Number.isFinite(d[i])) return null; }
  const L = new Float64Array(k * k);
  for (let j = 0; j < k; j++) {
    let s = 1; for (let m = 0; m < j; m++) s -= L[j * k + m] ** 2;
    if (!(s > tol)) return null;
    const ljj = Math.sqrt(s); L[j * k + j] = ljj;
    for (let i = j + 1; i < k; i++) { let t = S[i * k + j] * d[i] * d[j]; for (let m = 0; m < j; m++) t -= L[i * k + m] * L[j * k + m]; L[i * k + j] = t / ljj; }
  }
  // inverse of L, then inv = d L^-T L^-1 d
  const Li = new Float64Array(k * k);
  for (let j = 0; j < k; j++) {
    Li[j * k + j] = 1 / L[j * k + j];
    for (let i = j + 1; i < k; i++) { let t = 0; for (let m = j; m < i; m++) t -= L[i * k + m] * Li[m * k + j]; Li[i * k + j] = t / L[i * k + i]; }
  }
  const inv = new Float64Array(k * k);
  for (let p = 0; p < k; p++) for (let q = p; q < k; q++) { let t = 0; for (let m = q; m < k; m++) t += Li[m * k + p] * Li[m * k + q]; inv[p * k + q] = inv[q * k + p] = t * d[p] * d[q]; }
  return inv;
}

export function symMatVec(S: Float64Array, k: number, v: ArrayLike<number>): Float64Array {
  const out = new Float64Array(k);
  for (let i = 0; i < k; i++) { let s = 0; for (let j = 0; j < k; j++) s += S[i * k + j] * v[j]; out[i] = s; }
  return out;
}

/**
 * Left-to-right column independence (Gram-Schmidt with re-orthogonalization). Returns, for each column, whether it
 * is linearly independent of the independent columns before it. Zero columns are dependent.
 */
export function independentColumns(X: Mat, tol = 1e-8): boolean[] {
  const { n, k, a } = X; const Q: Float64Array[] = []; const out: boolean[] = [];
  for (let j = 0; j < k; j++) {
    const v = new Float64Array(n); let norm = 0;
    for (let i = 0; i < n; i++) { v[i] = a[i * k + j]; norm += v[i] * v[i]; }
    norm = Math.sqrt(norm);
    if (norm === 0) { out.push(false); continue; }
    for (let pass = 0; pass < 2; pass++) for (const q of Q) { let s = 0; for (let i = 0; i < n; i++) s += q[i] * v[i]; for (let i = 0; i < n; i++) v[i] -= s * q[i]; }
    let r = 0; for (let i = 0; i < n; i++) r += v[i] * v[i]; r = Math.sqrt(r);
    const ok = r > tol * norm; out.push(ok);
    if (ok) { for (let i = 0; i < n; i++) v[i] /= r; Q.push(v); }
  }
  return out;
}

/** Eigenvalues of a symmetric matrix (cyclic Jacobi), ascending. */
export function symEigenvalues(S: Float64Array, k: number): number[] {
  const A = Float64Array.from(S);
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0; for (let p = 0; p < k; p++) for (let q = p + 1; q < k; q++) off += A[p * k + q] ** 2;
    if (off < 1e-26) break;
    for (let p = 0; p < k; p++) for (let q = p + 1; q < k; q++) {
      const apq = A[p * k + q]; if (apq === 0) continue;
      const th = (A[q * k + q] - A[p * k + p]) / (2 * apq); const t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let i = 0; i < k; i++) { const x = A[i * k + p], y = A[i * k + q]; A[i * k + p] = c * x - s * y; A[i * k + q] = s * x + c * y; }
      for (let i = 0; i < k; i++) { const x = A[p * k + i], y = A[q * k + i]; A[p * k + i] = c * x - s * y; A[q * k + i] = s * x + c * y; }
    }
  }
  return Array.from({ length: k }, (_, i) => A[i * k + i]).sort((x, y) => x - y);
}

/** Condition number of X after scaling each column to unit length (Belsley, Kuh and Welsch). */
export function conditionNumber(X: Mat): number {
  const S = crossprod(X), k = X.k; const d = Array.from({ length: k }, (_, i) => 1 / Math.sqrt(S[i * k + i]));
  for (let p = 0; p < k; p++) for (let q = 0; q < k; q++) S[p * k + q] *= d[p] * d[q];
  const ev = symEigenvalues(S, k); return ev[0] > 0 ? Math.sqrt(ev[k - 1] / ev[0]) : Infinity;
}

/** Variance inflation factor of every column except the first (the intercept): diagonal of the inverse correlation matrix. */
export function vifs(X: Mat): number[] {
  const { n, k, a } = X; const m = k - 1; if (m < 1) return [];
  const mean = new Float64Array(m); for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) mean[j] += a[i * k + j + 1] / n;
  const C: Mat = { n, k: m, a: new Float64Array(n * m) };
  for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) C.a[i * m + j] = a[i * k + j + 1] - mean[j];
  const S = crossprod(C), inv = invSpd(S, m);
  return Array.from({ length: m }, (_, j) => (inv ? S[j * m + j] * inv[j * m + j] : Infinity));
}
