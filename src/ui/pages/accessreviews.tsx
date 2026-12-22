// Administration → Access reviews, and → Sign-in activity. Data and every decision come from /api/auth, which checks
// the role, administrator access and the institution. The page only draws.
import { useState } from "react";
import { fmtDateTime } from "../../lib/core";
import { INSTITUTIONS, empById, roleLabel } from "../../data/reference";
import { SCOPE_NOTE, accessReviewCsv, accessReviewPdf, changeText, holdsText, waiting, type AccessReview, type Holds } from "../../data/accessReport";
import type { RoleId } from "../../data/types";
import { authGet, authPost, type AuthError } from "../auth";
import { navigate, useApp, useRoute } from "../ctx";
import { AdminAccess, useAuthList } from "./access";
import { Badge, Btn, Callout, Card, Empty, Field, KV, Modal, Mono, Stat, Table, download } from "../components";

const when = (iso?: string | null) => (iso ? fmtDateTime(Date.parse(iso)) : "—");
const role = (r: string) => roleLabel(r as RoleId);
const MIN_NOTE = 5;

/** Reviewing is an administrative permission: it needs a stated reason and lasts an hour. */
function Unlock() {
  const app = useApp();
  if (!app.can("review_access")) return <Callout tone="info">Your role can read this page but not start, decide or close anything here.</Callout>;
  if (app.session.elevatedUntil) return null;
  return <Card title="Administrator access" sub="Changes on this page need a stated reason first."><AdminAccess /></Card>;
}

interface Ask { title: string; body: string; action: string; danger?: boolean; run: (note: string) => Promise<unknown>; done: string }
function NoteDialog({ ask, onClose, onDone }: { ask: Ask; onClose: () => void; onDone: () => void }) {
  const app = useApp(); const [note, setNote] = useState(""); const [err, setErr] = useState(""); const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); setErr(""); try { await ask.run(note); app.toast(ask.done); onDone(); onClose(); } catch (e) { if ((e as AuthError).code === "access_changed") { app.toast((e as Error).message, "error"); onDone(); onClose(); return; } setErr((e as Error).message); setBusy(false); } };
  return <Modal open onClose={onClose} title={ask.title} footer={<><Btn onClick={onClose}>Cancel</Btn><Btn kind={ask.danger ? "danger" : "primary"} disabled={busy || note.trim().length < MIN_NOTE} onClick={() => void go()}>{ask.action}</Btn></>}>
    <p className="sm">{ask.body}</p>
    <Field label="Note" req error={err} hint="Kept with the decision. It cannot be edited later."><textarea className="inp" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
  </Modal>;
}

interface Overview {
  demoScope: boolean; everyDays: number; due: { state: "nobody" | "overdue" | "open" | "scheduled"; dueAt: string | null } | null;
  people: { user: string; name: string; role: string; first: string | null; last: string | null; removed: boolean; passkeys?: Holds }[];
  reviews: { id: string; period: string; startedAt: string; dueAt: string; startedBy: string; completedAt: string | null; completedBy: string | null; people: number; decided: number; removed: number }[];
  changes: { id: number; at: string; user: string; name: string; role: string; action: "removed" | "restored"; note: string; by: string; inReview: boolean }[];
}
const REMOVE_BODY = "Their open sessions end now, and they cannot sign in to LendTrace until someone restores access. Their passkeys stop working and open invitations are cancelled. If they use your organization's account, also take them out of the access group in your identity provider: LendTrace cannot do that, and the provider remains the source of truth.";

