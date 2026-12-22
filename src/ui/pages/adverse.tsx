import { useMemo, useState } from "react";
import { useView } from "../api";
import { ViewStatus } from "../view";
import { useApp, useRoute, navigate, rangeBounds } from "../ctx";
import { PageHeader, Card, Table, Btn, Select, Badge, Stat, Callout, Mono, KV, Field, Drawer } from "../components";
import { OutcomeBadge, LoanLink, Emp } from "../domain";
import { aaAnalysis, AA_LABEL, reasonSupported, type AAIssue } from "../../data/analytics";
import { REASON_CODES, productLabel, systemName, mvById, empName } from "../../data/reference";
import { fmtDate, fmtDateTime } from "../../lib/core";
import { IncidentModal } from "./shared";
import type { Loan } from "../../data/types";

const ISSUE_ORDER: AAIssue[] = ["missing_notice", "inconsistent_reason", "unsupported_reason", "missing_model_codes", "late_notice", "late_from_receipt", "delivery_missing", "ai_final_differ", "pending_notice"];

export function AdversePage() {
  const app = useApp(); const { query } = useRoute();
  const bounds = rangeBounds(app.range);
  const issue = (query.issue as AAIssue) || "";
  const [onlyIssues, setOnlyIssues] = useState(true);
  const fkey = `${issue}|${onlyIssues}|${bounds.from}`;
  const [at, setAt] = useState<{ fkey: string; page: number; dir: 1 | -1 }>({ fkey, page: 0, dir: -1 });
  const v = useView<{ total: number; page: number; pageSize: number; sort: { key: string; dir: 1 | -1 }; counts: Record<string, number>; unreviewed: number; rows: { l: { id: string; demo?: string; finalAt: number; product: string; finalReasons: string[] }; issues: { issue: AAIssue; detail: string }[]; noticeReasons: string[] | null; review: { result: string } | null }[]; timing: { limit: number; decidedLate: number; pendingLate: number }; aaNoticeDays: number; rule: { id: string; changeSummary: string } | null }>(app.inst, app.role, "adverse", { from: bounds.from, issue, all: onlyIssues ? undefined : "1", pg: at.fkey === fkey ? at.page : 0, dir: at.dir });
  const rows = useMemo(() => (v.data?.rows ?? []).map((r) => ({ l: r.l, a: { issues: r.issues, noticeReasons: r.noticeReasons, review: r.review } })), [v.data]);
  const counts = Object.fromEntries(ISSUE_ORDER.map((i) => [i, v.data?.counts[i] ?? 0])) as Record<AAIssue, number>;
  const dv = useView<{ loan: Loan; analysis: ReturnType<typeof aaAnalysis> }>(app.inst, app.role, query.loan ? "adverseDetail" : null, { id: query.loan });
  const sel = query.loan ? dv.data?.loan : undefined;
  const rule = v.data?.rule;
  return (
    <div className="page">
      <PageHeader title="Adverse Action Notice Review" sub="Compare recorded decision factors with adverse action notices. LendTrace flags discrepancies for human review; it never issues notices to borrowers or invents historical reasons." />
      <Callout tone="info" title="Two timing checks">Institution rule: notice within <strong>{v.data?.aaNoticeDays ?? 30} days</strong> of the decision, from {rule?.id} ({rule?.changeSummary}). Regulation B: under <a href="https://www.consumerfinance.gov/rules-policy/regulations/1002/9/" target="_blank" rel="noreferrer">12 CFR 1002.9(a)(1)</a> the general {v.data?.timing.limit ?? 30} days run from <strong>receiving a completed application</strong>, whether the outcome is an approval, a counteroffer or a denial. The records hold the date an application was received but not when it became complete, so “Over 30 days from receipt” means the completion date needs checking, not that a notice was late.{v.data && <> In this period {v.data.timing.decidedLate === 0 ? "no" : v.data.timing.decidedLate.toLocaleString()} decision{v.data.timing.decidedLate === 1 ? "" : "s"} of any kind took longer than {v.data.timing.limit} days from receipt, and {v.data.timing.pendingLate === 0 ? "no" : v.data.timing.pendingLate} pending application{v.data.timing.pendingLate === 1 ? " is" : "s are"} older than that.</>} Not checked, because the records lack the dates: notices of incompleteness (1002.9(c)), whether a counteroffer was accepted within 90 days (1002.9(a)(1)(iv)), and notices of approval. This is a screening aid, not a legal conclusion.</Callout>
      {!v.data && <ViewStatus v={v} what="adverse action analysis" />}
      {v.data && <><div className="kpis">
        {ISSUE_ORDER.filter((i) => i !== "pending_notice").map((i) => <Stat key={i} label={AA_LABEL[i]} value={counts[i]} tone={i === "ai_final_differ" ? undefined : counts[i] ? (i === "missing_notice" || i === "inconsistent_reason" || i === "unsupported_reason" ? "danger" : "warn") : undefined} onClick={() => navigate("/app/adverse-action", { issue: i })} help={i === "ai_final_differ" ? "Not an error by itself: when a human changes the AI outcome, the notice must reflect the reasons for the final decision." : undefined} />)}
        <Stat label="Notices requiring human review" value={v.data.unreviewed} sub="issues without a documented review" />
      </div>
      <div className="filters">
        <Select ariaLabel="Issue" value={issue} onChange={(v) => navigate("/app/adverse-action", { issue: v || undefined })} options={[{ value: "", label: "All issue types" }, ...ISSUE_ORDER.map((i) => ({ value: i, label: `${AA_LABEL[i]} (${counts[i]})` }))]} />
        {!issue && <label className="check"><input type="checkbox" checked={onlyIssues} onChange={(e) => setOnlyIssues(e.target.checked)} />Only applications with discrepancies</label>}
      </div>
      <Card pad={false}>
        <Table rows={rows} rowKey={(r) => r.l.id} onRow={(r) => navigate("/app/adverse-action", { ...query, loan: r.l.id })} server={{ total: v.data.total, page: v.data.page, pageSize: v.data.pageSize, sort: v.data.sort, onChange: (n) => setAt({ fkey, page: n.page, dir: n.sort.dir }) }} dense
          cols={[{ key: "id", label: "Application", render: (r) => <span className="row gap-xs"><Mono>{r.l.id}</Mono>{r.l.demo && <Badge tone="violet">demo</Badge>}</span> }, { key: "d", label: "Decision date", sort: (r) => r.l.finalAt, render: (r) => fmtDate(r.l.finalAt) }, { key: "p", label: "Product", render: (r) => productLabel(r.l.product) },
            { key: "dr", label: "Recorded decision reasons", render: (r) => <span className="xs">{r.l.finalReasons.join(", ") || "—"}</span> }, { key: "nr", label: "Notice reasons", render: (r) => <span className="xs">{r.a.noticeReasons ? r.a.noticeReasons.join(", ") : "—"}</span> },
            { key: "i", label: "Issues", render: (r) => <span className="row gap-xs wrap">{r.a.issues.map((x) => <Badge key={x.issue} tone={x.issue === "ai_final_differ" || x.issue === "pending_notice" ? "slate" : x.issue === "missing_notice" || x.issue === "inconsistent_reason" || x.issue === "unsupported_reason" ? "red" : "amber"}>{AA_LABEL[x.issue]}</Badge>)}</span>, width: "34%" },
            { key: "rv", label: "Review", render: (r) => (r.a.review ? <Badge tone="indigo">{r.a.review.result.replace(/_/g, " ")}</Badge> : <span className="muted xs">—</span>) }]} />
      </Card></>}
      <Drawer open={!!query.loan} onClose={() => navigate("/app/adverse-action", { ...query, loan: undefined })} title={`Notice review — ${query.loan ?? ""}`} sub={sel ? `${productLabel(sel.product)} • decided ${fmtDate(sel.finalAt)}` : ""}>{sel && dv.data ? <Review key={sel.id} l={sel} a={dv.data.analysis} /> : dv.error?.status === 404 ? <p>Application not found.</p> : <ViewStatus v={dv} what="this application" />}</Drawer>
    </div>
  );
}

