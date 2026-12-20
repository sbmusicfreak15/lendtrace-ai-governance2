// Browser client for /api/data (the synthetic dataset in Postgres).
//  * useView(): server-computed page views for the read-only pages.
//  * loadTenant(): the records the browser store starts from. Small collections first (the app can render),
//    then loans, overrides, notices and events in pages; this browser's action journal is replayed on top.
import { useEffect, useRef, useState } from "react";
import type { BaseDataset } from "../data/base";
import type { MonitoringInfo, RoleId } from "../data/types";

export class ApiError extends Error {
  constructor(public status: number, public code: string, public reason?: string) { super(reason || code); }
}

// Non-finite numbers arrive as {"$nf":"NaN"} (JSON has no NaN); restore them.
const revive = (_k: string, v: any) => (v && typeof v === "object" && !Array.isArray(v) && typeof v.$nf === "string" && Object.keys(v).length === 1 ? Number(v.$nf) : v);

export async function apiGet<T = any>(params: Record<string, string | number | boolean | undefined | null>, role: RoleId, signal?: AbortSignal): Promise<T> {
  const qs = Object.entries(params).filter(([, v]) => v != null && v !== "" && v !== false).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
  let res: Response;
  try { res = await fetch(`/api/data?${qs}`, { headers: { "x-lt-role": role, accept: "application/json" }, signal, credentials: "same-origin" }); }
  catch (e) { if ((e as Error).name === "AbortError") throw e; throw new ApiError(0, "network_error", "Could not reach the server."); }
  const text = await res.text();
  let body: any = null; try { body = JSON.parse(text, revive); } catch { /* non-JSON error page */ }
  if (!res.ok) throw new ApiError(res.status, body?.error ?? "http_" + res.status, body?.reason ?? body?.message);
  return body as T;
}

// ---------------------------------------------------------------- page views

export interface ViewResult<T> { data: T | null; error: ApiError | null; loading: boolean; reload: () => void }
const viewCache = new Map<string, unknown>();
const MAX_CACHE = 40;

/** Fetches a server view; re-fetches when the tenant, role or params change. Stale data stays visible while reloading. */
export function useView<T>(inst: string, role: RoleId, name: string | null, params: Record<string, string | number | boolean | undefined | null> = {}): ViewResult<T> {
  const key = name ? JSON.stringify([inst, role, name, Object.entries(params).filter(([, v]) => v != null && v !== "").sort()]) : "";
  const [state, setState] = useState<{ key: string; data: T | null; error: ApiError | null; loading: boolean }>(() => ({ key, data: (viewCache.get(key) as T) ?? null, error: null, loading: !!name }));
  const [nonce, setNonce] = useState(0);
  const last = useRef<T | null>(state.data);
  useEffect(() => {
    if (!name) return;
    const cached = viewCache.get(key) as T | undefined;
    if (cached && nonce === 0) { last.current = cached; setState({ key, data: cached, error: null, loading: false }); return; }
    const ctl = new AbortController();
    setState({ key, data: last.current, error: null, loading: true });
    apiGet<T>({ op: "view", name, tenant: inst, ...params }, role, ctl.signal)
      .then((data) => { viewCache.set(key, data); if (viewCache.size > MAX_CACHE) viewCache.delete(viewCache.keys().next().value!); last.current = data; setState({ key, data, error: null, loading: false }); })
      .catch((e) => { if (e.name !== "AbortError") setState({ key, data: null, error: e instanceof ApiError ? e : new ApiError(0, "error", String(e)), loading: false }); });
    return () => ctl.abort();
  }, [key, nonce]);
  const fresh = state.key === key;
  return { data: fresh ? state.data : last.current, error: fresh ? state.error : null, loading: !fresh || state.loading, reload: () => { viewCache.delete(key); setNonce((n) => n + 1); } };
}
export function clearViewCache() { viewCache.clear(); }

// ---------------------------------------------------------------- store snapshot

export interface CoreSnapshot extends Omit<BaseDataset, "loans" | "overrides" | "notices" | "events"> {
  digest: string; generatorVersion: string; seededAt: string; counts: Record<string, number>;
  pages: { loans: number; events: number; loanPageSize: number; eventPageSize: number };
}
export interface LoadProgress { done: number; total: number }

async function pool<T>(jobs: (() => Promise<T>)[], width: number, onDone: () => void): Promise<T[]> {
  const out: T[] = new Array(jobs.length); let next = 0;
  const run = async () => { while (next < jobs.length) { const i = next++; out[i] = await jobs[i](); onDone(); } };
  await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, run));
  return out;
}

export async function loadCore(inst: string, role: RoleId): Promise<CoreSnapshot> {
  const { requestId: _r, tenant: _t, ...core } = await apiGet<CoreSnapshot & { tenant?: string; requestId?: string }>({ op: "snapshot", part: "core", tenant: inst }, role);
  return { ...core, inst } as CoreSnapshot;
}

/** Loads the large collections. Returns the full base dataset (without monitoring data). */
export async function loadRest(core: CoreSnapshot, role: RoleId, onProgress: (p: LoadProgress) => void): Promise<BaseDataset> {
  const inst = core.inst;
  const jobs: (() => Promise<any>)[] = [
    () => apiGet({ op: "snapshot", part: "records", tenant: inst }, role),
    ...Array.from({ length: core.pages.loans }, (_, i) => () => apiGet({ op: "snapshot", part: "loans", page: i, tenant: inst }, role)),
    ...Array.from({ length: core.pages.events }, (_, i) => () => apiGet({ op: "snapshot", part: "events", page: i, tenant: inst }, role)),
  ];
  let done = 0; const total = jobs.length; onProgress({ done, total });
  const parts = await pool(jobs, 4, () => onProgress({ done: ++done, total }));
  const [records, ...pages] = parts;
  const loans = pages.slice(0, core.pages.loans).flatMap((p) => p.loans);
  const events = pages.slice(core.pages.loans).flatMap((p) => p.events);
  const { digest: _d, generatorVersion: _g, seededAt: _s, counts: _c, pages: _p, ...small } = core as any;
  return { ...small, inst, loans, overrides: records.overrides, notices: records.notices, events } as BaseDataset;
}

export async function loadMonitoring(inst: string, role: RoleId): Promise<Map<string, MonitoringInfo>> {
  const r = await apiGet<{ rows: [string, any, any, any][] }>({ op: "snapshot", part: "monitoring", tenant: inst }, role);
  return new Map(r.rows.map(([id, cohort, ageBand, sex]) => [id, { cohort, ageBand, sex }]));
}

export function coreBase(core: CoreSnapshot): BaseDataset {
  const { digest: _d, generatorVersion: _g, seededAt: _s, counts: _c, pages: _p, ...small } = core as any;
  return { ...small, loans: [], overrides: [], notices: [], events: [] } as BaseDataset;
}
