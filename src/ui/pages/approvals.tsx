// Second approvals: the queue, and the panel on an application that is waiting for one.
import { useState } from "react";
import { useView } from "../api";
import { ViewStatus } from "../view";
import { navigate, useApp } from "../ctx";
import { Badge, Btn, Callout, Card, Empty, Field, KV, Modal, Mono, PageHeader, Stat, Table } from "../components";
import { Emp, LoanLink, OutcomeBadge } from "../domain";
import { APPROVAL_HOURS, originText, type ApprovalRow, type DecisionProposal, type ProposalStatus } from "../../data/approvals";
import { empById, empName, productLabel, REASON_CODES } from "../../data/reference";
import { fmtDateTime, fmtMoney } from "../../lib/core";

type Proposal = DecisionProposal & { status: ProposalStatus };
const STATUS: Record<ProposalStatus, [string, string]> = { open: ["amber", "Waiting"], confirmed: ["indigo", "Confirmed"], declined: ["red", "Declined"], withdrawn: ["slate", "Withdrawn"], expired: ["slate", "Expired"] };
export function ProposalBadge({ p }: { p: Proposal }) { return <Badge tone={STATUS[p.status][0] as any}>{STATUS[p.status][1]}</Badge>; }

/** In the demo one visitor plays everyone, so offer the switch where it is needed and say what the record will show. */
function ActAs({ user }: { user: string }) {
  const app = useApp(); const e = empById(user);
  if (!app.session.isDemo || !e || app.user === user) return null;
  return <Btn icon="compass" onClick={() => void app.switchPersona({ role: e.role as any, user }).then((ok) => { if (ok) app.toast(`Now acting as ${e.name} (demo). The record will show that this is the same demo visit.`, "info"); })}>Continue as {e.name} (demo)</Btn>;
}

export function ProposalActions({ p }: { p: Proposal }) {
  const app = useApp(); const [ask, setAsk] = useState<null | "confirm" | "decline" | "withdraw">(null); const [text, setText] = useState(""); const [busy, setBusy] = useState(false);
  if (p.status !== "open") return null;
  const approver = app.user === p.approver; const proposer = app.user === p.by;
  const send = async () => {
    setBusy(true);
    const r = await app.act(`proposal.${ask}`, { id: p.id, [ask === "confirm" ? "note" : "reason"]: text.trim() || undefined }, ask === "confirm" ? "Confirmed. The decision is now final." : ask === "decline" ? "Declined. The application is still pending." : "Withdrawn. The application is still pending.");
    setBusy(false); if (r) { setAsk(null); setText(""); }
  };
  return <>
    {approver && <><Btn kind="primary" onClick={() => setAsk("confirm")}>Confirm decision</Btn><Btn onClick={() => setAsk("decline")}>Decline</Btn></>}
    {proposer && <Btn onClick={() => setAsk("withdraw")}>Withdraw proposal</Btn>}
    {!approver && <ActAs user={p.approver} />}
    {ask && <Modal open onClose={() => setAsk(null)} title={`${ask === "confirm" ? "Confirm" : ask === "decline" ? "Decline" : "Withdraw"} proposed decision — ${p.loanId}`}
      footer={<><Btn onClick={() => setAsk(null)}>Cancel</Btn><Btn kind="primary" disabled={busy || (ask === "decline" && text.trim().length < 20)} onClick={() => void send()}>{ask === "confirm" ? `Confirm: ${p.decision}` : ask === "decline" ? "Decline proposal" : "Withdraw proposal"}</Btn></>}>
      {ask === "confirm" && <Callout tone="info">You are confirming, as {empName(app.user)}, the decision to <strong>{p.decision}</strong> that {empName(p.by)} proposed. It becomes final and both steps stay in the ledger under your two names.{app.session.isDemo && " Demo personas are not verified people. If you also proposed it in this visit, the record will say that both steps came from the same demo visit."}</Callout>}
      <Field label={ask === "confirm" ? "Note (optional)" : ask === "decline" ? "Reason for declining" : "Reason (optional)"} req={ask === "decline"} hint={ask === "decline" ? "20+ characters. The reviewer sees it." : undefined}><textarea className="inp" rows={3} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} /></Field>
    </Modal>}
  </>;
}

/** On the application: what is waiting, for whom, until when, and what happened to earlier proposals. */
export function ProposalPanel({ proposals }: { proposals: Proposal[] }) {
  if (!proposals.length) return null;
  return <>{proposals.slice().reverse().map((p) => p.status === "open"
    ? <Callout key={p.id} tone="warn" title={`Proposed decision to ${p.decision}: waiting for ${empName(p.approver)}`}>
        <p>{empName(p.by)} proposed this on {fmtDateTime(p.at)}. {p.why}. The application stays pending until {empName(p.approver)} confirms, by {fmtDateTime(p.expiresAt)} at the latest.</p>
        {p.justification && <p className="sm">“{p.justification}”</p>}
        {!!p.reasons.length && <p className="sm">Reasons: {p.reasons.map((c) => REASON_CODES[c] ?? c).join("; ")}</p>}
        <div className="row gap-s wrap"><ProposalActions p={p} /><a href="#/app/approvals">All second approvals</a></div>
      </Callout>
    : <Callout key={p.id} tone="info" title={`Second approval ${p.status}`}>{empName(p.by)} proposed to {p.decision} on {fmtDateTime(p.at)}. {p.status === "expired" ? `${empName(p.approver)} did not answer by ${fmtDateTime(p.expiresAt)}.` : <>{empName(p.closedBy)} {p.status === "confirmed" ? "confirmed" : p.status === "declined" ? "declined" : "withdrew"} it on {fmtDateTime(p.closedAt)}{p.note ? `: “${p.note}”` : ""}. {p.status !== "withdrawn" && originText(p.origin)}</>}</Callout>)}</>;
}

