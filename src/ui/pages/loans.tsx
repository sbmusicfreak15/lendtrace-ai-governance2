import { useEffect, useMemo, useState, type ReactNode } from "react";
import { apiGet, useView } from "../api";
import { ViewStatus } from "../view";
import { useApp, useRoute, navigate, rangeBounds } from "../ctx";
import { PageHeader, Card, Table, Btn, Select, Badge, Tabs, KV, Mono, Callout, Restricted, Modal, Field, download, cx, Icon, Empty } from "../components";
import { OutcomeBadge, LoanLink, ProvBadge, ChainBadge, Emp, SimTag, ClassBadge } from "../domain";
import { BRANCHES, PRODUCTS, MODEL_VERSIONS, productLabel, branchName, mvById, systemName, empName, REASON_CODES, EMPLOYEES, POLICIES, vendorName, AI_SYSTEMS } from "../../data/reference";
import { fmtDate, fmtDateTime, fmtMoney, fmtTime, monthKey, fmtPct } from "../../lib/core";
import { aaAnalysis, AA_LABEL, comparables, loanCoverage, decided, isApproved } from "../../data/analytics";
import { BASIS_LABEL, type Reconstruction } from "../../data/reconstruct";
import { loansCsv } from "../../data/reports";
import { InvestigationModal } from "./shared";
import { ProposalPanel } from "./approvals";
import { APPROVAL_HOURS } from "../../data/approvals";
import { PdfBuilder } from "../../data/pdf";
import type { AANotice, AIEvent, Loan, Override } from "../../data/types";

export function LoansPage() {
  const app = useApp(); const { query } = useRoute();
  const [q, setQ] = useState(query.q ?? "");
  const fv = (k: string) => query[k] ?? "";
  const set = (k: string, v: string) => navigate("/app/loans", { ...query, [k]: v || undefined });
  const bounds = rangeBounds(app.range);
  const [qd, setQd] = useState(q);
  useEffect(() => { const t = setTimeout(() => setQd(q), 250); return () => clearTimeout(t); }, [q]);
  const filters = { ...query, q: qd.trim() || undefined, from: bounds.from };
  const fkey = JSON.stringify(filters);
  const [at, setAt] = useState<{ fkey: string; page: number; sort: { key: string; dir: 1 | -1 } }>({ fkey, page: 0, sort: { key: "date", dir: -1 } });
  const page = at.fkey === fkey ? at.page : 0; // a changed filter starts at the first page
  const v = useView<{ rows: any[]; total: number; page: number; pageSize: number; sort: { key: string; dir: 1 | -1 }; pending: number; firstPending: string | null }>(app.inst, app.role, "loans", { ...filters, pg: page, sort: at.sort.key, dir: at.sort.dir });
  const rows = v.data?.rows ?? [];
  const masked = !app.can("view_borrower_detail");
  const exportCsv = async () => { try { const r = await apiGet<{ csv: string }>({ op: "view", name: "loansCsv", ...filters }); download("lendtrace_applications.csv", r.csv, "text/csv"); } catch (e) { app.toast("Export failed: " + (e as Error).message, "error"); } };
  return (
    <div className="page">
      <PageHeader title="Loan Decision Explorer" sub="Synthetic applications with their AI recommendations, human actions, policy versions, final decisions and notices — kept distinct and linked to ledger evidence."
        actions={app.can("export_reports") && <Btn icon="download" onClick={exportCsv}>Export CSV</Btn>} />
      {(v.data?.pending ?? 0) > 0 && app.can("review_decision") && <Callout tone="info" title={`${v.data!.pending} applications awaiting human review`}>Recorded today on the demo clock. Open one to complete a documented review or override — e.g. <LoanLink id={v.data!.firstPending!} />. <a href="#/app/loans?final=pending">Show all pending</a></Callout>}
      <div className="filters">
        <input className="inp grow" placeholder="Search ID, borrower reference or purpose" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search applications" />
        <Select ariaLabel="Product" value={fv("product")} onChange={(v) => set("product", v)} options={[{ value: "", label: "All products" }, ...PRODUCTS.map((p) => ({ value: p.id, label: p.label }))]} />
        <Select ariaLabel="Branch" value={fv("branch")} onChange={(v) => set("branch", v)} options={[{ value: "", label: "All branches" }, ...BRANCHES.map((b) => ({ value: b.id, label: b.name }))]} />
        <Select ariaLabel="AI recommendation" value={fv("ai")} onChange={(v) => set("ai", v)} options={[{ value: "", label: "Any AI rec." }, { value: "approve", label: "AI: approve" }, { value: "decline", label: "AI: decline" }, { value: "refer", label: "AI: refer" }]} />
        <Select ariaLabel="Final decision" value={fv("final")} onChange={(v) => set("final", v)} options={[{ value: "", label: "Any final" }, { value: "approved", label: "Approved (incl. counteroffer)" }, { value: "declined", label: "Declined" }, { value: "withdrawn", label: "Withdrawn" }, { value: "pending", label: "Pending review" }]} />
        <Select ariaLabel="Human review" value={fv("review")} onChange={(v) => set("review", v)} options={[{ value: "", label: "Any review" }, { value: "upheld", label: "Upheld" }, { value: "overridden", label: "Overridden" }, { value: "not_reviewed", label: "Not reviewed" }]} />
        <Select ariaLabel="Model version" value={fv("model")} onChange={(v) => set("model", v)} options={[{ value: "", label: "Any model" }, ...MODEL_VERSIONS.filter((m) => ["AIS-001", "AIS-002"].includes(m.systemId)).map((m) => ({ value: m.id, label: `${systemName(m.systemId).split(" ")[0]} v${m.version}` }))]} />
        <Select ariaLabel="Evidence" value={fv("missing") ? "missing" : fv("exception") ? "exception" : fv("demo") ? "demo" : ""} onChange={(v) => navigate("/app/loans", { ...query, missing: v === "missing" ? "1" : undefined, exception: v === "exception" ? "1" : undefined, demo: v === "demo" ? "1" : undefined })} options={[{ value: "", label: "Any flags" }, { value: "missing", label: "Missing evidence" }, { value: "exception", label: "Policy exception" }, { value: "demo", label: "Curated demo cases" }]} />
        {Object.keys(query).length > 0 && <Btn kind="ghost" size="sm" onClick={() => { setQ(""); navigate("/app/loans"); }}>Clear</Btn>}
      </div>
      {query.month && <div className="chips"><Badge tone="indigo">Month: {query.month}</Badge></div>}
      {!v.data && <ViewStatus v={v} what="applications" />}
      {v.data && <Card pad={false} sub={v.loading ? "Updating…" : undefined}>
        <Table rows={rows} rowKey={(l) => l.id} onRow={(l) => navigate(`/app/loans/${l.id}`)} server={{ total: v.data.total, page: v.data.page, pageSize: v.data.pageSize, sort: v.data.sort, onChange: (n) => setAt({ fkey, ...n }) }} rowClass={(l) => (l.final === "pending" ? "row-pending" : undefined)}
          cols={[
            { key: "id", label: "Application", render: (l) => <span className="row gap-xs"><Mono>{l.id}</Mono>{l.demo && <Badge tone="violet">demo</Badge>}{l.flags.includes("simulated") && <SimTag />}</span>, sort: (l) => l.id },
            { key: "date", label: "Received", render: (l) => fmtDate(l.appAt), sort: (l) => l.appAt },
            { key: "product", label: "Product", render: (l) => productLabel(l.product), sort: (l) => l.product },
            { key: "branch", label: "Branch", render: (l) => branchName(l.branch), sort: (l) => l.branch },
            { key: "amount", label: "Amount", align: "right", render: (l) => fmtMoney(l.amount), sort: (l) => l.amount },
            { key: "score", label: "Score", align: "right", render: (l) => (masked ? "•••" : l.score), sort: (l) => l.score },
            { key: "dti", label: "DTI", align: "right", render: (l) => (masked ? "•••" : l.dti + "%"), sort: (l) => l.dti },
            { key: "ai", label: "AI recommendation", render: (l) => <span className="row gap-xs"><OutcomeBadge v={l.aiRec} /><span className="muted xs">v{mvById(l.modelVersionId)?.version}</span></span>, sort: (l) => l.aiRec },
            { key: "human", label: "Human", render: (l) => (l.reviewStatus === "overridden" ? <Badge tone="amber">Overridden</Badge> : l.reviewStatus === "upheld" ? <Badge tone="slate">Upheld</Badge> : <span className="muted xs">{l.final === "pending" ? "Awaiting" : "Not required"}</span>), sort: (l) => l.reviewStatus },
            { key: "final", label: "Final", render: (l) => <><OutcomeBadge v={l.final} />{l.awaitingSecond && <> <Badge tone="amber">Second approval</Badge></>}</>, sort: (l) => l.final },
            { key: "policy", label: "Policy", render: (l) => <Mono>{l.policyVersionId}</Mono>, sort: (l) => l.policyVersionId },
            { key: "flags", label: "Flags", render: (l) => <span className="row gap-xs">{l.missing.length > 0 && <Badge tone="red" title={l.missing.join(", ")}>missing evidence</Badge>}{l.exception && <Badge tone="blue">exception</Badge>}{l.flags.some((f) => f.startsWith("override_")) && <Badge tone="amber">override issue</Badge>}</span> },
          ]} />
      </Card>}
    </div>
  );
}

