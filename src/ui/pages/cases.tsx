import { useMemo, useState } from "react";
import { useApp, useRoute, navigate } from "../ctx";
import { PageHeader, Card, Table, Btn, Select, Badge, Stat, Callout, Mono, KV, Field, Drawer, Tabs, Empty, download, cx, Icon } from "../components";
import { OutcomeBadge, LoanLink, Emp, ClassBadge, SevBadge, StatusBadge, ProvBadge } from "../domain";
import { STAGES, FINDING_CLASSES, FINDING_LABEL } from "../../data/store";
import { EMPLOYEES, empName, productLabel, branchName, systemName, mvById, POLICIES } from "../../data/reference";
import { fmtDate, fmtDateTime, DAY, DEMO_NOW, mean } from "../../lib/core";
import { aaAnalysis, AA_LABEL, comparables, loanCoverage } from "../../data/analytics";
import { draftResponse, daysOpen, reconstruct, BASIS_LABEL } from "../../data/reconstruct";
import { evidencePackage } from "../../data/reports";
import { InvestigationModal, IncidentModal, INCIDENT_TYPES } from "./shared";
import { SideBySide } from "./loans";
import type { Complaint, Incident } from "../../data/types";

const nowRef = () => DEMO_NOW; // seeded case aging uses the fixed demo clock
const SIM_SOURCES = ["CFPB", "NCUA", "State regulator", "Attorney letter"];

export function ComplaintsPage() {
  const app = useApp(); const { s } = app; const { query } = useRoute();
  const [status, setStatus] = useState(query.status ?? "open"); const [source, setSource] = useState(""); const [pri, setPri] = useState(""); const [q, setQ] = useState("");
  const [create, setCreate] = useState(false);
  const rows = s.complaints.filter((c) => (!status || c.status === status) && (!source || c.source === source) && (!pri || c.priority === pri) && (!q || (c.id + c.type + c.allegation + (c.loanId ?? "")).toLowerCase().includes(q.toLowerCase())));
  const open = s.complaints.filter((c) => c.status === "open"); const closed = s.complaints.filter((c) => c.closedAt);
  const exec = !app.can("view_borrower_detail");
  return (
    <div className="page">
      <PageHeader title="Complaints & Investigation Center" sub="Investigate complaints against the preserved decision record: AI outputs, model and policy versions, human actions, notices, comparable applications, integrity and missing evidence." actions={app.can("manage_complaints") ? <Btn kind="primary" icon="plus" onClick={() => setCreate(true)}>New complaint</Btn> : undefined} />
      <div className="kpis kpis-5">
        <Stat label="Open investigations" value={open.length} onClick={() => setStatus("open")} />
        <Stat label="Past response deadline" value={open.filter((c) => c.dueAt < nowRef()).length} tone="danger" sub="configurable deadlines" />
        <Stat label="Due in 7 days" value={open.filter((c) => c.dueAt >= nowRef() && c.dueAt < nowRef() + 7 * DAY).length} tone="warn" />
        <Stat label="Avg. days to close" value={closed.length ? mean(closed.map((c) => (c.closedAt! - c.receivedAt) / DAY)).toFixed(1) : "—"} onClick={() => setStatus("closed")} />
        <Stat label="With substantiated findings" value={s.complaints.filter((c) => c.findings.some((f) => f.classification === "substantiated")).length} />
      </div>
      <Card title="Pipeline" sub="Open complaints by lifecycle stage"><div className="pipeline">{STAGES.map((st, i) => { const n = open.filter((c) => c.stage === i + 1).length; return <div key={st} className={cx("pipe", n && "has")}><b>{n}</b><span>{i + 1}. {st}</span></div>; })}</div></Card>
      <div className="filters">
        <input className="inp grow" placeholder="Search complaints" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search complaints" />
        <Select ariaLabel="Status" value={status} onChange={setStatus} options={[{ value: "", label: "All statuses" }, { value: "open", label: "Open" }, { value: "closed", label: "Closed" }]} />
        <Select ariaLabel="Source" value={source} onChange={setSource} options={[{ value: "", label: "All sources" }, ...["CFPB", "NCUA", "State regulator", "Internal member complaint", "Internal audit", "Attorney letter"].map((x) => ({ value: x, label: x }))]} />
        <Select ariaLabel="Priority" value={pri} onChange={setPri} options={[{ value: "", label: "All priorities" }, ...["urgent", "high", "medium", "low"].map((x) => ({ value: x, label: x }))]} />
      </div>
      <Card pad={false}>
        <Table rows={rows} rowKey={(c) => c.id} onRow={(c) => navigate(`/app/complaints/${c.id}`)} initialSort={{ key: "rec", dir: -1 }}
          cols={[{ key: "id", label: "Complaint", render: (c) => <Mono>{c.id}</Mono>, sort: (c) => c.id }, { key: "src", label: "Source", render: (c) => <span className="row gap-xs">{c.source}{SIM_SOURCES.includes(c.source) && <Badge tone="violet" title="Simulated source">sim</Badge>}</span> }, { key: "type", label: "Type", render: (c) => c.type, width: "22%" }, { key: "loan", label: "Application", render: (c) => (c.loanId ? (exec ? "•••" : <Mono>{c.loanId}</Mono>) : "—") },
            { key: "rec", label: "Received", sort: (c) => c.receivedAt, render: (c) => fmtDate(c.receivedAt) }, { key: "due", label: "Deadline", sort: (c) => c.dueAt, render: (c) => <span className={c.status === "open" && c.dueAt < nowRef() ? "txt-red strong" : ""}>{fmtDate(c.dueAt)}</span> }, { key: "pri", label: "Priority", render: (c) => <SevBadge v={c.priority} />, sort: (c) => ["urgent", "high", "medium", "low"].indexOf(c.priority) },
            { key: "st", label: "Stage", sort: (c) => c.stage, render: (c) => <span className="sm">{c.stage}/9 · {STAGES[c.stage - 1]}</span> }, { key: "inv", label: "Investigator", render: (c) => <Emp id={c.investigator} /> }, { key: "f", label: "Findings", render: (c) => <span className="row gap-xs">{c.findings.slice(-1).map((f) => <ClassBadge key={f.id} v={f.classification} />)}</span> }]} />
      </Card>
      {create && <InvestigationModal onClose={() => setCreate(false)} />}
    </div>
  );
}