export function ApprovalsPage() {
  const app = useApp(); const v = useView<{ open: ApprovalRow[]; closed: ApprovalRow[]; counts: Record<ProposalStatus | "sameVisit", number> }>(app.inst, app.role, "approvals");
  const d = v.data; const head = <PageHeader title="Second approvals" sub={`Decisions that need a second person. Nothing is final until the named lending manager confirms it, within ${APPROVAL_HOURS} hours.`} />;
  if (!d) return <div className="page">{head}<ViewStatus v={v} what="second approvals" /></div>;
  const mine = d.open.filter((p) => p.approver === app.user); const sent = d.open.filter((p) => p.by === app.user); const others = d.open.filter((p) => p.approver !== app.user && p.by !== app.user);
  const list = (rows: ApprovalRow[], empty: string) => rows.length ? <div className="stack">{rows.map((p) => <div key={p.id} className="approval">
    <KV cols={2} rows={[["Application", <LoanLink id={p.loanId} />], ["Proposed decision", <OutcomeBadge v={p.decision} />], ["Product and amount", `${productLabel(p.product as any)}, ${fmtMoney(p.amount)}`], ["AI recommendation", <OutcomeBadge v={p.aiRec as any} />], ["Proposed by", <><Emp id={p.by} /> on {fmtDateTime(p.at)}</>], ["Waiting for", <><Emp id={p.approver} /> until {fmtDateTime(p.expiresAt)}</>], ["Why a second approver", p.why], ["Declined before", p.earlierDeclined ? <Badge tone="amber">{p.earlierDeclined} earlier proposal{p.earlierDeclined > 1 ? "s" : ""} declined</Badge> : "No"]]} />
    {p.justification && <p className="sm">“{p.justification}”</p>}
    <div className="row gap-s wrap"><ProposalActions p={p} /><Btn kind="ghost" onClick={() => navigate(`/app/loans/${p.loanId}`)}>Open application</Btn></div>
  </div>)}</div> : <Empty title={empty} icon="check" />;
  return <div className="page">{head}
    {app.session.isDemo && <Callout tone="info" title="Trying this in the demo">You can play both people: propose a decision as an underwriter, then use “Continue as …” to answer as the lending manager. The record says that both steps came from the same demo visit, because that does not show that two people took part.</Callout>}
    <div className="kpis"><Stat label="Waiting" value={d.counts.open} /><Stat label="Confirmed" value={d.counts.confirmed} sub={d.counts.sameVisit ? `${d.counts.sameVisit} with both steps in one demo visit` : undefined} /><Stat label="Declined" value={d.counts.declined} /><Stat label="Withdrawn or expired" value={d.counts.withdrawn + d.counts.expired} /></div>
    <Card title={`Waiting for you (${mine.length})`}>{list(mine, app.role === "lending_manager" ? "Nothing is waiting for you" : "Only lending managers are named as second approvers")}</Card>
    {!!sent.length && <Card title={`Proposed by you (${sent.length})`}>{list(sent, "")}</Card>}
    <Card title={`Waiting for others (${others.length})`}>{list(others, "Nothing is waiting for anyone else")}</Card>
    <Card title="Answered, withdrawn or expired" pad={false}><Table rows={d.closed} rowKey={(p) => p.id} onRow={(p) => navigate(`/app/loans/${p.loanId}`)} dense empty={<Empty title="None yet" />} cols={[
      { key: "l", label: "Application", render: (p) => <Mono>{p.loanId}</Mono> }, { key: "d", label: "Proposed", render: (p) => p.decision }, { key: "b", label: "By", render: (p) => <Emp id={p.by} /> }, { key: "a", label: "Second approver", render: (p) => <Emp id={p.approver} /> },
      { key: "s", label: "Outcome", render: (p) => <ProposalBadge p={p} /> }, { key: "t", label: "When", render: (p) => fmtDateTime(p.closedAt ?? p.expiresAt) }, { key: "o", label: "Recorded from", render: (p) => <span className="xs">{p.origin === "demo_same_visit" ? "Same demo visit" : p.origin === "demo_separate_visits" ? "Separate demo visits" : p.origin === "signed_in" ? "Own sign-ins" : "—"}</span> }, { key: "n", label: "Note", render: (p) => <span className="ell-2 sm">{p.note ?? ""}</span> }]} /></Card>
  </div>;
}
