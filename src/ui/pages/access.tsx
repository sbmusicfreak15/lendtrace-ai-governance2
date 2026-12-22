// Sessions and administrator access: who is signed in, ending a session, asking for elevation, and the audit trail.
// Everything here comes from /api/auth, which decides; these components only show it.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { fmtDateTime } from "../../lib/core";
import { roleLabel } from "../../data/reference";
import { ELEVATED_PERMS, PERM_LABELS, type Perm } from "../../data/permissions";
import { authGet, authPost, endElevation, requestElevation } from "../auth";
import { useApp } from "../ctx";
import { Badge, Btn, Callout, Card, Field, Modal, Mono, Table } from "../components";

interface SessionRow { sessionId: string; user: string; userName: string; role: string; isDemo: boolean; client: string | null; createdAt: string; lastSeenAt: string; expiresAt: string; live: boolean; ended: string | null; current: boolean }
const when = (iso: string) => fmtDateTime(Date.parse(iso));
const ENDED: Record<string, string> = { signed_out: "Signed out", rotated: "Replaced by a new sign-in", revoked_by_user: "Ended by this person", revoked_by_admin: "Ended by an administrator", expired: "Expired" };

/** Loads an auth list and reloads it on demand. */
export function useAuthList<T>(op: string, version: unknown = 0) {
  const [data, setData] = useState<T | null>(null); const [error, setError] = useState("");
  const load = useCallback(() => authGet<T>(op).then((d) => { setData(d); setError(""); }, (e) => setError((e as Error).message)), [op]);
  useEffect(() => { void load(); }, [load, version]);
  return { data, error, load };
}

export function SessionsList({ scope }: { scope: "mine" | "institution" }) {
  const app = useApp();
  const { data, error, load } = useAuthList<{ demoScope: boolean; sessions: SessionRow[] }>("sessions&scope=" + scope, app.session.sessionId);
  const [busy, setBusy] = useState(false);
  const end = async (body: unknown, done: string) => {
    setBusy(true);
    try { await authPost("revoke", body); app.toast(done); await load(); } catch (e) { app.toast((e as Error).message, "error"); } finally { setBusy(false); }
  };
  if (error) return <Callout tone="danger" title="Could not load sessions">{error} <Btn size="sm" onClick={() => void load()}>Retry</Btn></Callout>;
  if (!data) return <p className="muted sm">Loading sessions…</p>;
  const others = data.sessions.some((x) => x.live && !x.current && x.user === app.user);
  return <>
    {data.demoScope && <p className="muted sm">You are in the public demo, so this shows only the sessions from your own visit.</p>}
    <Table rows={data.sessions} rowKey={(x) => x.sessionId} dense pageSize={12} cols={[
      { key: "u", label: "Person", render: (x) => <>{x.userName} <span className="muted xs">{roleLabel(x.role)}</span></> },
      { key: "c", label: "Device", render: (x) => x.client ?? "Not recorded" },
      { key: "a", label: "Signed in", render: (x) => when(x.createdAt) },
      { key: "l", label: "Last active", render: (x) => when(x.lastSeenAt) },
      { key: "s", label: "Status", render: (x) => (x.current ? <Badge tone="indigo">This session</Badge> : x.live ? <Badge tone="blue">Active</Badge> : <Badge tone="slate">{ENDED[x.ended ?? ""] ?? "Ended"}</Badge>) },
      { key: "x", label: "", render: (x) => (x.live && !x.current ? <Btn size="sm" disabled={busy} onClick={() => void end({ sessionId: x.sessionId }, "Session ended")}>End session</Btn> : null) },
    ]} />
    {others && <Btn size="sm" disabled={busy} onClick={() => void end({ others: true }, "Your other sessions were ended")}>End all my other sessions</Btn>}
  </>;
}

export function SessionsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const app = useApp();
  return <Modal open={open} onClose={onClose} wide title="Your sessions">
    <p className="muted sm">A session ends after {app.session.idleMinutes} minutes without activity. This one ends at {when(app.session.expiresAt)} at the latest.</p>
    {open && <SessionsList scope="mine" />}
  </Modal>;
}

// ---------------------------------------------------------------- administrator access

const mayElevate = (can: (p: Perm) => boolean) => ELEVATED_PERMS.some((p) => can(p));

