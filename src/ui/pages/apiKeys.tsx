// Administration → API keys: create, rotate and revoke the institution's API keys. Everything goes through /api/auth, which
// checks the session, the permission manage_api_keys and active administrator access (server/apiKeysAdmin.js does the rest).
// A new key is held in this component's state until the dialog is closed, and nowhere else in the browser.
import { useCallback, useEffect, useState } from "react";
import { authGet, authPost } from "../auth";
import { useApp } from "../ctx";
import { ElevationGate } from "./access";
import { fmtDateTime } from "../../lib/core";
import { Badge, Btn, Callout, Card, Empty, Field, Modal, Mono, Select, Table } from "../components";

interface ApiKey {
  keyId: string; prefix: string; role: string; label: string; isDemo: boolean; status: "active" | "retiring" | "expired" | "revoked"; rateLimitPerMinute: number | null;
  createdAt: string; createdBy: string | null; lastUsedAt: string | null; expiresAt: string | null; revokedAt: string | null; revokedBy: string | null; rotatedFrom: string | null; rotatedTo: string | null;
}
const ROLE_OPTIONS = [{ value: "integration", label: "Integration: send events only" }, { value: "reader", label: "Reader: read events and evidence" }, { value: "system_admin", label: "System administrator: everything, including keys" }];
const OVERLAPS = [{ value: "86400", label: "24 hours" }, { value: "3600", label: "1 hour" }, { value: "604800", label: "7 days" }, { value: "0", label: "None: stop the old key now" }];
const TONE = { active: "teal", retiring: "amber", expired: "slate", revoked: "red" } as const;
const when = (s: string | null) => (s ? fmtDateTime(Date.parse(s)) : "—");

