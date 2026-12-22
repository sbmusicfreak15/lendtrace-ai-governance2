// Browser client for the LendTrace API.
//  * useView(): server-computed page views (GET /api/data). The browser never downloads the dataset.
//  * sendAction(): records a user action (POST /api/actions). Afterwards every view on screen is fetched again.
// Views are also refreshed when the tab gets focus again, so actions by other people show up.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { RoleId } from "../data/types";
import { getAuth, noteContact, refreshAuth } from "./auth";

export class ApiError extends Error {
  constructor(public status: number, public code: string, public reason?: string) { super(reason || code); }
}

// Non-finite numbers arrive as {"$nf":"NaN"} (JSON has no NaN); restore them.
const revive = (_k: string, v: any) => (v && typeof v === "object" && !Array.isArray(v) && typeof v.$nf === "string" && Object.keys(v).length === 1 ? Number(v.$nf) : v);

/** GET /api/data. The institution and role are the session's; nothing sent from here can change them. */
export async function apiGet<T = any>(params: Record<string, string | number | boolean | undefined | null>, signal?: AbortSignal): Promise<T> {
  const qs = Object.entries(params).filter(([, v]) => v != null && v !== "" && v !== false).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
  let res: Response;
  try { res = await fetch(`/api/data?${qs}`, { headers: { accept: "application/json" }, signal, credentials: "same-origin" }); }
  catch (e) { if ((e as Error).name === "AbortError") throw e; throw new ApiError(0, "network_error", "Could not reach the server."); }
  const text = await res.text();
  let body: any = null; try { body = JSON.parse(text, revive); } catch { /* non-JSON error page */ }
  if (res.status === 401) void refreshAuth(); else noteContact();
  if (!res.ok) throw new ApiError(res.status, body?.error ?? "http_" + res.status, body?.reason ?? body?.message);
  // The server answers for whoever the cookie says is signed in. If another tab switched person, start over as them.
  const me = getAuth().session;
  if (me && body && (body.tenant !== me.tenant || body.role !== me.role)) { void refreshAuth(); throw new ApiError(409, "session_changed", "The session changed in another tab. Reloading for the new person."); }
  return body as T;
}

// ---------------------------------------------------------------- page views

export interface ViewResult<T> { data: T | null; error: ApiError | null; loading: boolean; reload: () => void }
const viewCache = new Map<string, unknown>();
const MAX_CACHE = 40;

let version = 0; let refreshedAt = Date.now();
const versionListeners = new Set<() => void>();
/** Fetches every view on screen again; what is shown stays visible until the new data arrives. */
export function refreshViews() { viewCache.clear(); version++; refreshedAt = Date.now(); versionListeners.forEach((f) => f()); }
const subscribe = (f: () => void) => { versionListeners.add(f); return () => { versionListeners.delete(f); }; };
const FOCUS_REFRESH_MS = 10_000;
/** Refreshes when the tab becomes visible or focused again. Returns the cleanup. */
export function refreshOnFocus() {
  const f = () => { if (!document.hidden && Date.now() - refreshedAt > FOCUS_REFRESH_MS) refreshViews(); };
  document.addEventListener("visibilitychange", f); window.addEventListener("focus", f);
  return () => { document.removeEventListener("visibilitychange", f); window.removeEventListener("focus", f); };
}

/** Fetches a server view for the session (inst and role only tell cached answers apart); re-fetches when they, the params or the recorded actions change. Stale data stays visible while reloading. */
export function useView<T>(inst: string, role: RoleId, name: string | null, params: Record<string, string | number | boolean | undefined | null> = {}): ViewResult<T> {
  const key = name ? JSON.stringify([inst, role, name, Object.entries(params).filter(([, v]) => v != null && v !== "").sort()]) : "";
  const scope = JSON.stringify([inst, role, name]); // data of another tenant, role or view is never shown as "stale"
  const ver = useSyncExternalStore(subscribe, () => version);
  const [state, setState] = useState<{ key: string; data: T | null; error: ApiError | null; loading: boolean }>(() => ({ key, data: (viewCache.get(key) as T) ?? null, error: null, loading: !!name }));
  const [nonce, setNonce] = useState(0);
  const last = useRef<{ scope: string; data: T | null }>({ scope, data: state.data });
  if (last.current.scope !== scope) last.current = { scope, data: null };
  useEffect(() => {
    if (!name) return;
    const cached = viewCache.get(key) as T | undefined;
    if (cached) { last.current = { scope, data: cached }; setState({ key, data: cached, error: null, loading: false }); return; }
    const ctl = new AbortController(); const startedAt = version;
    setState({ key, data: last.current.data, error: null, loading: true });
    apiGet<T>({ op: "view", name, ...params }, ctl.signal)
      .then((data) => { if (startedAt === version) { viewCache.set(key, data); if (viewCache.size > MAX_CACHE) viewCache.delete(viewCache.keys().next().value!); } last.current = { scope, data }; setState({ key, data, error: null, loading: false }); })
      .catch((e) => { if (e.name !== "AbortError") { const err = e instanceof ApiError ? e : new ApiError(0, "error", String(e)); setState({ key, data: [401, 403, 404].includes(err.status) ? null : last.current.data, error: err, loading: false }); } });
    return () => ctl.abort();
  }, [key, nonce, ver]);
  const fresh = state.key === key;
  return { data: fresh ? state.data : last.current.data, error: fresh ? state.error : null, loading: !fresh || state.loading, reload: () => { viewCache.delete(key); setNonce((n) => n + 1); } };
}
export function clearViewCache() { viewCache.clear(); }

// ---------------------------------------------------------------- actions

const inFlight = new Map<string, Promise<any>>();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Records one action. Who acts and as what comes from the server's session; the request carries only what was entered.
 * The key makes it safe to repeat: a retry after a lost answer, or a double click, records the action once.
 */
export function sendAction(type: string, payload: unknown, opts: { epoch?: number; dryRun?: boolean }): Promise<any> {
  const same = JSON.stringify([type, payload, getAuth().session?.sessionId, !!opts.dryRun]);
  const running = inFlight.get(same); if (running) return running;
  const body = JSON.stringify({ type, payload, key: crypto.randomUUID(), epoch: opts.epoch, dryRun: opts.dryRun || undefined });
  const attempt = async (n: number): Promise<any> => {
    let res: Response;
    try { res = await fetch("/api/actions", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-lt-request": "1" }, body }); }
    catch { if (n < 2) { await wait(800 * (n + 1)); return attempt(n + 1); } throw new ApiError(0, "network_error", "Could not reach the server. The action may not have been recorded."); }
    let answer: any = null; try { answer = await res.json(); } catch { /* error page */ }
    if (res.status === 503 && n < 2) { await wait(800 * (n + 1)); return attempt(n + 1); }
    if (res.status === 401 || answer?.error === "elevation_required") void refreshAuth(); else noteContact();
    if (!res.ok || !answer) throw new ApiError(res.status, answer?.error ?? "http_" + res.status, answer?.message ?? "The action was not recorded.");
    return answer;
  };
  const p = attempt(0).finally(() => inFlight.delete(same));
  inFlight.set(same, p);
  return p;
}
