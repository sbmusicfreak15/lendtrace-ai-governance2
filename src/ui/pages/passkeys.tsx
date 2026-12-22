// Passkeys: signing in, accepting an invitation, managing your own, and inviting people. The server decides everything
// (server/passkeys.js); this only shows the browser's passkey prompt and passes the answer on.
import { useCallback, useEffect, useState } from "react";
import { fmtDateTime } from "../../lib/core";
import { STRONG_MFA_ROLES } from "../../data/permissions";
import { ROLES, roleLabel } from "../../data/reference";
import type { RoleId } from "../../data/types";
import { AuthError, authGet, authPost, passkeySignIn, ssoSignIn, useAuth } from "../auth";
import { hrefOf, useApp } from "../ctx";
import { ElevationGate, useAuthList } from "./access";
import { Badge, Btn, Callout, Card, Empty, Field, KV, Logo, Modal, Mono, Select, Table } from "../components";

const when = (iso: string | number) => fmtDateTime(typeof iso === "number" ? iso : Date.parse(iso));

/** The server's text for a refusal; plain words for what the browser reports. */
function explain(e: unknown): string {
  if (e instanceof AuthError) return e.message;
  const name = (e as Error)?.name; const code = (e as { code?: string })?.code;
  if (code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") return "This device or security key already has a passkey for you here. Use another one.";
  if (code === "ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT") return "This device cannot confirm it is you with a PIN, fingerprint or face. Set one up, or use another device.";
  if (code === "ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT") return "This security key cannot store passkeys, or it is full. Use another device or a newer key.";
  if (name === "NotAllowedError" || code === "ERROR_CEREMONY_ABORTED") return "The passkey prompt was closed, timed out or found no passkey for this site. Try again.";
  if (name === "SecurityError" || code === "ERROR_INVALID_DOMAIN" || code === "ERROR_INVALID_RP_ID") return "Your browser refused: passkeys work only at the address they were set up for. Check the address bar.";
  return "Your browser could not complete the passkey step. Try again, or use another browser.";
}
const supported = () => typeof window !== "undefined" && typeof window.PublicKeyCredential === "function";

/** Passkeys belong to one address. On another alias of the site, point to the right one instead of failing. */
function WrongAddress({ origin }: { origin: string | null }) {
  return origin && origin !== location.origin ? <p className="muted sm">Passkeys work only at <a href={origin + "/#/signin"}>{origin}</a>.</p> : null;
}

export function PasskeySignIn({ next }: { next: string }) {
  const auth = useAuth(); const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  const origin = auth.passkeys.origin;
  if (origin && origin !== location.origin) return <section><WrongAddress origin={origin} /></section>;
  const go = async () => {
    setBusy(true); setErr("");
    try { await passkeySignIn(); location.hash = "#" + next; } catch (e) { setErr(explain(e)); } finally { setBusy(false); }
  };
  return <section>
    <Btn kind={auth.sso.configured ? "secondary" : "primary"} disabled={busy || !supported()} onClick={() => void go()}>{busy ? "Waiting for your passkey…" : "Sign in with a passkey"}</Btn>
    <p className="muted xs">{supported() ? "Uses your device's PIN, fingerprint or face, or a security key. You need an invitation from your administrator first." : "This browser does not support passkeys."}</p>
    {err && <Callout tone="danger" title="You are not signed in">{err}</Callout>}
  </section>;
}

/** Shown under a refused sign-in when the reason is missing phishing-resistant MFA. */
export function StrongMfaHelp({ code, next }: { code: string; next: string }) {
  const auth = useAuth();
  if (!code.startsWith("strong_mfa")) return null;
  const admin = "Your administrator can find the exact settings in docs/MFA.md. Give them the reference above.";
  if (code === "strong_mfa_not_configured") return <Callout tone="info" title="What to do">Nothing you can change yourself. {admin}</Callout>;
  return <Callout tone="info" title="What to do">
    <ol className="steps sm">
      <li>Have a passkey or security key registered with your organization's sign-in: Windows Hello, Touch ID or Face ID, your phone, or a key such as a YubiKey. If you have none, ask your IT help desk to register one.</li>
      <li>Try again, and choose the passkey or security key when your organization asks how to verify you. A code by text message, a code from an app or approving a notification is not enough.</li>
      <li>If you did use one and still see this, your organization's sign-in is not passing that on. {admin}</li>
    </ol>
    {auth.sso.configured && <div><Btn kind="primary" onClick={() => ssoSignIn("/#" + next, true)}>Try again with a passkey or security key</Btn></div>}
  </Callout>;
}

// ---------------------------------------------------------------- accepting an invitation

interface Invitation { person: { name: string; role: RoleId; institution: string }; kind: "first" | "recovery"; expiresAt: string }

export function JoinPage() {
  const auth = useAuth();
  // The token is read once and taken out of the address, so it does not stay in the history or a screenshot.
  const [token] = useState(() => new URLSearchParams(location.hash.split("?")[1] ?? "").get("token") ?? "");
  const [inv, setInv] = useState<Invitation | null>(null); const [err, setErr] = useState(""); const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false); const [done, setDone] = useState(false);
  useEffect(() => { if (token) history.replaceState(null, "", "#/join"); void authPost("passkey-invitation", { token }).then(setInv, (e) => setErr(explain(e))); }, [token]);
  const create = async () => {
    setBusy(true); setErr("");
    try {
      const { startRegistration } = await import("@simplewebauthn/browser");
      const { options } = await authPost("passkey-invitation", { token }); // a fresh challenge for every attempt
      await authPost("passkey-enroll", { token, label, response: await startRegistration({ optionsJSON: options }) });
      setDone(true);
    } catch (e) { setErr(explain(e)); } finally { setBusy(false); }
  };
  const elsewhere = auth.passkeys.origin && auth.passkeys.origin !== location.origin;
  return <div className="signin"><main className="signin-card">
    <a className="signin-brand" href="#/"><Logo size={32} /><strong>LendTrace</strong></a>
    <h1>{done ? "Your passkey is ready" : "Create your passkey"}</h1>
    {err && <Callout tone="danger" title={inv ? "The passkey was not created" : "This invitation cannot be used"}>{err}</Callout>}
    {done ? <><p>Use it now to sign in. Add a second passkey on another device afterwards, under My passkeys, so losing one device does not lock you out.</p><div><Btn kind="primary" href="#/signin">Go to sign in</Btn></div></>
      : inv ? <>
        <KV rows={[["Name", inv.person.name], ["Institution", inv.person.institution], ["Role", roleLabel(inv.person.role)], ["Invitation ends", when(inv.expiresAt)]]} />
        <p className="sm">If this is not you, close this page and tell the person who sent you the link.</p>
        {inv.kind === "recovery" && <Callout tone="warn">This replaces every passkey you had here and signs you out everywhere.</Callout>}
        <Field label="Name this device" hint="Optional. For example: work laptop, blue YubiKey."><input className="inp" value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} /></Field>
        {elsewhere ? <WrongAddress origin={auth.passkeys.origin} /> : <div><Btn kind="primary" disabled={busy || !supported()} onClick={() => void create()}>{busy ? "Waiting for your device…" : "Create passkey"}</Btn></div>}
        <p className="muted xs">{supported() ? "Your device asks for its PIN, your fingerprint or your face. LendTrace stores only a public key: no password, and nothing about your fingerprint or face." : "This browser does not support passkeys. Open the link in a current version of Chrome, Edge, Safari or Firefox."}</p>
      </> : !err && <p className="muted sm">Checking your invitation…</p>}
  </main></div>;
}