export function AccessReviewsPanel() {
  const app = useApp(); const openId = useRoute().query.review; // in the address, so Back and a persona change keep the place
  const setOpenId = (review?: string) => navigate("/app/admin", { tab: "access-reviews", review });
  const { data, error, load } = useAuthList<Overview>("access", app.session.sessionId + app.session.elevatedUntil + (openId ?? ""));
  const [ask, setAsk] = useState<Ask | null>(null); const [busy, setBusy] = useState(false);
  if (openId) return <ReviewDetail id={openId} onBack={() => setOpenId()} />;
  if (error) return <Callout tone="danger" title="Could not load access reviews">{error} <Btn size="sm" onClick={() => void load()}>Retry</Btn></Callout>;
  if (!data) return <Card><p className="muted">Loading access reviews…</p></Card>;
  const may = app.can("review_access") && !!app.session.elevatedUntil; const current = data.reviews.find((r) => !r.completedAt); const last = data.reviews.find((r) => r.completedAt);
  const start = async () => { setBusy(true); try { setOpenId((await authPost<{ id: string }>("access-review-start")).id); } catch (e) { app.toast((e as Error).message, "error"); } finally { setBusy(false); } };
  const change = (p: Overview["people"][number], action: "remove" | "restore") => setAsk({
    title: `${action === "remove" ? "Remove access for" : "Restore access for"} ${p.name}`, action: action === "remove" ? "Remove access" : "Restore access", danger: action === "remove", done: action === "remove" ? "Access removed" : "Access restored",
    body: action === "remove" ? REMOVE_BODY : "They can sign in again: with the passkeys they already have, or if your identity provider still puts them in an access group.", run: (note) => authPost("access-change", { user: p.user, action, note }) });
  return <div className="stack">
    {data.demoScope ? <Callout tone="sim" title="Demo review">This uses the synthetic staff list, and anything you decide applies only to your own visit. To review the person you are signed in as, switch to another reviewer, such as the system administrator.</Callout> : <Callout tone="info" title="What this covers">{SCOPE_NOTE}</Callout>}
    <Unlock />
    <div className="grid-3">
      <Stat label="People with access" value={data.people.filter((p) => !p.removed).length} sub={`${data.people.filter((p) => p.removed).length} removed`} />
      <Stat label="Last completed review" value={last ? last.period : "None yet"} sub={last ? `${when(last.completedAt)} by ${last.completedBy}` : "the first one sets the baseline"} />
      <Stat label="Next review" value={current ? "In progress" : data.due?.state === "overdue" ? "Overdue" : data.due?.dueAt ? "Scheduled" : "Any time"} tone={data.due?.state === "overdue" ? "warn" : undefined} sub={data.due?.dueAt ? `due ${when(data.due.dueAt)}` : `expected every ${data.everyDays} days`} />
    </div>
    <Card title="Reviews" sub="A review lists everyone with access and is compared with the present before it can be completed. Each person is confirmed or removed by someone else." pad={false}
      actions={current ? <Btn kind="primary" onClick={() => setOpenId(current.id)}>Continue the open review</Btn> : <Btn kind="primary" disabled={!may || busy} title={may ? undefined : "Needs administrator access"} onClick={() => void start()}>Start a review</Btn>}>
      <Table rows={data.reviews} rowKey={(r) => r.id} dense onRow={(r) => setOpenId(r.id)} empty={<Empty title="No reviews yet" icon="check">Start one to record who has access and why.</Empty>} cols={[
        { key: "p", label: "Period", render: (r) => <strong>{r.period}</strong> },
        { key: "s", label: "Started", render: (r) => <>{when(r.startedAt)} <span className="muted xs">{r.startedBy}</span></> },
        { key: "d", label: "Decided", render: (r) => `${r.decided} of ${r.people}` },
        { key: "r", label: "Removed", render: (r) => r.removed },
        { key: "st", label: "Status", render: (r) => (r.completedAt ? <Badge tone="indigo">Completed {when(r.completedAt)}</Badge> : <Badge tone="amber">Open, due {when(r.dueAt)}</Badge>) },
      ]} />
    </Card>
    <Card title="People" sub="Removing access works at once and does not have to wait for a review." pad={false}>
      <Table rows={data.people} rowKey={(p) => p.user} dense pageSize={12} empty={<Empty title="Nobody yet" icon="oversight">People appear here after they sign in with your organization's account or are invited to use a passkey.</Empty>} cols={[
        { key: "n", label: "Person", render: (p) => <>{p.name} <Mono>{p.user}</Mono></> }, { key: "r", label: "Role", render: (p) => role(p.role) },
        { key: "l", label: "Last sign-in", render: (p) => (p.last ? when(p.last) : "None recorded") },
        ...(data.people.some((p) => p.passkeys) ? [{ key: "k", label: "Passkeys and invitation", render: (p: Overview["people"][number]) => <span className="sm">{holdsText(p.passkeys)}</span> }] : []),
        { key: "s", label: "Access", render: (p) => (p.removed ? <Badge tone="red">Removed</Badge> : <Badge tone="indigo">Allowed</Badge>) },
        { key: "x", label: "", render: (p) => (p.user === app.user ? <span className="muted xs">You</span> : may ? <Btn size="sm" onClick={() => change(p, p.removed ? "restore" : "remove")}>{p.removed ? "Restore" : "Remove"}</Btn> : null) },
      ]} />
    </Card>
    <Card title="Access changes" sub="Append-only." pad={false}>
      <Table rows={data.changes} rowKey={(x) => String(x.id)} dense pageSize={10} empty={<Empty title="No changes" icon="check" />} cols={[
        { key: "at", label: "When", render: (x) => when(x.at) }, { key: "p", label: "Person", render: (x) => x.name },
        { key: "a", label: "Change", render: (x) => <Badge tone={x.action === "removed" ? "red" : "indigo"}>{x.action === "removed" ? "Removed" : "Restored"}</Badge> },
        { key: "b", label: "By", render: (x) => <>{x.by}{x.inReview && <span className="muted xs"> in a review</span>}</> }, { key: "n", label: "Note", render: (x) => <span className="sm">{x.note}</span> },
      ]} />
    </Card>
    {ask && <NoteDialog ask={ask} onClose={() => setAsk(null)} onDone={() => void load()} />}
  </div>;
}

function ReviewDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const app = useApp();
  const { data, error, load } = useAuthList<{ review: AccessReview }>("access-review&id=" + id, app.session.sessionId + app.session.elevatedUntil);
  const [ask, setAsk] = useState<Ask | null>(null); const [busy, setBusy] = useState(false);
  if (error) return <Callout tone="danger" title="Could not load the review">{error} <Btn size="sm" onClick={onBack}>Back</Btn></Callout>;
  if (!data) return <Card><p className="muted">Loading the review…</p></Card>;
  const r = data.review; const may = !r.completed && app.can("review_access") && !!app.session.elevatedUntil; const now = r.entries.filter((e) => e.current); const replaced = r.entries.filter((e) => !e.current); const pending = r.pending ?? []; const left = now.filter(waiting).length;
  const inst = INSTITUTIONS.find((i) => i.id === r.tenant)?.name ?? r.tenant; const file = `LendTrace_access_review_${r.tenant}_${r.period}`;
  const run = async (f: () => Promise<unknown>) => { setBusy(true); try { await f(); } catch (e) { app.toast((e as Error).message, "error"); await load(); } finally { setBusy(false); } };
  const update = () => run(async () => { const { added } = await authPost<{ added: number }>("access-review-update", { reviewId: id }); app.toast(added === 1 ? "1 change added" : `${added} changes added`); await load(); });
  const fresh = async () => (await authGet<{ review: AccessReview }>("access-review&id=" + id)).review;
  const decide = (e: AccessReview["entries"][number], decision: "confirmed" | "removed") => setAsk({
    title: `${decision === "removed" ? "Remove" : "Confirm"} ${e.name}, ${role(e.role).toLowerCase()}`, action: decision === "removed" ? "Remove access" : "Confirm role", danger: decision === "removed", done: decision === "removed" ? "Access removed" : "Role confirmed",
    body: decision === "removed" ? REMOVE_BODY : "Say briefly why this person still needs this role.", run: (note) => authPost("access-review-decide", { reviewId: id, entryId: e.entryId, decision, note }) });
  return <div className="stack">
    <div><Btn size="sm" kind="ghost" onClick={onBack}>Back to all reviews</Btn></div>
    {!r.completed && <Unlock />}
    {pending.length > 0 && <Callout tone="warn" title="Access has changed since this list was updated">
      <ul className="plain-list sm">{pending.slice(0, 12).map((x) => <li key={x.user}><strong>{x.name}</strong>, {role(x.role).toLowerCase()}: {changeText(x)}.</li>)}{pending.length > 12 && <li>And {pending.length - 12} more.</li>}</ul>
      <p className="sm">The review cannot be completed until these are in the list. Each one gets a new entry with its own decision, and an earlier decision on that person no longer counts. Someone who can no longer get in needs no decision.</p>
      <Btn size="sm" kind="primary" disabled={!may || busy} title={may ? undefined : "Needs administrator access"} onClick={() => void update()}>Update the list</Btn>
    </Callout>}
    <Card title={`Access review ${r.period}`} sub={`Started ${when(r.startedAt)} by ${r.startedBy.name}`} actions={<>
      <Btn icon="download" disabled={busy} onClick={() => void run(async () => download(file + ".csv", accessReviewCsv(await fresh()), "text/csv"))}>CSV</Btn>
      <Btn icon="download" disabled={busy} onClick={() => void run(async () => download(file + ".pdf", (await accessReviewPdf(await fresh(), inst, app.session.userName)) as BlobPart, "application/pdf"))}>PDF</Btn>
      {!r.completed && <Btn kind="primary" disabled={!may || busy || left > 0 || pending.length > 0} title={left ? "Every person needs a decision first" : pending.length ? "Update the list first" : undefined} onClick={() => void run(async () => { await authPost("access-review-complete", { reviewId: id }); app.toast("Review completed"); await load(); })}>Complete review</Btn>}</>}>
      <KV cols={2} rows={[["People", now.length], ["Without a decision", left], ["Due", when(r.dueAt)], ["Completed", r.completed ? `${when(r.completed.at)} by ${r.completed.by.name}` : "Not yet"],
        ...(r.completed ? [["Record", <><Mono title={r.completed.contentSha256}>{r.completed.contentSha256.slice(0, 16)}…</Mono> {r.completed.matches ? "matches what was completed" : <Badge tone="red">does not match what was completed</Badge>}</>] as [string, any], ["Compared with current access", r.completed.compared ? "Yes, at completion" : "No: completed before this check existed"] as [string, any]] : [])]} />
      {r.roleSources.length > 0 && <p className="sm muted">Groups that grant a role here: {r.roleSources.map((g) => `${g.group} (${role(g.role).toLowerCase()})`).join(", ")}.</p>}
    </Card>
    <Card pad={false} title="People" sub={left ? `${left} still to decide. Decisions are final; access removed by mistake can be restored on the previous page.` : "Every person has a decision."}>
      <Table rows={now} rowKey={(e) => String(e.entryId)} dense pageSize={30} cols={[
        { key: "n", label: "Person", render: (e) => <>{e.name} <Mono>{e.user}</Mono>{e.change && <div className="xs muted">Added {when(e.addedAt)}. {changeText(e)}.</div>}</> }, { key: "r", label: "Role", render: (e) => role(e.role) },
        { key: "l", label: "Last sign-in", render: (e) => (e.lastSignInAt ? when(e.lastSignInAt) : "None recorded") },
        ...(now.some((e) => e.passkeys) ? [{ key: "k", label: "Passkeys and invitation when listed", render: (e: AccessReview["entries"][number]) => <span className="sm">{holdsText(e.passkeys)}</span> }] : []),
        { key: "d", label: "Decision", render: (e) => (e.decision ? <div><Badge tone={e.decision.decision === "removed" ? "red" : "indigo"}>{e.decision.decision === "removed" ? "Removed" : "Confirmed"}</Badge> <span className="sm">{e.decision.note}</span><div className="xs muted">{e.decision.by.name}, {when(e.decision.at)}</div></div>
          : e.change === "access_ended" ? <span className="sm muted">No decision needed</span>
          : e.user === app.user ? <span className="sm muted">Another reviewer has to decide on your access.</span>
            : may ? <div className="row gap-s"><Btn size="sm" onClick={() => decide(e, "confirmed")}>Confirm</Btn><Btn size="sm" onClick={() => decide(e, "removed")}>Remove</Btn></div> : <Badge tone="slate">Waiting</Badge>) },
      ]} />
    </Card>
    {replaced.length > 0 && <Card pad={false} title="Replaced entries" sub="Kept on record. A later entry above replaced each of these, so a decision here no longer applies.">
      <Table rows={replaced} rowKey={(e) => String(e.entryId)} dense pageSize={10} cols={[
        { key: "n", label: "Person", render: (e) => <>{e.name} <Mono>{e.user}</Mono></> }, { key: "r", label: "Role then", render: (e) => role(e.role) },
        ...(replaced.some((e) => e.passkeys) ? [{ key: "k", label: "Passkeys and invitation then", render: (e: AccessReview["entries"][number]) => <span className="sm">{holdsText(e.passkeys)}</span> }] : []),
        { key: "d", label: "Decision then", render: (e) => (e.decision ? <div>{e.decision.decision === "removed" ? "Removed" : "Confirmed"}. <span className="sm">{e.decision.note}</span><div className="xs muted">{e.decision.by.name}, {when(e.decision.at)}</div></div> : <span className="muted sm">None</span>) },
      ]} />
    </Card>}
    {ask && <NoteDialog ask={ask} onClose={() => setAsk(null)} onDone={() => void load()} />}
  </div>;
}