export function ComplaintDetail({ id }: { id: string }) {
  const app = useApp(); const { s } = app; const { query } = useRoute();
  const c = s.complaints.find((x) => x.id === id);
  const tab = query.tab ?? "evidence";
  const setTab = (t: string) => navigate(`/app/complaints/${id}`, { ...query, tab: t === "evidence" ? undefined : t });
  const [busy, setBusy] = useState(false);
  if (!c) return <div className="page"><Empty title={`Complaint ${id} not found`}><a href="#/app/complaints">Back</a></Empty></div>;
  const l = c.loanId ? s.loanById.get(c.loanId) : undefined;
  const canManage = app.can("manage_complaints");
  const borrower = app.can("view_borrower_detail");
  const overdue = c.status === "open" && c.dueAt < nowRef();
  const pkg = async () => { setBusy(true); try { const r = await evidencePackage(app.store, c, app.user, app.role); download(`LendTrace_Evidence_Package_${c.id}.pdf`, r.bytes as BlobPart, "application/pdf"); if (app.can("export_reports")) app.act("report.generated", { report: "evidence_package", title: `Investigation evidence package ${c.id} (content hash ${r.contentHash.slice(0, 12)})`, format: "pdf" }); app.toast("Evidence package downloaded"); } finally { setBusy(false); } };
  return (
    <div className="page">
      <PageHeader crumbs={[{ label: "Complaints & Investigations", href: "#/app/complaints" }, { label: c.id }]} eyebrow={`${c.source}${SIM_SOURCES.includes(c.source) ? " (simulated source)" : ""} • received ${fmtDate(c.receivedAt)}`}
        title={<span className="row gap-s wrap">{c.id}<SevBadge v={c.priority} />{c.status === "closed" ? <Badge tone="slate">Closed</Badge> : <Badge tone="amber">Open</Badge>}{c.legalHold && <Badge tone="violet" title="Linked records exempt from deletion">Legal hold</Badge>}{overdue && <Badge tone="red">Past deadline</Badge>}</span>}
        sub={c.type}
        actions={<><Btn kind="primary" icon="download" onClick={pkg} disabled={busy}>{busy ? "Generating…" : "Evidence package (PDF)"}</Btn></>} />
      <Lifecycle c={c} />
      <div className="case-grid">
        <div className="stack">
          <Card title="Allegation"><p>{c.allegation}</p><KV cols={3} rows={[["Investigator", <Emp id={c.investigator} />], ["Response deadline", <span className={overdue ? "txt-red strong" : ""}>{fmtDate(c.dueAt)}</span>], ["Days open", daysOpen(c)]]} /><p className="xs muted">Deadlines are configurable illustrative rules (15 days for CFPB-sourced complaints, 30 otherwise) and require institutional validation.</p></Card>
          <Tabs value={tab} onChange={setTab} tabs={[{ id: "evidence", label: "Decision evidence" }, { id: "compare", label: "Comparable applications" }, { id: "findings", label: "Findings", count: c.findings.length }, { id: "actions", label: "Corrective actions", count: c.actions.length }, { id: "response", label: "Draft response" }, { id: "history", label: "History & notes" }]} />
          {tab === "evidence" && (l ? (borrower ? <EvidenceTab c={c} /> : <Callout tone="info">Borrower-level evidence is not available to your role.</Callout>) : <Empty title="No application linked">Link an application when creating the complaint to investigate the decision record.</Empty>)}
          {tab === "compare" && l && borrower && <CompareTab c={c} />}
          {tab === "findings" && <FindingsTab c={c} canManage={canManage} />}
          {tab === "actions" && <ActionsTab c={c} canManage={canManage} />}
          {tab === "response" && <ResponseTab c={c} canManage={canManage} />}
          {tab === "history" && <HistoryTab c={c} canManage={canManage} />}
        </div>
        <aside className="stack">
          {l && borrower && <Card title="Application"><KV rows={[["Application", <LoanLink id={l.id} />], ["Product", productLabel(l.product)], ["Received", fmtDate(l.appAt)], ["Amount", "$" + l.amount.toLocaleString()], ["AI recommendation", <OutcomeBadge v={l.aiRec} />], ["Human", l.reviewStatus.replace(/_/g, " ")], ["Final", <OutcomeBadge v={l.final} />], ["Policy", <Mono>{l.policyVersionId}</Mono>]]} /></Card>}
          <Card title="Relevant fairness & risk alerts">{(() => { const al = s.alerts.filter((a) => (l && a.loanIds.includes(l.id)) || (l && a.category === "fair_lending" && a.route?.includes(l.product))); return al.length ? al.slice(0, 6).map((a) => <a key={a.id} className="list-i" href={a.route ? "#" + a.route : "#/app"}><ClassBadge v={a.classification} /><span className="sm">{a.title}</span></a>) : <p className="muted sm">None linked.</p>; })()}</Card>
          <Card title="Workflow guidance"><ol className="steps sm"><li>Preserve evidence (legal hold) and review the decision record.</li><li>Compare similarly situated applications.</li><li>Document findings with the evidence basis.</li><li>Initiate corrective action where appropriate.</li><li>Independent review by someone other than the investigator.</li><li>Export the evidence package for the file.</li></ol></Card>
        </aside>
      </div>
    </div>
  );
}