export function LoanDetail({ id }: { id: string }) {
  const app = useApp(); const { query } = useRoute();
  const allowed = app.can("view_borrower_detail");
  const v = useView<any>(app.inst, app.role, allowed ? "loan" : null, { id });
  const d = v.data; const l: Loan | undefined = d?.loan;
  const tab = query.tab ?? "timeline";
  const setTab = (t: string) => navigate(`/app/loans/${id}`, { ...query, tab: t === "timeline" ? undefined : t });
  const [modal, setModal] = useState<null | "review" | "correct" | "investigate">(null);
  if (allowed && !l) return v.error?.status === 404 ? <div className="page"><Empty title={`Application ${id} not found`}><a href="#/app/loans">Back to explorer</a></Empty></div> : <div className="page"><PageHeader crumbs={[{ label: "Loan Decision Explorer", href: "#/app/loans" }, { label: id }]} title={id} /><ViewStatus v={v} what="this application" /></div>;
  if (!allowed || !l) return <div className="page"><PageHeader crumbs={[{ label: "Loan Decision Explorer", href: "#/app/loans" }, { label: id }]} title={id} /><Restricted reason="Borrower-level application detail is not available to the executive role. Aggregate reporting remains available on the Overview and Reports pages." /></div>;
  const evs: (AIEvent & { ok: boolean })[] = d.events;
  const cov: ReturnType<typeof loanCoverage> = d.coverage;
  const aa: ReturnType<typeof aaAnalysis> = d.aa;
  const complaints: { id: string; type: string; status: string }[] = d.complaints;
  const alerts: { id: string; title: string; classification: string }[] = d.alerts;
  const ov = d.override ?? undefined;
  const pv = d.policyVersion ?? undefined;
  const failed = evs.filter((e) => !e.ok);
  const waiting = d.proposals.some((p: any) => p.status === "open"); const reviewable = l.final === "pending" && !waiting;
  return (
    <div className="page">
      <PageHeader crumbs={[{ label: "Loan Decision Explorer", href: "#/app/loans" }, { label: l.id }]} eyebrow={`${productLabel(l.product)} • ${branchName(l.branch)} • ${l.borrowerRef} (synthetic)`}
        title={<span className="row gap-s wrap">{l.id}{l.demo && <Badge tone="violet">Curated demo case</Badge>}{l.flags.includes("simulated") && <SimTag />}</span>}
        sub={l.scenario}
        actions={<>
          {reviewable && app.can("review_decision") && <Btn kind="primary" icon="check" onClick={() => setModal("review")}>Complete human review</Btn>}
          {app.can("record_correction") && <Btn onClick={() => setModal("correct")}>Append correction</Btn>}
          {app.can("manage_complaints") && <Btn onClick={() => setModal("investigate")}>Open investigation</Btn>}
          <Btn icon="download" onClick={() => exportReconstruction(app, l, d.reconstruction, evs)}>Reconstruction PDF</Btn>
        </>} />
      <div className="decision-strip">
        <div><span className="ds-l">AI recommendation</span><OutcomeBadge v={l.aiRec} /><span className="xs muted">{systemName(l.aiSystemId)} v{mvById(l.modelVersionId)?.version}</span></div>
        <Icon name="chevron" />
        <div><span className="ds-l">Policy evaluation</span>{l.policyPass ? <Badge tone="slate">Within policy</Badge> : <Badge tone="amber">Outside policy</Badge>}<span className="xs muted">{l.policyVersionId}</span></div>
        <Icon name="chevron" />
        <div><span className="ds-l">Human action</span>{l.reviewStatus === "overridden" ? <Badge tone="amber">Overridden {ov ? `${ov.from}→${ov.to}` : ""}</Badge> : l.reviewStatus === "upheld" ? <Badge tone="slate">Upheld</Badge> : <Badge tone="neutral">{waiting ? "Awaiting second approval" : l.final === "pending" ? "Awaiting review" : "Not required"}</Badge>}<span className="xs muted">{l.reviewer ? empName(l.reviewer) : ""}</span></div>
        <Icon name="chevron" />
        <div><span className="ds-l">Final decision</span><OutcomeBadge v={l.final} /><span className="xs muted">{l.finalAt ? fmtDate(l.finalAt) : ""}</span></div>
        <Icon name="chevron" />
        <div><span className="ds-l">Notice</span>{aa ? (aa.notice ? <Badge tone={aa.issues.some((i) => i.issue !== "ai_final_differ") ? "amber" : "slate"}>{aa.issues.some((i) => !["ai_final_differ", "pending_notice"].includes(i.issue)) ? "Issues found" : "Issued"}</Badge> : <Badge tone={aa.issues.some((i) => i.issue === "pending_notice") ? "neutral" : "red"}>{aa.issues.some((i) => i.issue === "pending_notice") ? "Pending" : "Missing"}</Badge>) : <Badge tone="neutral">Not required</Badge>}</div>
      </div>
      <ProposalPanel proposals={d.proposals} />
      {(failed.length > 0 || l.missing.length > 0) && <Callout tone={failed.length ? "danger" : "warn"} title={failed.length ? "Integrity verification failed for part of this record" : "Incomplete audit evidence"}>{failed.length > 0 && <>Ledger record{failed.length > 1 ? "s" : ""} {failed.map((e) => <Mono key={e.id}>{e.id}</Mono>)} no longer match{failed.length > 1 ? "" : "es"} the hash computed at ingestion. </>}{cov.filter((c) => c.status === "missing").map((c) => c.label).join(", ")}{cov.some((c) => c.status === "missing") && " expected but not captured."}</Callout>}
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "timeline", label: "Decision timeline", count: evs.length }, { id: "reconstruct", label: "Reconstruction" }, { id: "facts", label: "Application & factors" }, { id: "policy", label: "Policy in effect" }, { id: "compare", label: "Comparable applications" }, { id: "related", label: "Investigations & alerts", count: complaints.length + alerts.length }]} />
      {tab === "timeline" && <Timeline l={l} evs={evs} cov={cov} />}
      {tab === "reconstruct" && <Reconstruct l={l} rec={d.reconstruction} evs={evs} />}
      {tab === "facts" && <Facts l={l} />}
      {tab === "policy" && pv && <Card title={`${POLICIES.find((p) => p.id === pv.policyId)?.name} v${pv.version}`} sub={`Effective ${fmtDate(pv.effectiveFrom)}${pv.effectiveTo ? ` – ${fmtDate(pv.effectiveTo)}` : " – present"} • ${pv.status}`} actions={<Btn size="sm" onClick={() => navigate("/app/policies", { id: pv.policyId, v: pv.id })}>Open policy history</Btn>}>
        {pv.status === "superseded" && <Callout tone="info" title="Historical association preserved">This decision remains linked to {pv.id}, the version in effect on {fmtDate(l.appAt)}. Later versions ({(d.laterVersions as { id: string; changeSummary: string }[]).map((p) => `${p.id}: ${p.changeSummary}`).join(" ")}) do not apply retroactively.</Callout>}
        <table className="tbl"><thead><tr><th>Rule</th><th>Application value</th><th>Limit in {pv.version}</th><th>Result</th></tr></thead><tbody>{l.checks.map((c) => <tr key={c.rule}><td>{c.label}</td><td>{c.value}</td><td>{c.limit}</td><td>{c.pass ? <Badge tone="slate">Pass</Badge> : <Badge tone="amber">Fail</Badge>}</td></tr>)}</tbody></table>
        {l.exception && <Callout tone="warn" title="Approved policy exception">Rule {l.exception.rule} — approved by {empName(l.exception.approvedBy)} on {fmtDateTime(l.exception.at)}. “{l.exception.note}”. Internal exceptions are deviations from institutional policy approved under documented authority; they are distinct from regulatory violations.</Callout>}
        <p className="muted sm">{pv.text}</p>
      </Card>}
      {tab === "compare" && <Compare l={l} />}
      {tab === "related" && <div className="grid-2">
        <Card title="Complaints & investigations">{complaints.length ? complaints.map((c) => <a key={c.id} className="list-i" href={`#/app/complaints/${c.id}`}><Mono>{c.id}</Mono><span>{c.type}</span><Badge tone={c.status === "open" ? "amber" : "slate"}>{c.status}</Badge></a>) : <Empty title="No linked complaints" icon="complaints" />}</Card>
        <Card title="Alerts referencing this application">{alerts.length ? alerts.map((a) => <div key={a.id} className="list-i"><Mono>{a.id}</Mono><span className="sm">{a.title}</span><ClassBadge v={a.classification} /></div>) : <Empty title="No alerts" icon="bell" />}
          {aa && aa.issues.length > 0 && <><h4 className="mt">Adverse action review</h4>{aa.issues.map((i) => <div key={i.issue} className="sm"><Badge tone={i.issue === "ai_final_differ" || i.issue === "pending_notice" ? "slate" : "amber"}>{AA_LABEL[i.issue]}</Badge> {i.detail}</div>)}<Btn size="sm" onClick={() => navigate("/app/adverse-action", { loan: l.id })}>Open in Adverse Action Review</Btn></>}
        </Card></div>}
      {modal === "review" && <ReviewModal l={l} onClose={() => setModal(null)} />}
      {modal === "correct" && <CorrectionModal evs={evs} onClose={() => setModal(null)} />}
      {modal === "investigate" && <InvestigationModal loanId={l.id} onClose={() => setModal(null)} />}
    </div>
  );
}