/** Request form plus current state. Shown in Administration and from the profile menu. */
export function AdminAccess({ onDone }: { onDone?: () => void }) {
  const app = useApp(); const until = app.session.elevatedUntil;
  const [reason, setReason] = useState(""); const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  const run = async (f: () => Promise<void>, done: string) => { setBusy(true); setErr(""); try { await f(); app.toast(done); setReason(""); onDone?.(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  if (!mayElevate(app.can)) return <p className="muted sm">Your role has no administrative permissions to unlock.</p>;
  if (until) return <div className="row gap-s wrap"><Badge tone="amber">Active until {when(until)}</Badge><Btn size="sm" disabled={busy} onClick={() => void run(endElevation, "Administrator access ended")}>End now</Btn></div>;
  return <>
    <p className="sm">Your role can {ELEVATED_PERMS.filter((p) => app.can(p)).map((p) => PERM_LABELS[p].toLowerCase()).join(", ")}, but only for 60 minutes after you say why.</p>
    <Field label="Reason" req hint={`${reason.trim().length < 20 ? `At least 20 characters (${reason.trim().length} so far). ` : ""}The reason, your name and the time are recorded and cannot be edited.`} error={err}><textarea className="inp" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Ending the sessions of an employee who left today" /></Field>
    <div><Btn kind="primary" disabled={busy || reason.trim().length < 20} onClick={() => void run(() => requestElevation(reason), "Administrator access is on for 60 minutes")}>Request administrator access</Btn></div>
  </>;
}

export function AdminAccessModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return <Modal open={open} onClose={onClose} title="Administrator access">{open && <AdminAccess onDone={onClose} />}</Modal>;
}

/** Shows its children only while administrator access is active; otherwise a button to request it. The server checks again. */
export function ElevationGate({ children }: { children: ReactNode }) {
  const app = useApp(); const [open, setOpen] = useState(false);
  if (app.session.elevatedUntil) return <>{children}</>;
  return <><Btn icon="lock" onClick={() => setOpen(true)}>Request administrator access</Btn><AdminAccessModal open={open} onClose={() => setOpen(false)} /></>;
}

interface AuditRow { id: number; at: string; user: string; userName: string | null; role: string; action: string; target: string | null; outcome: string; reason: string | null; detail: Record<string, unknown> }
const ACTIONS: Record<string, string> = { "admin_access.start": "Administrator access started", "admin_access.end": "Administrator access ended", "session.revoke": "End another person's session", "connector.switch": "Pause or resume the connector", "settings.thresholds": "Change monitoring thresholds",
  "api_key.list": "List API keys", "api_key.create": "Create an API key", "api_key.rotate": "Rotate an API key", "api_key.revoke": "Revoke an API key",
  "signin_alert.review": "Close a sign-in alert", "access_review.start": "Start an access review", "access_review.decide": "Decide in an access review", "access_review.complete": "Complete an access review", "access_review.update": "Update an access review",
  "access.remove": "Remove a person's access", "access.restore": "Restore a person's access", "access.change": "Change a person's access",
  "passkey.invite": "Invite a person", "passkey.confirm": "Confirm an invitation", "passkey.invite_cancel": "Cancel an invitation", "passkey.enrolled": "Create a passkey from an invitation", "passkey.added": "Add a passkey", "passkey.removed": "Remove a passkey", "passkey.sign_in": "Sign in with a passkey" };

export function AccessPanel() {
  const app = useApp();
  const { data, error, load } = useAuthList<{ demoScope: boolean; entries: AuditRow[] }>("audit", app.session.sessionId + app.session.elevatedUntil);
  return <div className="stack">
    <Card title="Administrator access" sub="Being an administrator is not enough on its own: administrative operations need a stated reason and expire after an hour."><AdminAccess /></Card>
    <Card title="Sessions at this institution" sub="Ending someone else's session needs administrator access and takes effect on their next request."><SessionsList scope="institution" /></Card>
    <Card title="Admin audit trail" sub="Append-only: the application's database roles can add entries but not change or delete them. The latest 200 are shown." actions={<Btn size="sm" kind="ghost" onClick={() => void load()}>Refresh</Btn>}>
      {error && <Callout tone="danger">{error}</Callout>}
      {data?.demoScope && <p className="muted sm">You are in the public demo, so this shows only entries from your own visit.</p>}
      {data && <Table rows={data.entries} rowKey={(a) => String(a.id)} dense pageSize={20} empty={<p className="muted sm">Nothing recorded yet.</p>} cols={[
        { key: "at", label: "When", render: (a) => when(a.at) },
        { key: "u", label: "Person", render: (a) => <>{a.userName ?? a.user} <span className="muted xs">{roleLabel(a.role)}</span></> },
        { key: "a", label: "Operation", render: (a) => ACTIONS[a.action] ?? a.action },
        { key: "o", label: "Outcome", render: (a) => <Badge tone={a.outcome === "allowed" ? "indigo" : "red"}>{a.outcome === "allowed" ? "Allowed" : "Refused"}</Badge> },
        { key: "t", label: "Target", render: (a) => (a.target ? <Mono>{a.target.slice(0, 18)}</Mono> : "") },
        { key: "r", label: "Reason", render: (a) => <span className="sm">{a.reason ?? ""}</span> },
      ]} />}
    </Card>
  </div>;
}