// ---------------------------------------------------------------- sign-in activity

interface Activity {
  demoScope: boolean; totals: { success: number; failure: number }; learning: { people: number; hours_ready: number; location_ready: number } | null;
  rules: Record<string, number>;
  alerts: { id: number; title: string; detail: string; openedAt: string; person: string | null; reviewable: boolean }[];
  attempts: { id: number; at: string; outcome: "success" | "failure"; reason: string; method: string; user: string | null; userName: string | null; network: string; country: string | null; region: string | null; signals: string[] }[];
}
const REASONS: Record<string, string> = {
  access_removed: "Access was removed", not_assigned: "Not in an access group", groups_missing: "Groups not sent by the provider", ambiguous_groups: "Groups give different roles", unknown_institution: "Unknown institution",
  sign_in_expired: "Link used twice, too old or from another browser", verification_failed: "Provider's answer could not be verified", provider_denied: "Cancelled", provider_error: "Provider error", provider_unreachable: "Provider unreachable",
  rate_limited: "Too many attempts", cross_site_request: "Request from another site", invalid_role: "Unknown role", invalid_user: "Person and role do not match", unknown_tenant: "Unknown institution",
  strong_mfa_required: "No proof of a passkey or security key", strong_mfa_unmet: "Passkey step not completed at the provider", strong_mfa_stale: "Sign-in at the provider too old", strong_mfa_no_time: "Provider did not say when they signed in", strong_mfa_not_configured: "Strong MFA check not set up",
  unknown_or_removed: "Unknown or removed passkey", wrong_origin: "Passkey used on another site", wrong_rp_id: "Passkey for another site", user_not_verified: "No PIN, fingerprint or face", user_not_present: "Nobody touched the device", bad_signature: "Signature did not match", wrong_person: "Passkey and person do not match",
  counter_went_back: "Passkey may have been copied", institution_uses_sso: "Passkeys not allowed at this institution", passkey_expired: "Attempt reused or older than 5 minutes", invitation_invalid: "Invitation used, cancelled, expired or unknown", passkey_not_created: "New passkey could not be verified", too_many_failures: "Blocked after repeated failures",
};
const SIGNALS: Record<string, string> = { new_location: "New location", unusual_hour: "Unusual hour" };