const APPROVAL_LABEL: Record<string, string> = { awaiting_second_approval: "Decision proposed", second_approval_confirmed: "Second approval confirmed", second_approval_declined: "Second approval declined", second_approval_withdrawn: "Proposal withdrawn" };
const EV_LABEL: Record<string, string> = { application_received: "Application received", document_analysis: "Document analysis (AI)", ai_model_execution: "AI model executed", automated_recommendation: "Pricing recommendation (AI)", policy_evaluation: "Lending policy evaluated", human_review: "Human review completed", human_override: "Human override recorded", exception_approval: "Policy exception approved", final_decision: "Final decision recorded", adverse_action_notice: "Adverse action notice issued", risk_alert: "Risk alert", investigation_finding: "Investigation finding", corrective_action: "Corrective action", record_correction: "Record correction (appended)", user_action: "User action", model_update: "Model update" };

function Timeline({ l, evs, cov }: { l: Loan; evs: AIEvent[]; cov: ReturnType<typeof loanCoverage> }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const missingItems = cov.filter((c) => c.status === "missing" || c.status === "pending");
  return (
    <Card title="Chronological decision history" sub="Every entry is a preserved ledger record. Expand to inspect evidence. Missing expected events are shown explicitly." actions={<Btn size="sm" kind="ghost" onClick={() => setOpen(Object.fromEntries(evs.map((e) => [e.id, true])))}>Expand all</Btn>}>
      <ol className="tl">
        {evs.map((e) => {
          const ok = e.ok === true; const isOpen = open[e.id];
          return <li key={e.id} className={cx("tl-i", "tl-" + e.type, !ok && "tl-bad")}>
            <div className="tl-dot" />
            <button className="tl-h" onClick={() => setOpen({ ...open, [e.id]: !isOpen })} aria-expanded={!!isOpen}>
              <span className="tl-time">{fmtTime(e.at)}<em>{fmtDate(e.at)}</em></span>
              <span className="tl-t"><strong>{APPROVAL_LABEL[e.humanStatus ?? ""] ?? EV_LABEL[e.type] ?? e.type}</strong><span className="sm">{e.summary}</span></span>
              <span className="row gap-xs">{!ok && <Badge tone="red">Integrity failed</Badge>}{e.simulated && <SimTag />}<ChainBadge e={e} /><ProvBadge v={e.provenance} /><Icon name={isOpen ? "down" : "chevron"} size={14} /></span>
            </button>
            {isOpen && <div className="tl-b"><EventDetail e={e} ok={ok} /></div>}
          </li>;
        })}
        {missingItems.map((m) => <li key={m.type} className={cx("tl-i", m.status === "missing" ? "tl-missing" : "tl-pending")}><div className="tl-dot" /><div className="tl-h static"><span className="tl-time">—</span><span className="tl-t"><strong>{m.status === "missing" ? "Expected but missing" : "Pending"}: {m.label}</strong><span className="sm">{m.status === "missing" ? "No record was received from the source system. LendTrace does not fabricate the missing evidence." : m.note ?? "Not yet expected."}</span></span><Badge tone={m.status === "missing" ? "red" : "neutral"}>{m.status}</Badge></div></li>)}
      </ol>
    </Card>
  );
}