// ---------------------------------------------------------------- my passkeys

interface Mine { changesUntil: string; max: number; passkeys: { id: string; label: string; synced: boolean; createdAt: string; lastUsedAt: string | null }[] }

export function MyPasskeysModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return <Modal open={open} onClose={onClose} wide title="My passkeys">{open && <MyPasskeys />}</Modal>;
}
function MyPasskeys() {
  const app = useApp(); const [data, setData] = useState<Mine | null>(null); const [err, setErr] = useState(""); const [label, setLabel] = useState(""); const [busy, setBusy] = useState(false); const [confirm, setConfirm] = useState("");
  const load = useCallback(() => authGet<Mine>("passkeys").then(setData, (e) => setErr(explain(e))), []);
  useEffect(() => { void load(); }, [load]);
  const run = async (f: () => Promise<string>) => { setBusy(true); setErr(""); try { app.toast(await f()); setConfirm(""); await load(); } catch (e) { setErr(explain(e)); } finally { setBusy(false); } };
  const add = () => run(async () => {
    const { startRegistration } = await import("@simplewebauthn/browser");
    const { options } = await authPost("passkey-add-options");
    await authPost("passkey-add", { label, response: await startRegistration({ optionsJSON: options }) }); setLabel(""); return "Passkey added";
  });
  const remove = (id: string) => run(async () => { const r = await authPost("passkey-remove", { id }); return r.otherSessionsEnded ? "Passkey removed. Your other sessions were ended." : "Passkey removed"; });
  if (!data) return err ? <Callout tone="danger" title="Could not load your passkeys">{err}</Callout> : <p className="muted sm">Loading your passkeys…</p>;
  const canChange = Date.parse(data.changesUntil) > Date.now();
  return <>
    {err && <Callout tone="danger">{err}</Callout>}
    {data.passkeys.length === 1 && <Callout tone="warn" title="You have one passkey">Add a second one on another device or a security key. If you lose your only passkey, an administrator has to invite you again.</Callout>}
    <Table rows={data.passkeys} rowKey={(p) => p.id} dense cols={[
      { key: "l", label: "Name", render: (p) => p.label }, { key: "k", label: "Kind", render: (p) => (p.synced ? "Synced between your devices" : "Stays on one device") },
      { key: "c", label: "Added", render: (p) => when(p.createdAt) }, { key: "u", label: "Last used", render: (p) => (p.lastUsedAt ? when(p.lastUsedAt) : "Not yet") },
      { key: "x", label: "", render: (p) => (data.passkeys.length < 2 || !canChange ? null : confirm === p.id ? <Btn size="sm" kind="danger" disabled={busy} onClick={() => void remove(p.id)}>Confirm removal</Btn> : <Btn size="sm" disabled={busy} onClick={() => setConfirm(p.id)}>Remove</Btn>) },
    ]} />
    {canChange ? <div className="row gap-s wrap"><input className="inp" aria-label="Name for the new passkey" placeholder="Name, for example: blue YubiKey" value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} /><Btn kind="primary" disabled={busy || data.passkeys.length >= data.max} onClick={() => void add()}>Add a passkey</Btn></div>
      : <Callout tone="info">To add or remove a passkey, sign out and sign in again. Changes are allowed for 10 minutes after you sign in.</Callout>}
    <p className="muted xs">Removing a passkey ends your other sessions. Also delete it from the device or password manager that holds it.</p>
  </>;
}

