// The browser's view of the signed-in session. The session itself is an HttpOnly cookie this code cannot read; the
// server says who is signed in (GET /api/auth?op=me). Nothing here grants access: every API call is checked on the
// server against the session, so editing this state only changes what the page draws.
import { useSyncExternalStore } from "react";
import type { RoleId } from "../data/types";

export interface Session {
  sessionId: string; tenant: string; role: RoleId; user: string; userName: string; isDemo: boolean; authMethod: "demo" | "oidc" | "passkey"; strongMfa: boolean;
  authTime: string; amr: string[]; elevatedUntil: string | null; expiresAt: string; idleMinutes: number;
}
export interface AuthState { status: "loading" | "ready" | "error"; session: Session | null; demo: boolean; sso: { configured: boolean; problems: string[] }; passkeys: { configured: boolean; problems: string[]; origin: string | null }; ended: boolean; error?: string }

export class AuthError extends Error { constructor(public status: number, public code: string, message?: string) { super(message || code); } }

let state: AuthState = { status: "loading", session: null, demo: false, sso: { configured: false, problems: [] }, passkeys: { configured: false, problems: [], origin: null }, ended: false };
let lastContact = 0;
let started = false;
const listeners = new Set<() => void>();
const set = (patch: Partial<AuthState>) => { state = { ...state, ...patch }; listeners.forEach((f) => f()); };

async function request(op: string, init: RequestInit = {}): Promise<any> {
  let res: Response;
  try { res = await fetch(`/api/auth?op=${op}`, { credentials: "same-origin", ...init }); }
  catch { throw new AuthError(0, "network_error", "Could not reach the server."); }
  let body: any = null; try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || !body) throw new AuthError(res.status, body?.error ?? "http_" + res.status, body?.message ?? (res.ok ? "The sign-in service is not available here." : undefined));
  lastContact = Date.now();
  return body;
}
export const authGet = <T = any>(op: string): Promise<T> => request(op);
export async function authPost<T = any>(op: string, body: unknown = {}): Promise<T> {
  try { return await request(op, { method: "POST", headers: { "content-type": "application/json", "x-lt-request": "1" }, body: JSON.stringify(body) }); }
  catch (e) { if ((e as AuthError).status === 401 || (e as AuthError).code === "elevation_required") void refreshAuth(); throw e; }
}

let inFlight: Promise<void> | null = null;
/** Asks the server who is signed in. Also counts as activity for the 15-minute idle limit. */
export function refreshAuth(): Promise<void> {
  inFlight ??= request("me").then(
    (r) => set({ status: "ready", session: r.session, demo: r.demo, sso: r.sso, passkeys: r.passkeys, error: undefined, ended: r.session ? false : state.ended || !!state.session }),
    (e) => { if (state.status !== "ready") set({ status: "error", error: (e as Error).message }); },
  ).finally(() => { inFlight = null; });
  return inFlight;
}

// Other tabs share the cookie, so tell them when it changes.
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("lendtrace.session");
function adopt(session: Session | null, ended = false) { set({ status: "ready", session, ended }); channel?.postMessage("changed"); }

export async function demoSignIn(p: { tenant: string; role: RoleId; user?: string }) { adopt((await authPost("demo", p)).session); }
export async function signOut() { await authPost("logout"); adopt(null); }
export async function requestElevation(reason: string) { adopt((await authPost("elevate", { reason })).session); }
export async function endElevation() { adopt((await authPost("end-elevation")).session); }
export function ssoSignIn(returnTo: string, strong = false) { location.assign("/api/auth/start?returnTo=" + encodeURIComponent(returnTo) + (strong ? "&strong=1" : "")); }
/** Asks the server for a challenge, lets the browser show its passkey prompt and sends the signed answer back. */
export async function passkeySignIn() {
  const { startAuthentication } = await import("@simplewebauthn/browser");
  const { options } = await authPost("passkey-options");
  adopt((await authPost("passkey-signin", { response: await startAuthentication({ optionsJSON: options }) })).session);
}

function start() {
  started = true;
  void refreshAuth();
  channel?.addEventListener("message", () => { void refreshAuth(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - lastContact > 60_000) void refreshAuth(); });
  // Reading and clicking inside the page is activity too, even when it needs no data from the server.
  const active = () => { if (state.session && Date.now() - lastContact > 4 * 60_000) void refreshAuth(); };
  document.addEventListener("pointerdown", active, { passive: true }); document.addEventListener("keydown", active, { passive: true });
}
export function useAuth(): AuthState {
  if (!started) start();
  return useSyncExternalStore((f) => { listeners.add(f); return () => { listeners.delete(f); }; }, () => state);
}
export const getAuth = () => state;
/** Called by the data client on every answer, so page activity keeps the idle clock honest. */
export const noteContact = () => { lastContact = Date.now(); };
