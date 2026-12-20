import { createContext, useContext, useEffect, useState, useSyncExternalStore, useMemo, useCallback, type ReactNode } from "react";
import { Store, ActionError, type State } from "../data/store";
import { ApiError, coreBase, loadCore, loadMonitoring, loadRest, type CoreSnapshot, type LoadProgress } from "./api";
import type { BaseDataset } from "../data/base";
import { can, routeAccess, type Perm } from "../data/permissions";
import { DEMO_USER_FOR_ROLE, empById } from "../data/reference";
import type { Loan, MonitoringInfo, RoleId } from "../data/types";
import { DAY, DEMO_NOW, DATA_START } from "../lib/core";

// ---------------- router ----------------
export interface Route { path: string; query: Record<string, string> }
export function parseHash(): Route {
  const h = (typeof location !== "undefined" ? location.hash : "").replace(/^#/, "") || "/";
  const [path, qs] = h.split("?");
  const query: Record<string, string> = {};
  if (qs) for (const part of qs.split("&")) { const [k, v] = part.split("="); if (k) query[decodeURIComponent(k)] = decodeURIComponent(v ?? ""); }
  return { path: path || "/", query };
}
export function hrefOf(path: string, query?: Record<string, string | number | undefined | null>) {
  const q = query ? Object.entries(query).filter(([, v]) => v != null && v !== "").map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&") : "";
  return "#" + path + (q ? "?" + q : "");
}
export function navigate(path: string, query?: Record<string, string | number | undefined | null>) {
  const h = hrefOf(path, query);
  if (location.hash === h) window.dispatchEvent(new HashChangeEvent("hashchange")); else location.hash = h;
}
export function useRoute() {
  const [r, setR] = useState<Route>(parseHash());
  useEffect(() => { let prev = parseHash().path; const f = () => { const n = parseHash(); setR(n); if (n.path !== prev) { window.scrollTo(0, 0); } prev = n.path; }; window.addEventListener("hashchange", f); return () => window.removeEventListener("hashchange", f); }, []);
  return r;
}

// ---------------- global date range ----------------
export type RangeKey = "all" | "12m" | "6m" | "90d" | "30d" | "ytd";
export const RANGES: { id: RangeKey; label: string }[] = [{ id: "all", label: "All data (24 mo)" }, { id: "12m", label: "Last 12 months" }, { id: "6m", label: "Last 6 months" }, { id: "90d", label: "Last 90 days" }, { id: "30d", label: "Last 30 days" }, { id: "ytd", label: "Year to date" }];
export function rangeBounds(r: RangeKey): { from?: number; to?: number } {
  const now = DEMO_NOW + 5 * DAY;
  switch (r) {
    case "12m": return { from: now - 365 * DAY }; case "6m": return { from: now - 182 * DAY }; case "90d": return { from: now - 90 * DAY }; case "30d": return { from: now - 30 * DAY };
    case "ytd": return { from: Date.UTC(2026, 0, 1) }; default: return { from: DATA_START - DAY };
  }
}

// ---------------- app context ----------------
export interface Toast { id: number; text: string; tone: "ok" | "error" | "info" }
interface Ctx {
  store: Store; s: State; role: RoleId; user: string; inst: string; range: RangeKey; tenant: TenantEntry;
  setRole: (r: RoleId) => void; setUser: (u: string) => void; setInst: (i: string) => void; setRange: (r: RangeKey) => void;
  can: (p: Perm) => boolean; act: (type: string, payload: any, okMsg?: string) => any; toast: (t: string, tone?: Toast["tone"]) => void;
  routeBlocked: (path: string) => string | null; toasts: Toast[]; tourOn: boolean; setTour: (b: boolean) => void; tourStep: number; setTourStep: (n: number) => void;
}
const C = createContext<Ctx | null>(null);
export const useApp = () => useContext(C)!;

// ---------------- tenant data (loaded from the server; see ./api.ts) ----------------
export interface TenantEntry { inst: string; store?: Store; status: "core" | "rest" | "ready" | "error"; progress: LoadProgress; error?: string; restError?: string; base?: BaseDataset; monitoring?: Map<string, MonitoringInfo>; monLoading?: boolean }
const tenants = new Map<string, TenantEntry>();
const tenantListeners = new Set<() => void>();
const notifyTenants = () => tenantListeners.forEach((f) => f());
const update = (t: TenantEntry, patch: Partial<TenantEntry>) => { tenants.set(t.inst, { ...t, ...patch }); notifyTenants(); return tenants.get(t.inst)!; };

function attachMonitoring(loans: Loan[], mon: Map<string, MonitoringInfo>) { for (const l of loans) { const m = mon.get(l.id); if (m) l.mon = m; } }

async function loadTenantRest(inst: string, role: RoleId) {
  let t = tenants.get(inst)!;
  try {
    const core = (t as any).core as CoreSnapshot;
    const base = await loadRest(core, role, (progress) => { t = update(tenants.get(inst)!, { progress }); });
    let mon: Map<string, MonitoringInfo> | undefined;
    if (can(role, "view_protected")) { try { mon = await loadMonitoring(inst, role); attachMonitoring(base.loans, mon); } catch { /* shown as restricted */ } }
    const cur = tenants.get(inst)!;
    cur.store!.loadFull(() => structuredClone(base));
    update(cur, { status: "ready", base, monitoring: mon, restError: undefined });
  } catch (e) {
    update(tenants.get(inst)!, { status: "rest", restError: (e as Error).message || "Could not load all records" });
  }
}

async function loadTenant(inst: string, role: RoleId) {
  const t: TenantEntry = { inst, status: "core", progress: { done: 0, total: 1 } };
  tenants.set(inst, t); notifyTenants();
  try {
    const core = await loadCore(inst, role);
    const store = new Store(inst, { partial: true, base: () => coreBase(core) });
    const cur = update(tenants.get(inst)!, { store, status: "rest", progress: { done: 0, total: 1 + core.pages.loans + core.pages.events } });
    (cur as any).core = core;
    void loadTenantRest(inst, role);
  } catch (e) {
    update(tenants.get(inst)!, { status: "error", error: e instanceof ApiError ? (e.reason || e.code) : (e as Error).message });
  }
}

/** Starts loading a tenant if needed and returns its entry (reactive). */
export function useTenant(inst: string, role: RoleId): TenantEntry {
  const t = useSyncExternalStore(useCallback((f) => { tenantListeners.add(f); return () => { tenantListeners.delete(f); }; }, []), () => tenants.get(inst));
  useEffect(() => { if (!tenants.has(inst)) void loadTenant(inst, role); }, [inst]);
  return t ?? { inst, status: "core", progress: { done: 0, total: 1 } };
}
export function retryTenant(inst: string, role: RoleId) {
  const t = tenants.get(inst);
  if (t?.store && t.status === "rest") { update(t, { restError: undefined }); void loadTenantRest(inst, role); }
  else { tenants.delete(inst); void loadTenant(inst, role); }
}
/** Loads monitoring data when the acting role is allowed to see it (fetched through the fair-lending role server-side). */
async function ensureMonitoring(inst: string, role: RoleId) {
  const t = tenants.get(inst);
  if (!t || t.status !== "ready" || t.monitoring || t.monLoading || !can(role, "view_protected")) return;
  update(t, { monLoading: true });
  try {
    const mon = await loadMonitoring(inst, role);
    const cur = tenants.get(inst)!;
    attachMonitoring(cur.base!.loans, mon); attachMonitoring(cur.store!.s.loans, mon); cur.store!.notify();
    update(cur, { monitoring: mon, monLoading: false });
  } catch { update(tenants.get(inst)!, { monLoading: false }); }
}

function ls<T>(k: string, d: T): T { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } }
function lsSet(k: string, v: unknown) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } }

