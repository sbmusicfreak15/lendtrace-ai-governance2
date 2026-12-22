// Core utilities: seeded PRNG, synchronous SHA-256, canonical JSON, formatting.
// Framework-free so the same code runs in the browser, in Node tests and (via shared/) in API functions.

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedFromString(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export class Rng {
  private r: () => number;
  constructor(seed: number | string) {
    this.r = mulberry32(typeof seed === "string" ? seedFromString(seed) : seed);
  }
  next() { return this.r(); }
  int(min: number, max: number) { return Math.floor(this.r() * (max - min + 1)) + min; }
  float(min: number, max: number) { return this.r() * (max - min) + min; }
  bool(p = 0.5) { return this.r() < p; }
  pick<T>(arr: readonly T[]): T { return arr[Math.floor(this.r() * arr.length)]; }
  weighted<T>(items: readonly T[], weights: readonly number[]): T {
    const total = weights.reduce((a, b) => a + b, 0);
    let x = this.r() * total;
    for (let i = 0; i < items.length; i++) { x -= weights[i]; if (x <= 0) return items[i]; }
    return items[items.length - 1];
  }
  normal(mean = 0, sd = 1) {
    const u = 1 - this.r(), v = this.r();
    return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
}

// ---------- SHA-256 (synchronous, UTF-8) ----------
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const W = new Uint32Array(64);
const enc = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

export function sha256(msg: string): string {
  const bytes = enc!.encode(msg);
  const l = bytes.length;
  const withPad = ((l + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(withPad);
  buf.set(bytes);
  buf[l] = 0x80;
  const bitLen = l * 8;
  const dv = new DataView(buf.buffer);
  dv.setUint32(withPad - 4, bitLen >>> 0);
  dv.setUint32(withPad - 8, Math.floor(bitLen / 4294967296));
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  for (let off = 0; off < withPad; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const w15 = W[i - 15], w2 = W[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

/** Deterministic JSON with sorted keys; undefined dropped. Used for hashing. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(o[k])).join(",") + "}";
}

// ---------- time ----------
export const DAY = 86_400_000;
export const DEMO_NOW = Date.UTC(2026, 11, 1, 17, 0, 0); // 2026-12-01 09:00 PT — fixed demo "as-of" clock
export const DATA_START = Date.UTC(2024, 11, 1);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function fmtDate(ts?: number | null) {
  if (ts == null) return "—";
  const d = new Date(ts);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}
export function fmtDateTime(ts?: number | null) {
  if (ts == null) return "—";
  const d = new Date(ts - 8 * 3600_000); // display in Pacific (fixed offset, demo)
  const h = d.getUTCHours(), m = d.getUTCMinutes();
  const ap = h >= 12 ? "PM" : "AM";
  const hh = h % 12 === 0 ? 12 : h % 12;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${hh}:${String(m).padStart(2, "0")} ${ap}`;
}
export function fmtTime(ts: number) {
  const d = new Date(ts - 8 * 3600_000);
  const h = d.getUTCHours(), m = d.getUTCMinutes();
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}
export function isoDay(ts: number) { return new Date(ts).toISOString().slice(0, 10); }
const monthOfDay = new Map<number, string>(); // trends ask for the month of every record many times; a UTC day has one month
export function monthKey(ts: number) {
  const day = Math.floor(ts / 86_400_000); let m = monthOfDay.get(day);
  if (m === undefined) { m = new Date(ts).toISOString().slice(0, 7); if (monthOfDay.size > 10_000) monthOfDay.clear(); monthOfDay.set(day, m); }
  return m;
}
export function monthLabel(key: string) { const [y, m] = key.split("-"); return `${MONTHS[+m - 1]} ’${y.slice(2)}`; }

export const fmtMoney = (n?: number | null) => n == null ? "—" : "$" + Math.round(n).toLocaleString("en-US");
export const fmtPct = (n?: number | null, d = 1) => n == null || !isFinite(n) ? "—" : (n * 100).toFixed(d) + "%";
export const fmtNum = (n?: number | null) => n == null ? "—" : n.toLocaleString("en-US");
export const fmtPP = (n: number) => (n >= 0 ? "+" : "−") + Math.abs(n * 100).toFixed(1) + " pp";
export const pad = (n: number, w: number) => String(n).padStart(w, "0");

export function groupBy<T, K extends string | number>(arr: T[], f: (x: T) => K): Record<K, T[]> {
  const out = {} as Record<K, T[]>;
  for (const x of arr) { const k = f(x); (out[k] ||= []).push(x); }
  return out;
}
export function countBy<T>(arr: T[], f: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of arr) { const k = f(x); out[k] = (out[k] || 0) + 1; }
  return out;
}
export function sum(arr: number[]) { let s = 0; for (const x of arr) s += x; return s; }
export function mean(arr: number[]) { return arr.length ? sum(arr) / arr.length : NaN; }
export function median(arr: number[]) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b); const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function clamp(x: number, a: number, b: number) { return Math.max(a, Math.min(b, x)); }

// Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf)
export function normCdf(z: number) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

export function csvEscape(v: unknown) {
  let s = v == null ? "" : String(v);
  // Spreadsheets run text cells starting with these characters as formulas, and exports contain imported text.
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
export function toCsv(rows: Record<string, unknown>[], cols?: string[]) {
  if (!rows.length) return (cols || []).join(",") + "\n";
  const c = cols || Object.keys(rows[0]);
  return c.join(",") + "\n" + rows.map((r) => c.map((k) => csvEscape(r[k])).join(",")).join("\n") + "\n";
}
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cur = ""; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cur); cur = ""; if (row.some((c) => c !== "")) rows.push(row); row = [];
    } else cur += ch;
  }
  row.push(cur); if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}