function Lifecycle({ c }: { c: Complaint }) {
  const app = useApp(); const [inv, setInv] = useState(c.investigator ?? "EMP-302"); const [note, setNote] = useState(""); const [outcome, setOutcome] = useState("");
  const next = c.stage + 1;
  const req = next === 2 ? "Assign an investigator." : next === 3 ? "Applies a legal hold to linked records." : next === 6 ? "Requires at least one documented finding." : next === 8 ? "Must be completed by someone other than the investigator." : next === 9 ? "Requires a closing outcome summary." : "";
  return <Card className="lifecycle-card">
    <ol className="lifecycle">{STAGES.map((st, i) => { const done = c.stage > i + 1 || c.status === "closed"; const cur = c.stage === i + 1 && c.status === "open"; const entry = c.stages.find((x) => x.stage === i + 1); return <li key={st} className={cx(done && "done", cur && "cur")}><span className="lc-n">{done ? <Icon name="check" size={13} /> : i + 1}</span><span className="lc-t">{st}</span>{entry && <span className="lc-d">{fmtDate(entry.at)}</span>}</li>; })}</ol>
    {c.status === "open" && app.can("manage_complaints") && <div className="advance">
      <div className="grow"><strong>Next: {STAGES[next - 1]}</strong>{req && <span className="xs muted"> — {req}</span>}</div>
      {next === 2 && <Select ariaLabel="Investigator" value={inv} onChange={setInv} options={EMPLOYEES.filter((e) => e.role === "compliance_officer").map((e) => ({ value: e.id, label: e.name }))} />}
      {next === 9 ? <input className="inp" placeholder="Closing outcome summary" value={outcome} onChange={(e) => setOutcome(e.target.value)} /> : <input className="inp" placeholder="Stage note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />}
      <Btn kind="primary" onClick={() => { if (app.act("complaint.advance", { id: c.id, investigator: inv, note, outcome }, `Advanced to: ${STAGES[next - 1]}`)) { setNote(""); setOutcome(""); } }}>Advance</Btn>
    </div>}
    {c.status === "closed" && <p className="sm"><strong>Outcome:</strong> {c.outcome}</p>}
  </Card>;
}

function EvidenceTab({ c }: { c: Complaint }) {
  const app = useApp(); const { s } = app; const l = s.loanById.get(c.loanId!)!;
  const rec = useMemo(() => reconstruct(s, l, (e) => app.store.verifyOne(e)), [s, l]);
  const evs = (s.eventsByLoan.get(l.id) || []).slice().sort((a, b) => a.at - b.at);
  const ov = l.overrideId ? s.overrides.find((o) => o.id === l.overrideId) : undefined;
  const aa = aaAnalysis(s, l, s.thresholds);
  const cov = loanCoverage(l, evs, app.s.thresholds.aaNoticeDays);
  return <div className="stack">
    <Callout tone={rec.missing.length || rec.integrity.failed.length ? "warn" : "info"} title="Reconstruction summary">{rec.summary}</Callout>
    <div className="grid-2">
      <Card title="Historical AI output"><KV rows={[["System", systemName(l.aiSystemId)], ["Model version", `v${mvById(l.modelVersionId)?.version} (${mvById(l.modelVersionId)?.validation.replace(/_/g, " ")})`], ["Recommendation", cov.find((x) => x.type === "ai_model_execution")?.status === "missing" ? <Badge tone="red">Execution record missing</Badge> : <OutcomeBadge v={l.aiRec} />], ["Reason codes", l.aiReasonCodes.map((x) => x.code + " " + x.text).join("; ")], ["Score", l.aiScoreDefined ? `${l.aiScore} (vendor risk score; not a probability)` : "Not provided"]]} /></Card>
      <Card title="Policy & human decision"><KV rows={[["Policy version", `${l.policyVersionId} — ${s.policyVersions.find((p) => p.id === l.policyVersionId)?.status}`], ["Checks failed", l.checks.filter((x) => !x.pass).map((x) => x.label).join("; ") || "None"], ["Human action", ov ? `Override ${ov.from} → ${ov.to} by ${empName(ov.by)}` : l.reviewStatus === "upheld" ? `Upheld by ${empName(l.reviewer)}` : "Not reviewed"], ["Override documentation", ov ? <span>“{ov.justification}” <Badge tone={ov.documentation === "sufficient" ? "slate" : "amber"}>{ov.documentation}</Badge></span> : "—"], ["Final reasons", l.finalReasons.map((r) => r.text).join("; ") || "—"]]} /></Card>
    </div>
    {aa && <Card title="Adverse action notice">{aa.notice ? <KV rows={[["Notice", `${aa.notice.id} — ${fmtDateTime(aa.notice.issuedAt)} via ${aa.notice.method}`], ["Reasons cited", aa.notice.reasons.join("; ")], ["Delivery", aa.notice.delivered ? aa.notice.deliveryEvidence : "No delivery evidence"]]} /> : <p className="muted">No notice recorded.</p>}{aa.issues.filter((i) => i.issue !== "pending_notice").map((i) => <div key={i.issue} className="sm"><Badge tone={i.issue === "ai_final_differ" ? "slate" : "amber"}>{AA_LABEL[i.issue]}</Badge> {i.detail}</div>)}</Card>}
    <Card title="Chronological decision history" sub={`${evs.length} ledger records • ${rec.integrity.failed.length} failed integrity • missing: ${rec.missing.join(", ") || "none"}`}>
      <table className="tbl tbl-dense"><thead><tr><th>Time</th><th>Event</th><th>Detail</th><th>Provenance</th><th>Integrity</th></tr></thead><tbody>{evs.map((e) => { const ok = app.store.verifyOne(e); return <tr key={e.id} className={ok ? "" : "row-flag"}><td className="nowrap">{fmtDateTime(e.at)}</td><td>{e.type.replace(/_/g, " ")}</td><td className="sm">{e.summary}</td><td><ProvBadge v={e.provenance} /></td><td>{ok ? <Badge tone="indigo">Verified</Badge> : <Badge tone="red">Failed</Badge>}</td></tr>; })}{cov.filter((x) => x.status === "missing").map((m) => <tr key={m.type} className="row-missing"><td>—</td><td colSpan={2}><strong>Missing:</strong> {m.label}</td><td colSpan={2}><Badge tone="red">Not captured</Badge></td></tr>)}</tbody></table>
    </Card>
    <Card title="Evidence basis">{rec.sections.slice(1, 4).map((sec) => <div key={sec.title} className="mb"><h4>{sec.title}</h4><ul className="recon">{sec.items.map((it, i) => <li key={i} className={"basis-row b-" + it.basis}><span className={"basis b-" + it.basis}>{BASIS_LABEL[it.basis]}</span><span>{it.text}</span></li>)}</ul></div>)}</Card>
  </div>;
}

function CompareTab({ c }: { c: Complaint }) {
  const app = useApp(); const { s } = app; const l = s.loanById.get(c.loanId!)!;
  const comp = useMemo(() => comparables(s, l, { limit: 20 }), [s, l]);
  const [sel, setSel] = useState<string | null>(comp.matches.find((m) => !m.sameOutcome)?.loan.id ?? null);
  const prot = app.can("view_protected");
  const other = sel ? s.loanById.get(sel) : undefined;
  return <div className="stack">
    <Card title="Similarly situated applications" sub={`${comp.matches.length} found • ${comp.approved} approved • ${comp.declined} declined • ${comp.differentOutcome} different outcome`}>
      <table className="tbl tbl-dense"><thead><tr><th>Application</th><th>Date</th><th>Score</th><th>DTI</th><th>AI</th><th>Human</th><th>Final</th><th>Policy</th>{prot && <th>Cohort (restricted)</th>}</tr></thead><tbody>{comp.matches.map((m) => <tr key={m.loan.id} className={cx("clickable", m.loan.id === sel && "row-sel", !m.sameOutcome && "row-diff")} onClick={() => setSel(m.loan.id)}><td><Mono>{m.loan.id}</Mono></td><td>{fmtDate(m.loan.appAt)}</td><td>{m.loan.score}</td><td>{m.loan.dti}%</td><td><OutcomeBadge v={m.loan.aiRec} /></td><td className="xs">{m.loan.reviewStatus}</td><td><OutcomeBadge v={m.loan.final} /></td><td><Mono>{m.loan.policyVersionId}</Mono></td>{prot && <td>{m.loan.mon?.cohort ?? "…"}</td>}</tr>)}</tbody></table>
      <p className="muted xs">Descriptive comparison of legitimate credit characteristics. Differences in outcomes are a reason to inspect evidence, not a finding.</p>
    </Card>
    {other && <Card title="Side by side"><SideBySide a={l} b={other} prot={prot} /></Card>}
  </div>;
}

function FindingsTab({ c, canManage }: { c: Complaint; canManage: boolean }) {
  const app = useApp(); const [cls, setCls] = useState("requires_investigation"); const [sum, setSum] = useState(""); const [ev, setEv] = useState("");
  return <div className="stack">
    {c.findings.length ? c.findings.map((f) => <Card key={f.id}><div className="row gap-s wrap"><ClassBadge v={f.classification} /><Mono>{f.id}</Mono><span className="xs muted">{fmtDateTime(f.at)} • <Emp id={f.by} /></span></div><p>{f.summary}</p>{f.evidence.length > 0 && <p className="xs muted">Evidence: {f.evidence.join("; ")}</p>}</Card>) : <Empty title="No findings documented" icon="flag" />}
    {canManage && c.status === "open" && <Card title="Document a finding">
      <Callout tone="info">Use precise classifications. Never declare unlawful discrimination solely because a statistical threshold was exceeded; “Substantiated finding following human review” requires completed preliminary review and a documented evidence basis.</Callout>
      <Field label="Classification" req><Select value={cls} onChange={setCls} options={FINDING_CLASSES.map((x) => ({ value: x, label: FINDING_LABEL[x] }))} /></Field>
      <Field label="Finding" req hint="20+ characters; reference specific records"><textarea className="inp" rows={4} value={sum} onChange={(e) => setSum(e.target.value)} /></Field>
      <Field label="Evidence references (one per line)"><textarea className="inp" rows={2} value={ev} onChange={(e) => setEv(e.target.value)} placeholder="EV-0012345; comparable LN-DEMO-1005B" /></Field>
      <Btn kind="primary" onClick={() => { if (app.act("complaint.finding", { id: c.id, classification: cls, summary: sum, evidence: ev.split("\n").filter(Boolean) }, "Finding documented and appended to ledger")) { setSum(""); setEv(""); } }}>Record finding</Btn>
    </Card>}
  </div>;
}

function ActionsTab({ c, canManage }: { c: Complaint; canManage: boolean }) {
  const app = useApp(); const [a, setA] = useState(""); const [owner, setOwner] = useState("EMP-201"); const [due, setDue] = useState(new Date(nowRef() + 30 * DAY).toISOString().slice(0, 10));
  const [inc, setInc] = useState(false);
  return <div className="stack">
    <Card title="Corrective actions" pad={false}>{c.actions.length ? <table className="tbl"><thead><tr><th>Action</th><th>Owner</th><th>Due</th><th>Status</th><th /></tr></thead><tbody>{c.actions.map((x) => <tr key={x.id}><td>{x.action}<div className="xs muted">{x.id} • initiated {fmtDate(x.at)}</div></td><td><Emp id={x.owner} /></td><td>{fmtDate(x.due)}</td><td><StatusBadge v={x.status} /></td><td>{canManage && x.status !== "verified" && <Select ariaLabel="Update status" value={x.status} onChange={(v) => app.act("complaint.actionStatus", { id: c.id, actionId: x.id, status: v }, "Status updated")} options={["planned", "in_progress", "completed", "verified"].map((v) => ({ value: v, label: v.replace(/_/g, " ") }))} />}</td></tr>)}</tbody></table> : <div className="pad"><Empty title="No corrective actions" /></div>}</Card>
    {canManage && <Card title="Initiate corrective action" actions={app.can("manage_incidents") ? <Btn size="sm" onClick={() => setInc(true)}>Escalate as incident</Btn> : undefined}>
      <Field label="Action" req><input className="inp" value={a} onChange={(e) => setA(e.target.value)} placeholder="e.g. Re-underwrite under policy in effect and offer reconsideration" /></Field>
      <div className="grid-2"><Field label="Owner"><Select value={owner} onChange={setOwner} options={EMPLOYEES.filter((e) => e.role !== "external_examiner").map((e) => ({ value: e.id, label: `${e.name} — ${e.title}` }))} /></Field><Field label="Due"><input type="date" className="inp" value={due} onChange={(e) => setDue(e.target.value)} /></Field></div>
      <Btn kind="primary" onClick={() => { if (app.act("complaint.action", { id: c.id, action: a, owner, due }, "Corrective action initiated")) setA(""); }}>Initiate</Btn>
      <p className="xs muted">Verification must be recorded by someone other than the action owner.</p>
    </Card>}
    {inc && <IncidentModal onClose={() => setInc(false)} preset={{ type: "Policy inconsistency", title: `Remediation for ${c.id}: ${c.type}`, related: [{ kind: "complaint", id: c.id }, ...(c.loanId ? [{ kind: "loan", id: c.loanId }] : [])] }} />}
  </div>;
}

function ResponseTab({ c, canManage }: { c: Complaint; canManage: boolean }) {
  const app = useApp();
  return <div className="stack">
    <Callout tone="warn" title="Evidence-grounded draft for human approval">Drafts are assembled only from recorded evidence and documented findings. They never claim the institution acted lawfully, flag missing or failed-integrity records for the reviewer, and are not sent by LendTrace. Approval must come from someone other than the preparer.</Callout>
    {canManage && <Btn kind="primary" onClick={() => app.act("complaint.draftResponse", { id: c.id, text: draftResponse(app.s, c, (e) => app.store.verifyOne(e)) }, "Draft generated")}>{c.responseDraft ? "Regenerate draft from current evidence" : "Generate draft response"}</Btn>}
    {c.responseDraft ? <Card title="Draft" sub={`Prepared by ${empName(c.responseDraft.by)} on ${fmtDateTime(c.responseDraft.at)}${c.responseDraft.approvedBy ? ` • Approved by ${empName(c.responseDraft.approvedBy)} on ${fmtDateTime(c.responseDraft.approvedAt)}` : " • Not approved"}`} actions={canManage && !c.responseDraft.approvedBy ? <Btn onClick={() => app.act("complaint.approveResponse", { id: c.id }, "Draft approved")}>Approve draft</Btn> : <Badge tone={c.responseDraft.approvedBy ? "indigo" : "amber"}>{c.responseDraft.approvedBy ? "Approved" : "Awaiting approval"}</Badge>}>
      <pre className="draft">{c.responseDraft.text}</pre>
      <Btn size="sm" icon="download" onClick={() => download(`${c.id}_draft_response.txt`, c.responseDraft!.text, "text/plain")}>Download text</Btn>
    </Card> : <Empty title="No draft yet" icon="complaints" />}
  </div>;
}

function HistoryTab({ c, canManage }: { c: Complaint; canManage: boolean }) {
  const app = useApp(); const [t, setT] = useState("");
  const evs = app.s.events.filter((e) => e.caseId === c.id).sort((a, b) => b.at - a.at);
  return <div className="grid-2">
    <Card title="Stage history"><ol className="hist">{c.stages.map((x) => <li key={x.stage}><span className="xs muted">{fmtDateTime(x.at)}</span> <strong>{x.stage}. {STAGES[x.stage - 1]}</strong> — <Emp id={x.by} />{x.note && <span className="muted"> • {x.note}</span>}</li>)}</ol>
      <h4>Ledger events for this case</h4><ul className="plain-list">{evs.map((e) => <li key={e.id} className="sm"><a href={`#/app/ledger?event=${e.id}`}><Mono>{e.id}</Mono></a> {e.summary}</li>)}{!evs.length && <li className="muted sm">None yet.</li>}</ul></Card>
    <Card title="Investigator notes">{c.notes.map((n, i) => <div key={i} className="note"><div className="xs muted">{fmtDateTime(n.at)} • <Emp id={n.by} /></div>{n.text}</div>)}{!c.notes.length && <p className="muted sm">No notes.</p>}
      {canManage && <><textarea className="inp" rows={3} value={t} onChange={(e) => setT(e.target.value)} placeholder="Add a note" /><Btn size="sm" onClick={() => { if (app.act("complaint.note", { id: c.id, text: t }, "Note added")) setT(""); }}>Add note</Btn></>}
    </Card>
  </div>;
}

// ---------------- Incidents ----------------
const INC_ORDER: Incident["status"][] = ["detected", "investigating", "remediating", "verification", "closed"];
export function IncidentsPage() {
  const app = useApp(); const { s } = app; const { query } = useRoute();
  const [status, setStatus] = useState(""); const [type, setType] = useState(""); const [create, setCreate] = useState(false);
  const rows = s.incidents.filter((i) => (!status || i.status === status) && (!type || i.type === type));
  const sel = query.id ? s.incidents.find((i) => i.id === query.id) : undefined;
  return (
    <div className="page">
      <PageHeader title="Incidents & Remediation" sub="AI-related operational, privacy, compliance and model risk incidents — from detection through investigation, remediation, independent verification and closure." actions={app.can("manage_incidents") ? <Btn kind="primary" icon="plus" onClick={() => setCreate(true)}>New incident</Btn> : undefined} />
      <div className="kpis kpis-5">{INC_ORDER.map((st) => <Stat key={st} label={st[0].toUpperCase() + st.slice(1)} value={s.incidents.filter((i) => i.status === st).length} onClick={() => setStatus(st)} tone={st === "detected" && s.incidents.some((i) => i.status === st) ? "warn" : undefined} />)}</div>
      <div className="filters">
        <Select ariaLabel="Status" value={status} onChange={setStatus} options={[{ value: "", label: "All statuses" }, ...INC_ORDER.map((x) => ({ value: x, label: x }))]} />
        <Select ariaLabel="Type" value={type} onChange={setType} options={[{ value: "", label: "All types" }, ...INCIDENT_TYPES.map((x) => ({ value: x, label: x }))]} />
      </div>
      <Card pad={false}>
        <Table rows={rows} rowKey={(i) => i.id} onRow={(i) => navigate("/app/incidents", { id: i.id })} initialSort={{ key: "d", dir: -1 }}
          cols={[{ key: "id", label: "Incident", render: (i) => <Mono>{i.id}</Mono> }, { key: "t", label: "Title", render: (i) => <div><strong>{i.title}</strong><div className="xs muted">{i.type}{i.fromAlert ? ` • from ${i.fromAlert}` : ""}</div></div>, width: "36%" }, { key: "sev", label: "Severity", render: (i) => <SevBadge v={i.severity} />, sort: (i) => ["critical", "high", "medium", "low"].indexOf(i.severity) }, { key: "st", label: "Status", render: (i) => <StatusBadge v={i.status} /> }, { key: "o", label: "Owner", render: (i) => <Emp id={i.owner} /> }, { key: "d", label: "Discovered", sort: (i) => i.discoveredAt, render: (i) => fmtDate(i.discoveredAt) }, { key: "due", label: "Due", sort: (i) => i.dueAt, render: (i) => <span className={i.status !== "closed" && i.dueAt < nowRef() ? "txt-red strong" : ""}>{fmtDate(i.dueAt)}</span> }]} />
      </Card>
      <Drawer open={!!sel} onClose={() => navigate("/app/incidents")} title={sel ? `${sel.id} — ${sel.title}` : ""} sub={sel?.type}>{sel && <IncidentDetail i={sel} />}</Drawer>
      {create && <IncidentModal onClose={() => setCreate(false)} />}
    </div>
  );
}
function IncidentDetail({ i }: { i: Incident }) {
  const app = useApp(); const can = app.can("manage_incidents");
  const [note, setNote] = useState(""); const [root, setRoot] = useState(i.rootCause ?? ""); const [rem, setRem] = useState(""); const [t, setT] = useState("");
  const next = INC_ORDER[INC_ORDER.indexOf(i.status) + 1];
  return <div className="stack">
    <ol className="lifecycle small">{INC_ORDER.map((st, k) => <li key={st} className={cx(INC_ORDER.indexOf(i.status) > k && "done", i.status === st && "cur")}><span className="lc-n">{INC_ORDER.indexOf(i.status) > k ? <Icon name="check" size={12} /> : k + 1}</span><span className="lc-t">{st}</span></li>)}</ol>
    <KV cols={2} rows={[["Severity", <SevBadge v={i.severity} />], ["Owner", <Emp id={i.owner} />], ["Discovered", fmtDate(i.discoveredAt)], ["Due", fmtDate(i.dueAt)], ["Root cause", i.rootCause ?? <span className="muted">Not yet documented</span>], ["Verification", i.verification ? `${empName(i.verification.by)} — ${i.verification.result} (${fmtDate(i.verification.at)})` : "—"], ["Related records", i.related.map((r) => <span key={r.kind + r.id} className="mr">{r.kind === "loan" ? <LoanLink id={r.id} /> : r.kind === "system" ? <a href={`#/app/inventory?id=${r.id}`}>{r.id}</a> : r.kind === "complaint" ? <a href={`#/app/complaints/${r.id}`}>{r.id}</a> : r.kind === "vendor" ? <a href={`#/app/vendors?id=${r.id}`}>{r.id}</a> : <Mono>{r.id}</Mono>}</span>)]]} />
    <h4>Remediation plan</h4>
    {i.remediation.length ? <ul className="plain-list">{i.remediation.map((r, k) => <li key={k}><StatusBadge v={r.status === "done" ? "completed" : "planned"} /> {r.action} <span className="xs muted">— {empName(r.by)}, {fmtDate(r.at)}</span></li>)}</ul> : <p className="muted sm">No remediation actions yet.</p>}
    {can && i.status !== "closed" && <div className="row gap-s"><input className="inp grow" value={rem} onChange={(e) => setRem(e.target.value)} placeholder="Add remediation action" /><Btn onClick={() => { if (app.act("incident.remediation", { id: i.id, action: rem }, "Remediation added")) setRem(""); }}>Add</Btn></div>}
    {can && next && <Card title={`Advance to ${next}`}>
      {next === "remediating" && !i.rootCause && <Field label="Root cause" req><textarea className="inp" rows={2} value={root} onChange={(e) => setRoot(e.target.value)} /></Field>}
      <Field label={next === "closed" ? "Verification result" : "Note"} hint={next === "closed" ? "Independent verification: must be someone other than the owner (switch acting user in the profile menu)." : undefined}><input className="inp" value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <div className="row gap-s"><Btn kind="primary" onClick={() => { if (app.act("incident.transition", { id: i.id, to: next, note, rootCause: root || undefined }, `Moved to ${next}`)) setNote(""); }}>Move to {next}</Btn>{i.status === "verification" && <Btn onClick={() => app.act("incident.transition", { id: i.id, to: "remediating", note: note || "Verification failed — returned to remediation" }, "Returned to remediation")}>Verification failed</Btn>}</div>
    </Card>}
    <h4>Status history</h4>
    <ol className="hist">{i.history.map((h, k) => <li key={k}><span className="xs muted">{fmtDateTime(h.at)}</span> <strong>{h.from} → {h.to}</strong> — <Emp id={h.by} />{h.note && <span className="muted"> • {h.note}</span>}</li>)}{!i.history.length && <li className="muted sm">Detected {fmtDate(i.discoveredAt)}.</li>}</ol>
    <h4>Investigation notes</h4>
    {i.notes.map((n, k) => <div key={k} className="note"><div className="xs muted">{fmtDateTime(n.at)} • <Emp id={n.by} /></div>{n.text}</div>)}
    {can && <div className="row gap-s"><input className="inp grow" value={t} onChange={(e) => setT(e.target.value)} placeholder="Add note" /><Btn onClick={() => { if (app.act("incident.note", { id: i.id, text: t }, "Note added")) setT(""); }}>Add</Btn></div>}
  </div>;
}
export { branchName, POLICIES };