export function EventDetail({ e, ok }: { e: AIEvent; ok: boolean }) {
  const rows: [ReactNode, ReactNode][] = [
    ["Event ID", <Mono>{e.id}</Mono>], ["Sequence", e.seq], ["Event type", e.type], ["Occurred", fmtDateTime(e.at)], ["Ingested", fmtDateTime(e.ingestedAt) + (e.coverage === "late" ? " (late > 24h)" : "")],
    ["Actor", <><Emp id={e.actor} /> <span className="muted xs">({e.actorRole})</span></>], ["Department", e.department], ["Branch", branchName(e.branch)],
    ["AI provider", e.provider ?? "—"], ["AI system", e.systemId ? `${systemName(e.systemId)} (${e.systemId})` : "—"], ["Model version", e.modelVersion ?? "—"], ["Purpose / approved use", e.purpose ?? "—"],
    ["Source system", e.sourceSystem], ["Source record", <Mono>{e.sourceRecordId}</Mono>], ["Input (secure ref)", e.inputRef ? <Mono>{e.inputRef}</Mono> : "—"], ["Output (secure ref)", e.outputRef ? <Mono>{e.outputRef}</Mono> : "—"],
    ["Prompt / instructions", e.prompt === null ? <span className="muted">Not applicable / not provided by source</span> : e.prompt ?? "—"], ["Source documents", e.documents?.join("; ") ?? "—"],
    ["Recommendation", e.recommendation ?? "—"], ["Reason codes (source-provided)", e.reasonCodes?.length ? e.reasonCodes.map((c) => `${c}${REASON_CODES[c] ? " — " + REASON_CODES[c] : ""}`).join("; ") : "—"],
    ["Confidence / score", e.confidence != null ? `${e.confidence} (${e.confidenceDefinition})` : e.confidenceDefinition ? <span className="muted">{e.confidenceDefinition}</span> : "—"],
    ["Policy version", e.policyVersion ?? "—"], ["Human status", e.humanStatus ?? "—"], ["Final decision", e.finalDecision ?? "—"], ["Risk flags", e.riskFlags?.length ? e.riskFlags.join(", ") : "—"],
    ["Supporting evidence", e.evidence?.length ? e.evidence.join("; ") : "—"], ["Provenance", <ProvBadge v={e.provenance} />], ["Coverage", e.coverage], ["Related events", e.related?.join(", ") || "—"], ["Corrects", e.corrects ?? "—"],
    ["Hash chain", e.chain === "database" ? `Database ledger, record ${e.ledgerSeq} (user action)` : "Demo history (seeded, chain computed by the application)"], ["Record hash", <Mono title={e.hash}>{e.hash.slice(0, 24)}…</Mono>], ["Previous hash", <Mono title={e.prevHash}>{e.prevHash.slice(0, 24)}…</Mono>],
    ["Integrity", ok ? <Badge tone="indigo">Verified — content matches hash</Badge> : <Badge tone="red">Failed — content does not match its hash</Badge>],
  ];
  return <KV rows={rows} cols={2} />;
}

