import { createContext, useContext, useEffect, useState, useMemo, useCallback, useRef, type ReactNode } from "react";
import { ApiError, apiGet, refreshOnFocus, refreshViews, sendAction, useView, type ViewResult } from "./api";
import type { ShellData } from "../data/workspaceViews";
import { can, routeAccess, type Perm } from "../data/permissions";
import { empById } from "../data/reference";
import { demoSignIn, type Session } from "./auth";
import type { RoleId } from "../data/types";
import { DAY, DEMO_NOW, DATA_START } from "../lib/core";

// ---------------- router ----------------
export interface Route { path: string; query: Record<string, string> }
export function parseHash(): Route {
  const h = (typeof location !== "undefined" ? location.hash : "").replace(/^#/, "") || "/";
  const [path, qs] = h.split("?");
  const query: Record<string, string> = Object.fromEntries((qs ?? "").split("&").map((part) => part.split("=")).filter(([k]) => k).map(([k, v]) => [decodeURIComponent(k), decodeURIComponent(v ?? "")]));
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
  /** Who is acting, in which role and at which institution: the server's session. */
  session: Session; role: RoleId; user: string; userName: string; inst: string; range: RangeKey;
  /** What the page frame shows: open alerts, open complaints, the workspace epoch. Empty until loaded. */
  shell: ShellData;
  /** Demo sessions only: signs in as another synthetic person or institution, which replaces the session. */
  switchPersona: (p: { role?: RoleId; user?: string; inst?: string }) => Promise<boolean>; setRange: (r: RangeKey) => void;
  can: (p: Perm) => boolean; /** Records an action on the server. Resolves to its result, or null when it was refused (the reason is shown). */
  act: (type: string, payload: any, okMsg?: string) => Promise<any>;
  /** Runs an import check without recording anything. */
  check: (type: string, payload: any) => Promise<any>;
  /** One server view, outside of rendering (exports, reports). */
  fetchView: <T = any>(name: string, params?: Record<string, string | number | boolean | undefined | null>) => Promise<T>;
  localNotice: boolean; dismissLocalNotice: () => void; toast: (t: string, tone?: Toast["tone"]) => void;
  routeBlocked: (path: string) => string | null; toasts: Toast[]; tourOn: boolean; setTour: (b: boolean) => void; tourStep: number; setTourStep: (n: number) => void;
}
const C = createContext<Ctx | null>(null);
export const useApp = () => useContext(C)!;

const EMPTY_SHELL: ShellData = { workspace: { epoch: 0, actions: 0, startedAt: null }, openAlerts: 0, alerts: [], openComplaints: null, tourComplaint: null, approvals: {} };

/** Earlier versions kept actions in this browser. They are not used any more: remove them and say so once. */
function clearOldJournal(): boolean {
  let had = false;
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith("lendtrace.journal.")) { if ((localStorage.getItem(k) ?? "[]").length > 2) had = true; localStorage.removeItem(k); }
  } catch { /* storage not available */ }
  return had;
}

function ls<T>(k: string, d: T): T { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } }
function lsSet(k: string, v: unknown) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } }

export function AppProvider({ session, children, loading }: { session: Session; children: ReactNode; loading: (v: ViewResult<ShellData>) => ReactNode }) {
  // Always from the server's session, never from this browser.
  const { tenant: inst, role, user } = session;
  const [range, setRangeS] = useState<RangeKey>(() => ls("lendtrace.range", "all"));
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [tourOn, setTourS] = useState<boolean>(() => ls("lendtrace.tour", false));
  const [tourStep, setTourStepS] = useState<number>(() => ls("lendtrace.tourStep", 0));
  const [localNotice, setLocalNotice] = useState(clearOldJournal);
  const shellView = useView<ShellData>(inst, role, "shell");
  const shell = shellView.data ?? EMPTY_SHELL;
  useEffect(refreshOnFocus, []);
  const seenSession = useRef(session.sessionId);
  useEffect(() => { if (seenSession.current !== session.sessionId) { seenSession.current = session.sessionId; refreshViews(); } }, [session.sessionId]);
  const toast = useCallback((text: string, tone: Toast["tone"] = "ok") => { const id = Date.now() + Math.random(); setToasts((t) => [...t, { id, text, tone }]); setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "error" ? 6500 : 4000); }, []);
  const fail = useCallback((e: unknown) => {
    const err = e instanceof ApiError ? e : new ApiError(0, "error", "Unexpected error: " + (e as Error).message);
    if (err.code === "workspace_reset") refreshViews();
    toast(err.reason || err.code, "error");
    return null;
  }, [toast]);
  const value = useMemo<Ctx>(() => ({
    session, role, user, userName: session.userName, inst, range, shell, localNotice, dismissLocalNotice: () => setLocalNotice(false),
    switchPersona: async (p) => {
      try { await demoSignIn({ tenant: p.inst ?? inst, role: p.role ?? role, user: p.user ?? (p.role ? undefined : user) }); return true; }
      catch (e) { toast((e as Error).message, "error"); return false; }
    },
    setRange: (r) => { setRangeS(r); lsSet("lendtrace.range", r); },
    can: (p) => can(role, p),
    act: async (type, payload, okMsg) => {
      try { const r = await sendAction(type, payload, { epoch: shell.workspace.epoch || undefined }); refreshViews(); if (okMsg) toast(okMsg); return r.result ?? {}; }
      catch (e) { return fail(e); }
    },
    check: async (type, payload) => { try { return (await sendAction(type, payload, { dryRun: true })).result; } catch (e) { return fail(e); } },
    fetchView: (name, params = {}) => apiGet({ op: "view", name, ...params }),
    toast, routeBlocked: (p) => routeAccess(role, p), toasts,
    tourOn, setTour: (b) => { setTourS(b); lsSet("lendtrace.tour", b); }, tourStep, setTourStep: (n) => { setTourStepS(n); lsSet("lendtrace.tourStep", n); },
  }), [session, range, toasts, tourOn, tourStep, toast, fail, shell, localNotice]);
  if (!shellView.data && (shellView.error || !shellView.loading)) return <>{loading(shellView)}</>;
  return <C.Provider value={value}>{children}</C.Provider>;
}

export const userName = (id: string) => empById(id)?.name ?? id;