export function SignInActivityPanel() {
  const app = useApp();
  const { data, error, load } = useAuthList<Activity>("signin-activity", app.session.sessionId + app.session.elevatedUntil);
  const [ask, setAsk] = useState<Ask | null>(null);
  if (error) return <Callout tone="danger" title="Could not load sign-in activity">{error} <Btn size="sm" onClick={() => void load()}>Retry</Btn></Callout>;
  if (!data) return <Card><p className="muted">Loading sign-in activity…</p></Card>;
  const R = data.rules; const may = app.can("review_access") && !!app.session.elevatedUntil;
  return <div className="stack">
    {data.demoScope && <Callout tone="sim" title="Demo sign-ins">This shows only the sign-ins from your own visit. Demo people are shared by many visitors, so location and time-of-day checks do not run for them.</Callout>}
    <div className="grid-3">
      <Stat label="Signed in, 24 hours" value={data.totals.success} /><Stat label="Refused, 24 hours" value={data.totals.failure} />
      {data.learning ? <Stat label="People with enough history" value={`${data.learning.hours_ready} of ${data.learning.people}`} sub={`for the hour check; ${data.learning.location_ready} for location`} /> : <Stat label="Location and hour checks" value="Off" sub="not used for demo people" />}
    </div>
    {data.alerts.some((a) => a.reviewable) && <Unlock />}
    {data.alerts.length > 0 && <Card title="Open sign-in alerts" pad={false}><Table rows={data.alerts} rowKey={(a) => String(a.id)} dense cols={[
      { key: "t", label: "Alert", render: (a) => <div><strong>{a.title}</strong><div className="sm muted">{a.detail}</div></div> }, { key: "p", label: "Person", render: (a) => a.person ?? "Not known" }, { key: "o", label: "Opened", render: (a) => when(a.openedAt) },
      { key: "x", label: "", render: (a) => (!a.reviewable ? <span className="muted xs">Closes when it stops</span> : <Btn size="sm" disabled={!may} title={may ? undefined : "Needs administrator access"} onClick={() => setAsk({ title: a.title, action: "Mark as reviewed", done: "Alert closed", body: "Check with the person, on a number you already have, that the sign-in was theirs. If it was not, remove their access first.", run: (note) => authPost("signin-reviewed", { alertId: a.id, note }) })}>Mark as reviewed</Btn>) },
    ]} /></Card>}
    <Card title="Recent sign-ins" sub="The latest 200. IP addresses are not stored: the same network code means the same address." pad={false} actions={<Btn size="sm" kind="ghost" onClick={() => void load()}>Refresh</Btn>}>
      <Table rows={data.attempts} rowKey={(a) => String(a.id)} dense pageSize={20} empty={<Empty title="No sign-ins recorded" icon="user" />} cols={[
        { key: "at", label: "When", render: (a) => when(a.at) }, { key: "p", label: "Person", render: (a) => a.userName ?? empById(a.user ?? "")?.name ?? (a.user ? <Mono>{a.user}</Mono> : <span className="muted">Not identified</span>) },
        { key: "o", label: "Result", render: (a) => (a.outcome === "success" ? <Badge tone="indigo">Signed in</Badge> : <><Badge tone="red">Refused</Badge> <span className="sm">{REASONS[a.reason] ?? a.reason.replace(/_/g, " ")}</span></>) },
        { key: "m", label: "Method", render: (a) => (({ demo: "Demo", passkey: "Passkey" } as Record<string, string>)[a.method] ?? "Organization account") }, { key: "l", label: "Location", render: (a) => [a.country, a.region].filter(Boolean).join(", ") || "Not known" }, { key: "n", label: "Network", render: (a) => <Mono>{a.network}</Mono> },
        { key: "s", label: "Signals", render: (a) => a.signals.map((x) => <Badge key={x} tone="amber">{SIGNALS[x] ?? x}</Badge>) },
      ]} />
    </Card>
    <Card title="What raises an alert"><KV rows={[
      ["Repeated refusals", `${R.accountFailures} for one account in ${R.accountWindowMinutes} minutes, or ${R.overallFailures} across the service in ${R.overallWindowMinutes} minutes. Demo sign-ins are counted apart, and their alerts are shown only in the demo.`],
      ["New location", `A country or region the person has not used in ${R.historyDays} days. Starts after ${R.locationMinSignIns} earlier sign-ins with a known location; until then nothing is flagged.`],
      ["Unusual hour", `More than ${R.hoursTolerance} hours from any time of day the person has used in ${R.historyDays} days. Starts after ${R.hoursMinSignIns} sign-ins over at least ${R.hoursMinSpanDays} days.`],
      ["Not seen here", "For people who use your organization's account, wrong passwords and failed MFA happen at your identity provider, so its own log is the place to look for them. Sign-ins refused before the institution is known are counted for the whole service only."],
    ]} /></Card>
    {ask && <NoteDialog ask={ask} onClose={() => setAsk(null)} onDone={() => void load()} />}
  </div>;
}