function Reconstruct({ l, rec, evs }: { l: Loan; rec: Reconstruction; evs: (AIEvent & { ok: boolean })[] }) {
  const app = useApp();
  return <div className="stack">
    <Card title="Decision reconstruction" sub="Generated from preserved evidence only. LendTrace never re-runs a current model to stand in for a historical output." actions={<Btn size="sm" icon="download" onClick={() => exportReconstruction(app, l, rec, evs)}>PDF</Btn>}>
      <p className="recon-sum">{rec.summary}</p>
      <div className="legend-basis">{(["fact", "rationale", "attested", "missing", "integrity"] as const).map((b) => <span key={b} className={"basis b-" + b}>{BASIS_LABEL[b]}</span>)}</div>
    </Card>
    {rec.sections.map((sec) => <Card key={sec.title} title={sec.title}><ul className="recon">{sec.items.map((it, i) => <li key={i} className={"basis-row b-" + it.basis}><span className={"basis b-" + it.basis}>{BASIS_LABEL[it.basis]}</span><span>{it.text}{it.ref && <> <Mono>{it.ref}</Mono></>}</span></li>)}</ul></Card>)}
  </div>;
}

function Facts({ l }: { l: Loan }) {
  const app = useApp(); const prot = app.can("view_protected");
  return <div className="grid-2">
    <Card title="Application summary"><KV cols={2} rows={[["Application", <Mono>{l.id}</Mono>], ["Borrower reference", `${l.borrowerRef} (synthetic)`], ["Product", productLabel(l.product)], ["Purpose", l.purpose], ["Requested amount", fmtMoney(l.amount)], ["Term", l.termMonths ? `${l.termMonths} months` : "Revolving"], ["Channel", l.channel], ["Branch", branchName(l.branch)], ["Received", fmtDateTime(l.appAt)], ["Processing time", l.final === "pending" ? "In progress" : `${l.processingHours} hours`], ["Documents requested", l.docsRequested], ["Approved terms", l.apr != null ? `${fmtMoney(l.approvedAmount)} @ ${l.apr}% APR` : "—"]]} /></Card>
    <Card title="Underwriting factors" sub="Legitimate credit characteristics as recorded"><KV cols={2} rows={[["Credit score", l.score], ["Debt-to-income", l.dti + "%"], ["Loan-to-value", l.ltv != null ? l.ltv + "%" : "N/A"], ["Verified income", fmtMoney(l.income)], ["Delinquencies (24 mo)", l.delinq24], ["Revolving utilization", fmtPct(l.utilization, 0)], ["Employment", `${l.employmentYears} yrs`], ["Time at residence", `${l.residenceYears} yrs`], ["Thin credit file", l.thinFile ? "Yes" : "No"], ["Collateral value", fmtMoney(l.collateralValue)], ["Income doc. analysis", l.docAnalysis ? `${fmtMoney(l.docAnalysis.extractedIncome)} extracted (${l.docAnalysis.mismatchPct}% variance; vendor confidence ${l.docAnalysis.confidence})` : "Not performed"]]} /></Card>
    <Card title="AI recommendation" sub="Original output, preserved separately from the final decision"><KV cols={2} rows={[["System", systemName(l.aiSystemId)], ["Vendor", vendorName(AI_SYSTEMS.find((a) => a.id === l.aiSystemId)?.vendorId)], ["Model version", `v${mvById(l.modelVersionId)?.version} (${mvById(l.modelVersionId)?.validation.replace(/_/g, " ")})`], ["Recommendation", <OutcomeBadge v={l.aiRec} />], ["Score", l.aiScoreDefined && l.aiScore != null ? `${l.aiScore} — ${mvById(l.modelVersionId)?.outputSemantics}` : "Not provided by source (no score defined)"], ["Reason codes", l.aiReasonCodes.map((c) => `${c.code}: ${c.text}`).join("; ") || "None provided"]]} /></Card>
    <Card title="Monitoring information" sub="Restricted to authorized compliance roles. Never a decision input.">{prot ? <><KV cols={3} rows={[["Cohort (synthetic)", l.mon?.cohort ?? "—"], ["Age band", l.mon?.ageBand ?? "—"], ["Sex", l.mon?.sex ?? "—"]]} /><p className="muted xs">Synthetic, abstractly labeled and not inferred from names, addresses or other proxies. Access is logged.</p></> : <Restricted reason="Your role does not have access to protected monitoring information. Lending decision-makers are excluded by design." />}</Card>
  </div>;
}