// ---------------------------------------------------------------- administrators

interface Person { userId: string; name: string; role: RoleId; removed: boolean; passkeys: number; lastUsedAt: string | null; invitation: { id: string; until: string; by: string; waiting: boolean; mine: boolean } | null }
interface Sent { link: string; name: string; role: RoleId; kind: string; expiresAt: string; needsConfirmation: boolean }
const SUB = "For institutions without single sign-on. Each person has one role and signs in with a passkey: no passwords, text messages or email codes.";

/** Administration, Passkey sign-in: who is invited, and the second person's confirmation. */
export function PasskeyPeople() {
  const app = useApp(); const auth = useAuth(); const { session } = app;
  if (session.isDemo || !auth.passkeys.configured) return <Card title="People who sign in with a passkey" sub={SUB}><p className="muted sm">{session.isDemo ? "Not available in the demo: demo people cannot see, invite or manage real people." : "Passkey sign-in is not set up on this site. See docs/MFA.md."}</p></Card>;
  return <People />;
}
function People() {
  const app = useApp(); const { session } = app;
  const { data: list, error, load } = useAuthList<{ allowed: boolean; people: Person[] }>("passkey-people", session.sessionId);
  const [err, setErr] = useState(""); const [name, setName] = useState(""); const [role, setRole] = useState("underwriter"); const [sent, setSent] = useState<Sent | null>(null); const [busy, setBusy] = useState(false);
  const run = async (f: () => Promise<unknown>) => { setBusy(true); setErr(""); try { await f(); await load(); } catch (e) { setErr(explain(e)); } finally { setBusy(false); } };
  const invite = (b: unknown) => run(async () => { setSent((await authPost("passkey-invite", b)).invitation); setName(""); });
  const mayInvite = app.can("manage_passkeys") && !!list?.allowed; const mayConfirm = app.can("review_access") && !!list?.allowed; const on = !!session.elevatedUntil;
  const privileged = !!STRONG_MFA_ROLES[role as RoleId]; const waiting = list?.people.filter((p) => p.invitation?.waiting && !p.invitation.mine && p.userId !== app.user) ?? [];
  return <div className="stack">
    {(err || error) && <Callout tone="danger">{err || error}</Callout>}
    {list && !list.allowed && <Callout tone="info">This institution signs in through its identity provider, so people are managed there.</Callout>}
    {mayConfirm && waiting.length > 0 && <Callout tone="warn" title={`${waiting.length} invitation${waiting.length > 1 ? "s" : ""} waiting for a second person`}>Check with {waiting.map((p) => p.invitation!.by).filter((x, i, a) => a.indexOf(x) === i).join(", ")} and make sure you know who the person is before you confirm. If something is wrong, decline.</Callout>}
    {sent && <Callout tone="info" title={`Invitation for ${sent.name}, ${roleLabel(sent.role).toLowerCase()}`}>
      <div>Give this link to them yourself, in person or on a call where you recognize them. Whoever opens it first gets the account. It is not shown again.</div>
      <div>{sent.needsConfirmation ? `This role is privileged, so the link does nothing until a second person confirms it on this page, by ${when(sent.expiresAt)}. After that it works once, for 60 minutes.` : `It works once, until ${when(sent.expiresAt)}.`}</div>
      <div><Mono>{sent.link}</Mono></div>
      <div className="row gap-s"><Btn size="sm" onClick={() => void navigator.clipboard.writeText(sent.link).then(() => app.toast("Link copied"), () => app.toast("Copy did not work. Select the link instead.", "error"))}>Copy link</Btn><Btn size="sm" kind="ghost" onClick={() => setSent(null)}>Done</Btn></div>
    </Callout>}
    {mayInvite && <Card title="Invite a person" sub="A privileged role also needs a second person: a compliance officer or another system administrator confirms before the link works.">
      <ElevationGate><form className="row gap-s wrap invite-form" onSubmit={(e) => { e.preventDefault(); void invite({ name, role }); }}>
        <Field label="Name"><input className="inp" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label={privileged ? "Role (privileged)" : "Role"}><Select value={role} onChange={setRole} options={ROLES.map((r) => ({ value: r.id, label: r.label }))} /></Field>
        <Btn kind="primary" type="submit" disabled={busy || name.trim().length < 2}>Create invitation</Btn>
      </form></ElevationGate>
    </Card>}
    <Card title="People who sign in with a passkey" sub={SUB} pad={false} actions={!mayInvite && mayConfirm && !on ? <ElevationGate>{null}</ElevationGate> : undefined}>
      {!list ? <p className="muted sm">Loading…</p> : <Table rows={list.people} rowKey={(p) => p.userId} dense empty={<Empty title="Nobody has been invited yet" icon="user" />} cols={[
        { key: "n", label: "Name", render: (p) => p.name }, { key: "r", label: "Role", render: (p) => roleLabel(p.role) },
        { key: "s", label: "Status", render: (p) => <span className="row wrap gap-xs">{p.removed ? <Badge tone="red">Access removed</Badge> : p.passkeys ? <Badge tone="blue">{p.passkeys} passkey{p.passkeys > 1 ? "s" : ""}</Badge> : null}
          {p.invitation ? <Badge tone="amber">{p.invitation.waiting ? "Waiting for a second person" : `Invited until ${when(p.invitation.until)}`}</Badge> : !p.passkeys && !p.removed && <Badge tone="slate">Invitation ended</Badge>}</span> },
        { key: "i", label: "Invited by", render: (p) => p.invitation?.by ?? "" },
        { key: "l", label: "Last signed in", render: (p) => (p.lastUsedAt ? when(p.lastUsedAt) : "Never") },
        { key: "x", label: "", render: (p) => (!on || p.removed || p.userId === app.user || !(mayInvite || mayConfirm) ? null : <span className="row gap-s">
          {p.invitation?.waiting && mayConfirm && !p.invitation.mine && <Btn size="sm" kind="primary" disabled={busy} onClick={() => void run(async () => { await authPost("passkey-confirm", { invitationId: p.invitation!.id }); app.toast(`Confirmed. The link for ${p.name} works for 60 minutes.`); })}>Confirm</Btn>}
          {p.invitation && (mayInvite || p.invitation.waiting) && <Btn size="sm" disabled={busy} onClick={() => void run(() => authPost("passkey-invite-cancel", { invitationId: p.invitation!.id }))}>{p.invitation.mine || !p.invitation.waiting ? "Cancel invitation" : "Decline"}</Btn>}
          {!p.invitation && mayInvite && <Btn size="sm" disabled={busy} title="For someone who lost their passkeys. The new passkey replaces all of them." onClick={() => void invite({ userId: p.userId })}>Invite again</Btn>}
        </span>) },
      ]} />}
    </Card>
    <p className="sm muted">To remove someone, use <a href={hrefOf("/app/admin", { tab: "access-reviews" })}>Access reviews</a>. It ends their sessions, cancels their invitations and stops their passkeys at once.</p>
  </div>;
}