export function AppProvider({ children, loading }: { children: ReactNode; loading: (t: TenantEntry, retry: () => void) => ReactNode }) {
  const [inst, setInstS] = useState<string>(() => ls("lendtrace.inst", "crfcu"));
  const [role, setRoleS] = useState<RoleId>(() => ls("lendtrace.role", "compliance_officer"));
  const [user, setUserS] = useState<string>(() => ls("lendtrace.user", DEMO_USER_FOR_ROLE[ls<RoleId>("lendtrace.role", "compliance_officer")]));
  const [range, setRangeS] = useState<RangeKey>(() => ls("lendtrace.range", "all"));
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [tourOn, setTourS] = useState<boolean>(() => ls("lendtrace.tour", false));
  const [tourStep, setTourStepS] = useState<number>(() => ls("lendtrace.tourStep", 0));
  const tenant = useTenant(inst, role);
  const store = tenant.store;
  const s = useSyncExternalStore(useCallback((f) => (store ? store.subscribe(f) : () => {}), [store]), () => store?.s ?? null);
  useEffect(() => { void ensureMonitoring(inst, role); }, [inst, role, tenant.status]);
  const toast = useCallback((text: string, tone: Toast["tone"] = "ok") => { const id = Date.now() + Math.random(); setToasts((t) => [...t, { id, text, tone }]); setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "error" ? 6500 : 4000); }, []);
  const value = useMemo<Ctx | null>(() => (!store || !s ? null : {
    store, s, role, user, inst, range, tenant,
    setRole: (r) => { setRoleS(r); lsSet("lendtrace.role", r); const u = DEMO_USER_FOR_ROLE[r]; setUserS(u); lsSet("lendtrace.user", u); },
    setUser: (u) => { setUserS(u); lsSet("lendtrace.user", u); },
    setInst: (i) => { setInstS(i); lsSet("lendtrace.inst", i); },
    setRange: (r) => { setRangeS(r); lsSet("lendtrace.range", r); },
    can: (p) => can(role, p),
    act: (type, payload, okMsg) => {
      if (!store.s.full) { toast("Records are still loading from the database. Try again in a moment.", "info"); return null; }
      try { const r = store.dispatch(type, payload, { user, role }); if (okMsg) toast(okMsg); return r ?? {}; }
      catch (e) { toast(e instanceof ActionError ? e.message : "Unexpected error: " + (e as Error).message, "error"); if (!(e instanceof ActionError)) console.error(e); return null; }
    },
    toast, routeBlocked: (p) => routeAccess(role, p), toasts,
    tourOn, setTour: (b) => { setTourS(b); lsSet("lendtrace.tour", b); }, tourStep, setTourStep: (n) => { setTourStepS(n); lsSet("lendtrace.tourStep", n); },
  }), [store, s, role, user, inst, range, toasts, tourOn, tourStep, toast, tenant]);
  if (!value) return <>{loading(tenant, () => retryTenant(inst, role))}</>;
  return <C.Provider value={value}>{children}</C.Provider>;
}

export const userName = (id: string) => empById(id)?.name ?? id;