function Compare({ l }: { l: Loan }) {
  const app = useApp();
  const [tol, setTol] = useState({ score: 20, dti: 3 });
  const v = useView<any>(app.inst, app.role, "loanCompare", { id: l.id, score: tol.score, dti: tol.dti });
  const comp: { matches: { loan: Loan; sim: number; sameOutcome: boolean }[]; approved: number; declined: number; differentOutcome: number; overrides: any[]; notices: any[] } = v.data ?? { matches: [], approved: 0, declined: 0, differentOutcome: 0, overrides: [], notices: [] };
  const [selS, setSel] = useState<string | null>(null);
  const sel = selS ?? comp.matches.find((m) => !m.sameOutcome)?.loan.id ?? comp.matches[0]?.loan.id ?? null;
  const other = sel ? comp.matches.find((m) => m.loan.id === sel)?.loan : undefined;
  const prot = app.can("view_protected");
  if (!v.data) return <ViewStatus v={v} what="comparable applications" />;
  return <div className="stack">
    <Card title="Similarly situated applications" sub="Same product; similar score, DTI, income, delinquency history and timing. Descriptive only — differences prompt review, they do not establish cause."
      actions={<><Select ariaLabel="Score tolerance" value={String(tol.score)} onChange={(v) => setTol({ ...tol, score: +v })} options={[10, 20, 30].map((x) => ({ value: String(x), label: `Score ±${x}` }))} /><Select ariaLabel="DTI tolerance" value={String(tol.dti)} onChange={(v) => setTol({ ...tol, dti: +v })} options={[2, 3, 5].map((x) => ({ value: String(x), label: `DTI ±${x} pts` }))} /></>}>
      <div className="row gap-m wrap mb"><Badge tone="slate">{comp.matches.length} comparables</Badge><Badge tone="indigo">{comp.approved} approved</Badge><Badge tone="red">{comp.declined} declined</Badge><Badge tone="amber">{comp.differentOutcome} different outcome from subject</Badge></div>
      <Table rows={comp.matches} rowKey={(m) => m.loan.id} pageSize={10} onRow={(m) => setSel(m.loan.id)} rowClass={(m) => cx(m.loan.id === sel && "row-sel", !m.sameOutcome && "row-diff")} dense
        cols={[{ key: "id", label: "Application", render: (m) => <Mono>{m.loan.id}</Mono> }, { key: "date", label: "Date", render: (m) => fmtDate(m.loan.appAt) }, { key: "sc", label: "Score", align: "right", render: (m) => m.loan.score }, { key: "dti", label: "DTI", align: "right", render: (m) => m.loan.dti + "%" }, { key: "inc", label: "Income", align: "right", render: (m) => fmtMoney(m.loan.income) }, { key: "ai", label: "AI", render: (m) => <OutcomeBadge v={m.loan.aiRec} /> }, { key: "f", label: "Final", render: (m) => <OutcomeBadge v={m.loan.final} /> }, { key: "p", label: "Policy", render: (m) => <Mono>{m.loan.policyVersionId}</Mono> }, { key: "sim", label: "Similarity", align: "right", render: (m) => (m.sim * 100).toFixed(0) + "%", sort: (m) => m.sim }]} />
    </Card>
    {other && <Card title="Side-by-side comparison" sub="Differences highlighted. Inspect why treatment differed using recorded evidence.">
      <SideBySide a={l} b={other} prot={prot} ovs={comp.overrides} notices={comp.notices} />
    </Card>}
  </div>;
}