function Review({ l, a }: { l: Loan; a: ReturnType<typeof aaAnalysis> }) {
  const app = useApp();
  const [result, setResult] = useState("confirmed_mismatch"); const [note, setNote] = useState(""); const [ev, setEv] = useState(""); const [ca, setCa] = useState(""); const [inc, setInc] = useState(false);
  if (!a) return <p>No adverse action applicable.</p>;
  const n = a.notice;
  const failed = l.checks.filter((c) => !c.pass);
  return <div className="stack">
    {a.issues.length > 0 && <div className="stack-s">{a.issues.map((i) => <Callout key={i.issue} tone={i.issue === "ai_final_differ" || i.issue === "pending_notice" ? "info" : "warn"} title={AA_LABEL[i.issue]}>{i.detail}</Callout>)}</div>}
    {l.final === "counteroffer" && <Callout tone="info" title="Counteroffer">If the applicant did not accept a counteroffer, a notice of adverse action is generally due within 90 days of notifying them of it, unless a combined notice was given (12 CFR 1002.9(a)(1)(iv)). The records do not say whether it was accepted, so this is not checked.</Callout>}
    <div className="sbs-2">
      <Card title="Decision evidence"><KV rows={[["AI recommendation", <><OutcomeBadge v={l.aiRec} /> <span className="xs">{systemName(l.aiSystemId)} v{mvById(l.modelVersionId)?.version}</span></>], ["Model reason codes", l.aiReasonCodes.map((c) => `${c.code} ${c.text}`).join("; ") || "None provided"], ["Policy checks failed", failed.length ? failed.map((c) => `${c.label} (${c.value} vs ${c.limit})`).join("; ") : "None"], ["Human action", l.reviewStatus === "overridden" ? `Override by ${empName(l.reviewer)}` : l.reviewStatus], ["Final decision", <OutcomeBadge v={l.final} />], ["Recorded decision reasons", l.finalReasons.map((r) => `${r.code} ${r.text}`).join("; ") || "None recorded"], ["Decided", fmtDateTime(l.finalAt)]]} /></Card>
      <Card title="Adverse action notice">{n ? <KV rows={[["Notice", <Mono>{n.id}</Mono>], ["Issued", fmtDateTime(n.issuedAt)], ["Days after decision", n.issuedAt ? ((n.issuedAt - l.finalAt) / 86400000).toFixed(1) : "—"], ["Days after application received", a.fromReceipt == null ? "—" : a.fromReceipt.toFixed(1)], ["Reasons cited", <ul className="plain">{n.reasons.map((t) => { const code = Object.entries(REASON_CODES).find(([, v]) => v === t)?.[0] ?? t; const inFinal = l.finalReasons.some((r) => r.code === code); const sup = reasonSupported(code, l); return <li key={t}>{t} {inFinal ? <Badge tone="slate">matches decision</Badge> : <Badge tone="red">not a decision reason</Badge>} {!sup && <Badge tone="amber">not supported by data</Badge>}</li>; })}</ul>], ["Method", n.method], ["Delivery evidence", n.delivered ? n.deliveryEvidence : <Badge tone="red">None recorded</Badge>], ["Template", n.template]]} /> : <Callout tone={a.issues.some((i) => i.issue === "pending_notice") ? "info" : "danger"}>{a.issues.some((i) => i.issue === "pending_notice") ? "Notice not yet issued; within the configured window." : "No notice recorded for this decision."}</Callout>}</Card>
    </div>
    {a.review && <Callout tone="info" title={`Reviewed by ${empName(a.review.by)} on ${fmtDate(a.review.at)}`}>{a.review.result.replace(/_/g, " ")} — {a.review.note}{a.review.correctiveAction && <> • Corrective action: {a.review.correctiveAction}</>}</Callout>}
    {app.can("aa_review") ? <Card title="Document review">
      <Field label="Result" req><Select value={result} onChange={setResult} options={[{ value: "confirmed_mismatch", label: "Confirmed discrepancy" }, { value: "needs_correction", label: "Notice requires correction" }, { value: "no_issue", label: "No issue — explained by evidence" }]} /></Field>
      <Field label="Findings" req hint="15+ characters"><textarea className="inp" rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Notice cites R02 but file shows a 20-year history; decision reason was DTI 49% vs 45% policy max." /></Field>
      <Field label="Evidence references (one per line)"><textarea className="inp" rows={2} value={ev} onChange={(e) => setEv(e.target.value)} /></Field>
      <Field label="Corrective action (optional)" hint="Recorded and tracked; any corrected notice is issued by the LOS after human approval, not by LendTrace."><input className="inp" value={ca} onChange={(e) => setCa(e.target.value)} placeholder="Prepare corrected notice for approval; review ReasonCode Mapper template" /></Field>
      <div className="row gap-s"><Btn kind="primary" onClick={async () => { if (await app.act("aa.review", { loanId: l.id, result, note, evidence: ev.split("\n").filter(Boolean), correctiveAction: ca || undefined }, "Review recorded in the ledger")) { setNote(""); setCa(""); } }}>Record review</Btn>{app.can("manage_incidents") && <Btn onClick={() => setInc(true)}>Create incident</Btn>}<Btn kind="ghost" onClick={() => navigate(`/app/loans/${l.id}`)}>Open application</Btn></div>
    </Card> : <Callout tone="info">Your role can view but not record adverse action reviews.</Callout>}
    {inc && <IncidentModal onClose={() => setInc(false)} preset={{ type: "Adverse action mismatch", title: `Adverse action discrepancy — ${l.id}`, related: [{ kind: "loan", id: l.id }] }} />}
  </div>;
}
export { LoanLink, Emp };
