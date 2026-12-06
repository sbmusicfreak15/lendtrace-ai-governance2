import { createContext, useContext, useEffect, useState, useSyncExternalStore, useMemo, useCallback } from "react";
import { Store, ActionError, type State } from "../data/store";
import { can, routeAccess, type Perm } from "../data/permissions";
import { DEMO_USER_FOR_ROLE, empById } from "../data/reference";
import type { RoleId } from "../data/types";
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
  store: Store; s: State; role: RoleId; user: string; inst: string; range: RangeKey;
  setRole: (r: RoleId) => void; setUser: (u: string) => void; setInst: (i: string) => void; setRange: (r: RangeKey) => void;
  can: (p: Perm) => boolean; act: (type: string, payload: any, okMsg?: string) => any; toast: (t: string, tone?: Toast["tone"]) => void;
  routeBlocked: (path: string) => string | null; toasts: Toast[]; tourOn: boolean; setTour: (b: boolean) => void; tourStep: number; setTourStep: (n: number) => void;
}
const C = createContext<Ctx | null>(null);
export const useApp = () => useContext(C)!;

const stores = new Map<string, Store>();
export function getStore(inst: string) { let s = stores.get(inst); if (!s) { s = new Store(inst); stores.set(inst, s); } return s; }
export function hasStore(inst: string) { return stores.has(inst); }

function ls<T>(k: string, d: T): T { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } }
function lsSet(k: string, v: unknown) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } }

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [inst, setInstS] = useState<string>(() => ls("lendtrace.inst", "crfcu"));
  const [role, setRoleS] = useState<RoleId>(() => ls("lendtrace.role", "compliance_officer"));
  const [user, setUserS] = useState<string>(() => ls("lendtrace.user", DEMO_USER_FOR_ROLE[ls<RoleId>("lendtrace.role", "compliance_officer")]));
  const [range, setRangeS] = useState<RangeKey>(() => ls("lendtrace.range", "all"));
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [tourOn, setTourS] = useState<boolean>(() => ls("lendtrace.tour", false));
  const [tourStep, setTourStepS] = useState<number>(() => ls("lendtrace.tourStep", 0));
  const store = getStore(inst);
  const s = useSyncExternalStore(useCallback((f) => store.subscribe(f), [store]), () => store.s);
  const toast = useCallback((text: string, tone: Toast["tone"] = "ok") => { const id = Date.now() + Math.random(); setToasts((t) => [...t, { id, text, tone }]); setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "error" ? 6500 : 4000); }, []);
  const value = useMemo<Ctx>(() => ({
    store, s, role, user, inst, range,
    setRole: (r) => { setRoleS(r); lsSet("lendtrace.role", r); const u = DEMO_USER_FOR_ROLE[r]; setUserS(u); lsSet("lendtrace.user", u); },
    setUser: (u) => { setUserS(u); lsSet("lendtrace.user", u); },
    setInst: (i) => { setInstS(i); lsSet("lendtrace.inst", i); },
    setRange: (r) => { setRangeS(r); lsSet("lendtrace.range", r); },
    can: (p) => can(role, p),
    act: (type, payload, okMsg) => {
      try { const r = store.dispatch(type, payload, { user, role }); if (okMsg) toast(okMsg); return r ?? {}; }
      catch (e) { toast(e instanceof ActionError ? e.message : "Unexpected error: " + (e as Error).message, "error"); if (!(e instanceof ActionError)) console.error(e); return null; }
    },
    toast, routeBlocked: (p) => routeAccess(role, p), toasts,
    tourOn, setTour: (b) => { setTourS(b); lsSet("lendtrace.tour", b); }, tourStep, setTourStep: (n) => { setTourStepS(n); lsSet("lendtrace.tourStep", n); },
  }), [store, s, role, user, inst, range, toasts, tourOn, tourStep, toast]);
  return <C.Provider value={value}>{children}</C.Provider>;
}

export const userName = (id: string) => empById(id)?.name ?? id;