export function SideBySide({ a, b, prot, ovs, notices }: { a: Loan; b: Loan; prot: boolean; ovs: Override[]; notices: AANotice[] }) {
  const O = ovs, N = notices;
  const ova = a.overrideId ? O.find((o) => o.id === a.overrideId) : undefined, ovb = b.overrideId ? O.find((o) => o.id === b.overrideId) : undefined;
  const na = a.noticeId ? N.find((n) => n.id === a.noticeId) : undefined, nb = b.noticeId ? N.find((n) => n.id === b.noticeId) : undefined;
  const rows: [string, ReactNode, ReactNode, boolean][] = [
    ["Application", <LoanLink id={a.id} />, <LoanLink id={b.id} />, false], ["Received", fmtDate(a.appAt), fmtDate(b.appAt), false], ["Branch", branchName(a.branch), branchName(b.branch), a.branch !== b.branch],
    ["Amount", fmtMoney(a.amount), fmtMoney(b.amount), Math.abs(a.amount - b.amount) / a.amount > 0.15], ["Credit score", a.score, b.score, Math.abs(a.score - b.score) > 15], ["DTI", a.dti + "%", b.dti + "%", Math.abs(a.dti - b.dti) > 2],
    ["Income", fmtMoney(a.income), fmtMoney(b.income), Math.abs(a.income - b.income) / a.income > 0.15], ["Delinquencies", a.delinq24, b.delinq24, a.delinq24 !== b.delinq24], ["Utilization", fmtPct(a.utilization, 0), fmtPct(b.utilization, 0), Math.abs(a.utilization - b.utilization) > 0.1],
    ["Employment", a.employmentYears + " yrs", b.employmentYears + " yrs", Math.abs(a.employmentYears - b.employmentYears) > 3], ["Time at residence", a.residenceYears + " yrs", b.residenceYears + " yrs", Math.abs(a.residenceYears - b.residenceYears) > 2], ["Thin file", a.thinFile ? "Yes" : "No", b.thinFile ? "Yes" : "No", a.thinFile !== b.thinFile],
    ["Model version", `v${mvById(a.modelVersionId)?.version}`, `v${mvById(b.modelVersionId)?.version}`, a.modelVersionId !== b.modelVersionId], ["AI recommendation", <OutcomeBadge v={a.aiRec} />, <OutcomeBadge v={b.aiRec} />, a.aiRec !== b.aiRec],
    ["AI reason codes", a.aiReasonCodes.map((c) => c.code).join(", "), b.aiReasonCodes.map((c) => c.code).join(", "), a.aiReasonCodes[0]?.code !== b.aiReasonCodes[0]?.code], ["Policy version", a.policyVersionId, b.policyVersionId, a.policyVersionId !== b.policyVersionId],
    ["Human action", ova ? `Override ${ova.from}→${ova.to} by ${empName(ova.by)}` : a.reviewStatus, ovb ? `Override ${ovb.from}→${ovb.to} by ${empName(ovb.by)}` : b.reviewStatus, a.reviewStatus !== b.reviewStatus],
    ["Reviewer", empName(a.reviewer), empName(b.reviewer), a.reviewer !== b.reviewer], ["Final decision", <OutcomeBadge v={a.final} />, <OutcomeBadge v={b.final} />, isApproved(a) !== isApproved(b)],
    ["Final reasons", a.finalReasons.map((r) => r.text).join("; ") || "—", b.finalReasons.map((r) => r.text).join("; ") || "—", false], ["Notice reasons", na?.reasons.join("; ") ?? "—", nb?.reasons.join("; ") ?? "—", false],
    ["APR", a.apr ?? "—", b.apr ?? "—", false],
    ...(prot ? [["Monitoring cohort (restricted)", a.mon?.cohort ?? "—", b.mon?.cohort ?? "—", a.mon?.cohort !== b.mon?.cohort] as [string, ReactNode, ReactNode, boolean]] : []),
  ];
  return <><table className="tbl sbs"><thead><tr><th>Characteristic</th><th>Subject</th><th>Comparable</th></tr></thead><tbody>{rows.map(([k, x, y, d]) => <tr key={k} className={d ? "diff" : ""}><td>{k}</td><td>{x}</td><td>{y}</td></tr>)}</tbody></table>{!prot && <p className="muted xs">Monitoring information hidden for your role.</p>}</>;
}