export function ApiKeysPanel() {
  const app = useApp(); const admin = app.can("manage_api_keys"); const demo = app.session.isDemo; const elevated = !!app.session.elevatedUntil;
  const live = admin && elevated && !demo;
  const [keys, setKeys] = useState<ApiKey[]>([]); const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<{ kind: "create" } | { kind: "rotate" | "revoke"; key: ApiKey } | null>(null);
  const [secret, setSecret] = useState<{ secret: string; label: string; until?: string | null } | null>(null);
  const [form, setForm] = useState({ role: "integration", label: "", limit: "", days: "365" }); const [overlap, setOverlap] = useState("86400");

  const load = useCallback(async () => { try { setKeys((await authGet("api-keys")).keys); setError(""); } catch (e) { setError((e as Error).message); } }, []);
  useEffect(() => { if (live) load(); }, [live, load]);
  const close = () => { setDialog(null); setError(""); };
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(""); try { await fn(); setDialog(null); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  const create = () => run(async () => { const r = await authPost("api-key-create", { role: form.role, label: form.label, ...(form.limit ? { rateLimitPerMinute: Number(form.limit) } : {}), ...(form.days ? { expiresInDays: Number(form.days) } : {}) }); setSecret({ secret: r.secret, label: r.key.label }); setForm({ ...form, label: "" }); });
  const rotate = (k: ApiKey) => run(async () => { const r = await authPost("api-key-rotate", { keyId: k.keyId, overlapSeconds: Number(overlap) }); setSecret({ secret: r.secret, label: r.key.label, until: r.previousKey.expiresAt }); });
  const revoke = (k: ApiKey) => run(async () => { await authPost("api-key-revoke", { keyId: k.keyId }); app.toast(`Key ${k.prefix} revoked`, "info"); });

  return <div className="stack">
    {!admin ? <Callout>Only system administrators can manage API keys.</Callout>
      : demo ? <Callout tone="sim" title="Not available in the demo">A key gives real access to an institution's ledger, and anyone can open the demo as its administrator. A signed-in administrator creates, rotates and revokes keys here. <a href="#/docs/api?s=createKey">The API reference</a> shows the same operations.</Callout>
      : !elevated && <Callout title="Administrator access needed">Listing and changing API keys needs administrator access, which lasts 60 minutes and is recorded. <span className="mt" style={{ display: "block" }}><ElevationGate>{null}</ElevationGate></span></Callout>}
    <Card title="API keys" sub="Each key belongs to this institution and one role. LendTrace stores only a hash, so a key is shown once, when it is made." pad={false} actions={<><Btn size="sm" href="#/docs/api">API reference</Btn><Btn size="sm" kind="primary" icon="plus" disabled={!live} title={live ? undefined : "Needs a signed-in system administrator with administrator access"} onClick={() => setDialog({ kind: "create" })}>Create key</Btn></>}>
      {error && !dialog && <p className="pad txt-red sm" role="alert">{error}</p>}
      <Table rows={keys} rowKey={(k) => k.keyId} dense empty={<Empty title={live ? "No keys yet" : "No keys to show"} icon="lock">{live ? "Create one for each system that connects." : "Keys are listed for a signed-in administrator with administrator access."}</Empty>} cols={[
        { key: "l", label: "Label", render: (k) => k.label, sort: (k) => k.label }, { key: "p", label: "Prefix", render: (k) => <Mono>{`lt_${k.prefix}_…`}</Mono> }, { key: "r", label: "Role", render: (k) => k.role, sort: (k) => k.role },
        { key: "s", label: "Status", render: (k) => <Badge tone={TONE[k.status]}>{k.status}</Badge>, sort: (k) => k.status }, { key: "u", label: "Last used", render: (k) => when(k.lastUsedAt), sort: (k) => k.lastUsedAt ?? "" }, { key: "e", label: "Stops working", render: (k) => when(k.revokedAt ?? k.expiresAt) },
        { key: "c", label: "Created", render: (k) => <span title={k.createdBy ?? "database owner"}>{when(k.createdAt)}</span>, sort: (k) => k.createdAt },
        { key: "a", label: "", align: "right", render: (k) => (k.status === "active" || k.status === "retiring") && <span className="row gap-xs">{k.status === "active" && <Btn size="sm" disabled={!live} onClick={() => setDialog({ kind: "rotate", key: k })}>Rotate</Btn>}<Btn size="sm" kind="danger" disabled={!live} onClick={() => setDialog({ kind: "revoke", key: k })}>Revoke</Btn></span> }]} />
    </Card>

    <Modal open={dialog?.kind === "create"} onClose={close} title="Create API key" footer={<><Btn onClick={close}>Cancel</Btn><Btn kind="primary" disabled={busy || !form.label.trim()} onClick={create}>Create key</Btn></>}>
      <Field label="Used by" req hint="The system or tool that will hold the key"><input className="inp" maxLength={80} value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} /></Field>
      <Field label="Role"><Select value={form.role} onChange={(role) => setForm({ ...form, role })} options={ROLE_OPTIONS} /></Field>
      <Field label="Expires after (days)" hint="1 to 730. Leave empty for no expiry"><input className="inp" inputMode="numeric" value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value.replace(/\D/g, "") })} /></Field>
      <Field label="Requests per minute" hint="1 to 6000. Leave empty for the default of 120"><input className="inp" inputMode="numeric" value={form.limit} onChange={(e) => setForm({ ...form, limit: e.target.value.replace(/\D/g, "") })} /></Field>
      {error && <p className="txt-red sm" role="alert">{error}</p>}
    </Modal>
    <Modal open={dialog?.kind === "rotate"} onClose={close} title="Rotate API key" footer={<><Btn onClick={close}>Cancel</Btn><Btn kind="primary" disabled={busy} onClick={() => dialog?.kind === "rotate" && rotate(dialog.key)}>Rotate key</Btn></>}>
      {dialog?.kind === "rotate" && <p>Issues a new key for <strong>{dialog.key.label}</strong> with the same role and limit. Switch the system to the new key before the old one stops.</p>}
      <Field label="Keep the old key working for"><Select value={overlap} onChange={setOverlap} options={OVERLAPS} /></Field>
      {error && <p className="txt-red sm" role="alert">{error}</p>}
    </Modal>
    <Modal open={dialog?.kind === "revoke"} onClose={close} title="Revoke API key" footer={<><Btn onClick={close}>Cancel</Btn><Btn kind="danger" disabled={busy} onClick={() => dialog?.kind === "revoke" && revoke(dialog.key)}>Revoke key</Btn></>}>
      {dialog?.kind === "revoke" && <p><strong>{dialog.key.label}</strong> (<Mono>{dialog.key.prefix}</Mono>) stops working at once. This cannot be undone. To replace a key without an interruption, rotate it instead.</p>}
      {error && <p className="txt-red sm" role="alert">{error}</p>}
    </Modal>
    <Modal open={!!secret} onClose={() => setSecret(null)} title="Copy your new key" footer={<Btn kind="primary" onClick={() => setSecret(null)}>I have stored it</Btn>}>
      <Callout tone="warn">This is the only time the key for {secret?.label} is shown. Store it in a secrets manager.</Callout>
      <Field label="API key"><textarea className="inp mono-in" readOnly rows={3} value={secret?.secret ?? ""} onFocus={(e) => e.target.select()} /></Field>
      {secret?.until && <p className="sm">The old key stops working {when(secret.until)}.</p>}
    </Modal>
  </div>;
}