function ReviewModal({ l, onClose }: { l: Loan; onClose: () => void }) {
  const app = useApp();
  const [decision, setDecision] = useState<"approve" | "decline">(l.aiRec === "decline" ? "decline" : "approve");
  const [reasons, setReasons] = useState<string[]>(l.aiReasonCodes.filter((c) => c.code.startsWith("R")).map((c) => c.code).slice(0, 2));
  const [just, setJust] = useState(""); const [evidence, setEvidence] = useState(""); const [second, setSecond] = useState("");
  const isOverride = (l.aiRec === "approve" && decision === "decline") || (l.aiRec === "decline" && decision === "approve") || l.aiRec === "refer";
  const me = EMPLOYEES.find((e) => e.id === app.user) ?? { approvalLimit: 0 }; // no authority on record: needs a second approver
  const noLimit = !EMPLOYEES.some((e) => e.id === app.user);
  const needSecond = noLimit || (decision === "approve" && l.amount > me.approvalLimit) || (decision === "approve" && !l.policyPass && !app.can("approve_exception"));
  return <Modal open onClose={onClose} wide title={`Human review — ${l.id}`} footer={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" onClick={async () => { if (await app.act("decision.review", { loanId: l.id, decision, reasons: decision === "decline" ? reasons : [], justification: just, evidence: evidence.split("\n").map((x) => x.trim()).filter(Boolean), secondApprover: (needSecond && second) || undefined }, needSecond ? "Sent for second approval. The application stays pending until it is confirmed." : isOverride ? "Override recorded with justification; AI recommendation preserved" : "Review recorded")) onClose(); }}>{needSecond ? "Send for second approval" : `Record ${isOverride ? "override" : "review"}`}</Btn></>}>
    <Callout tone="info">The AI recommendation (<strong>{l.aiRec}</strong>, {systemName(l.aiSystemId)} v{mvById(l.modelVersionId)?.version}) is preserved and cannot be edited or deleted. Your action is appended to the ledger as a new linked event. {!l.policyPass && <strong> This application is outside policy {l.policyVersionId}: {l.checks.filter((c) => !c.pass).map((c) => `${c.label} (${c.value} vs ${c.limit})`).join("; ")}.</strong>}</Callout>
    <div className="grid-2">
      <Field label="Decision" req><Select value={decision} onChange={(v) => setDecision(v as any)} options={[{ value: "approve", label: "Approve" }, { value: "decline", label: "Decline" }]} /></Field>
      <Field label="Action type"><input className="inp" disabled value={isOverride ? (l.aiRec === "refer" ? "Decision on AI referral (documented)" : `Override: AI ${l.aiRec} → ${decision}`) : "Uphold AI recommendation"} /></Field>
    </div>
    {decision === "decline" && <Field label="Principal decline reasons (must be supported by the file)" req><div className="checks">{Object.entries(REASON_CODES).filter(([k]) => k.startsWith("R")).map(([k, v]) => <label key={k} className="check"><input type="checkbox" checked={reasons.includes(k)} onChange={(e) => setReasons(e.target.checked ? [...reasons, k] : reasons.filter((x) => x !== k))} />{k} — {v}</label>)}</div></Field>}
    <Field label={isOverride || decision === "decline" ? "Documented justification (required)" : "Review note (optional)"} req={isOverride || decision === "decline"} hint="Reference verifiable facts (documents, verifications, policy sections). Minimum 25 characters and 5 words."><textarea className="inp" rows={4} value={just} onChange={(e) => setJust(e.target.value)} placeholder="e.g. Verified 24 months of on-time rent (VOR on file); recalculated DTI 41% within policy." /></Field>
    <Field label="Supporting evidence references (one per line)"><textarea className="inp" rows={2} value={evidence} onChange={(e) => setEvidence(e.target.value)} placeholder="VOR document (synthetic ref)" /></Field>
    {needSecond && <Field label="Secondary approver (required)" req hint={(noLimit ? "You have no approval limit on record, so every decision needs a second approver." : l.amount > me.approvalLimit ? `Amount ${fmtMoney(l.amount)} exceeds your authority (${fmtMoney(me.approvalLimit)}).` : "Approving outside policy requires a lending manager's exception approval.") + ` This is a proposal: it becomes final only when this person confirms it from their own session, within ${APPROVAL_HOURS} hours.${noLimit ? " No signed-in account has an approval limit on record yet, so nobody can confirm it until one does." : ""}`}><Select value={second} onChange={setSecond} options={[{ value: "", label: "Select a lending manager" }, ...EMPLOYEES.filter((e) => e.role === "lending_manager" && e.id !== app.user && e.approvalLimit >= l.amount).map((e) => ({ value: e.id, label: `${e.name} (authority ${fmtMoney(e.approvalLimit)})` }))]} /></Field>}
  </Modal>;
}

function CorrectionModal({ evs, onClose }: { evs: AIEvent[]; onClose: () => void }) {
  const app = useApp(); const [eid, setEid] = useState(evs[evs.length - 1]?.id ?? ""); const [field, setField] = useState("reasonCodes"); const [val, setVal] = useState(""); const [reason, setReason] = useState("");
  return <Modal open onClose={onClose} title="Append a record correction" footer={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" onClick={async () => { if (await app.act("record.correct", { eventId: eid, field, newValue: val, reason }, "Correction appended; original record unchanged")) onClose(); }}>Append correction</Btn></>}>
    <Callout tone="info">Historical records cannot be edited. A correction is a new, hash-chained event that references the original. Both remain visible.</Callout>
    <Field label="Record to correct"><Select value={eid} onChange={setEid} options={evs.map((e) => ({ value: e.id, label: `${e.id} — ${e.type}` }))} /></Field>
    <Field label="Field"><Select value={field} onChange={setField} options={["reasonCodes", "finalDecision", "recommendation", "policyVersion", "evidence", "summary"].map((x) => ({ value: x, label: x }))} /></Field>
    <Field label="Corrected value" req><input className="inp" value={val} onChange={(e) => setVal(e.target.value)} /></Field>
    <Field label="Reason for correction" req hint="20+ characters"><textarea className="inp" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
  </Modal>;
}

async function exportReconstruction(app: ReturnType<typeof useApp>, l: Loan, rec: Reconstruction, evsIn: (AIEvent & { ok: boolean })[]) {
  const b = await new PdfBuilder(`Decision Reconstruction — ${l.id}`, `${productLabel(l.product)} • generated from preserved evidence`, { generatedAt: fmtDateTime(Date.now()), generatedBy: app.userName, institution: "Synthetic demo institution", classification: "Confidential — internal" }).init();
  b.h1("Summary"); b.callout(rec.summary, rec.missing.length || rec.integrity.failed.length ? "warn" : "info");
  for (const sec of rec.sections) { b.h1(sec.title); b.table(["Basis", "Statement"], sec.items.map((i) => [BASIS_LABEL[i.basis], i.text + (i.ref ? ` [${i.ref}]` : "")]), [22, 78]); }
  const evs = evsIn.slice().sort((x, y) => x.at - y.at);
  b.h1("Ledger records"); b.table(["Event", "Time", "Type", "Hash (prefix)", "Integrity"], evs.map((e) => [e.id, fmtDateTime(e.at), e.type, e.hash.slice(0, 16), e.ok ? "Verified" : "FAILED"]), [14, 20, 22, 26, 12]);
  const out = await b.save(); download(`LendTrace_Reconstruction_${l.id}.pdf`, out.bytes as BlobPart, "application/pdf");
  if (app.can("export_reports")) void app.act("report.generated", { report: "reconstruction", format: "pdf", subject: l.id, contentHash: out.contentHash });
}
export { decided };
