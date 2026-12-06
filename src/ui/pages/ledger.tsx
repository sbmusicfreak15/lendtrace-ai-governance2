import { useMemo, useState } from "react";
import { useApp, useRoute, navigate, rangeBounds } from "../ctx";
import { PageHeader, Card, Table, Btn, Select, Badge, Tabs, Mono, Callout, Drawer, download, Stat, LineChart, HBars, KV } from "../components";
import { ProvBadge, Emp, SimTag, LoanLink } from "../domain";
import { EventDetail } from "./loans";
import { coverageSummary, filterLoans } from "../../data/analytics";
import { AI_SYSTEMS, DEPARTMENTS, systemName, empName } from "../../data/reference";
import { fmtDateTime, toCsv, fmtNum, fmtPct, monthLabel } from "../../lib/core";
import type { AIEvent } from "../../data/types";

const TYPES = ["application_received", "ai_model_execution", "document_analysis", "automated_recommendation", "human_review", "human_override", "policy_evaluation", "exception_approval", "final_decision", "adverse_action_notice", "compliance_ai_interaction", "model_update", "vendor_approval", "risk_alert", "investigation_finding", "corrective_action", "record_correction", "unauthorized_ai_alert", "user_action"];

export function LedgerPage() {
  const app = useApp(); const { s } = app; const { query } = useRoute();
  const view = query.view ?? "events";
  return (
    <div className="page">
      <PageHeader title="AI Activity Ledger" sub="Append-only, hash-chained system of record for observable AI-related activity. Corrections are appended as new linked events; nothing is silently modified."
        actions={<Badge tone="slate">{fmtNum(s.events.length)} records • head {s.events[s.events.length - 1]?.hash.slice(0, 10)}…</Badge>} />
      <Tabs value={view} onChange={(v) => navigate("/app/ledger", { view: v === "events" ? undefined : v })} tabs={[{ id: "events", label: "Events" }, { id: "coverage", label: "Audit coverage" }, { id: "integrity", label: "Integrity verification" }]} />
      {view === "events" && <Events />}
      {view === "coverage" && <Coverage />}
      {view === "integrity" && <Integrity />}
    </div>
  );
}

function Events() {
  const app = useApp(); const { s } = app; const { query } = useRoute();
  const [q, setQ] = useState(query.q ?? query.loan ?? "");
  const [type, setType] = useState(query.type ?? ""); const [sys, setSys] = useState(query.system ?? ""); const [prov, setProv] = useState(""); const [dept, setDept] = useState(query.dept ?? ""); const [flag, setFlag] = useState(query.flag ?? "");
  const [sel, setSel] = useState<AIEvent | null>(query.event ? s.eventById.get(query.event) ?? null : null);
  const bounds = rangeBounds(app.range);
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return s.events.filter((e) => e.at >= (bounds.from ?? 0) && (!type || e.type === type) && (!sys || e.systemId === sys) && (!prov || e.provenance === prov) && (!dept || e.department === dept) && (!flag || e.riskFlags?.includes(flag)) && (!query.ai || !!e.systemId) &&
      (!t || e.id.toLowerCase().includes(t) || (e.loanId ?? "").toLowerCase().includes(t) || (e.caseId ?? "").toLowerCase().includes(t) || e.summary.toLowerCase().includes(t) || e.actor.toLowerCase().includes(t) || empName(e.actor).toLowerCase().includes(t)));
  }, [s, q, type, sys, prov, dept, flag, bounds.from, query.ai]);
  const exportRows = () => rows.map((e) => ({ id: e.id, seq: e.seq, type: e.type, occurred: new Date(e.at).toISOString(), ingested: new Date(e.ingestedAt).toISOString(), loan: e.loanId ?? "", case: e.caseId ?? "", actor: e.actor, role: e.actorRole, system: e.systemId ?? "", model_version: e.modelVersion ?? "", recommendation: e.recommendation ?? "", final: e.finalDecision ?? "", reason_codes: (e.reasonCodes ?? []).join(";"), policy: e.policyVersion ?? "", provenance: e.provenance, hash: e.hash, prev_hash: e.prevHash, summary: e.summary }));
  const related = sel ? s.events.filter((x) => x.id !== sel.id && ((sel.loanId && x.loanId === sel.loanId) || x.corrects === sel.id || sel.corrects === x.id)).slice(0, 20) : [];
  return <>
    <div className="filters">
      <input className="inp grow" placeholder="Search event ID, application, case, actor or text" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search ledger" />
      <Select ariaLabel="Event type" value={type} onChange={setType} options={[{ value: "", label: "All event types" }, ...TYPES.map((t) => ({ value: t, label: t.replace(/_/g, " ") }))]} />
      <Select ariaLabel="AI system" value={sys} onChange={setSys} options={[{ value: "", label: "All AI systems" }, ...AI_SYSTEMS.map((a) => ({ value: a.id, label: a.name }))]} />
      <Select ariaLabel="Department" value={dept} onChange={setDept} options={[{ value: "", label: "All departments" }, ...DEPARTMENTS.map((d) => ({ value: d, label: d }))]} />
      <Select ariaLabel="Provenance" value={prov} onChange={setProv} options={[{ value: "", label: "Any provenance" }, ...["source_system", "imported", "manually_attested", "simulated", "lendtrace_generated"].map((p) => ({ value: p, label: p.replace(/_/g, " ") }))]} />
      <Select ariaLabel="Risk flag" value={flag} onChange={setFlag} options={[{ value: "", label: "Any risk flag" }, ...["insufficient_documentation", "exceeds_authority", "delivery_evidence_missing", "income_mismatch", "possible_member_pii", "unapproved_ai_tool"].map((p) => ({ value: p, label: p.replace(/_/g, " ") }))]} />
      <Btn icon="download" onClick={() => download("lendtrace_ledger.csv", toCsv(exportRows()), "text/csv")}>CSV</Btn>
      <Btn icon="download" onClick={() => download("lendtrace_ledger.json", JSON.stringify(exportRows(), null, 1), "application/json")}>JSON</Btn>
    </div>
    <Card pad={false}>
      <Table rows={rows} rowKey={(e) => e.id} onRow={setSel} initialSort={{ key: "seq", dir: -1 }} dense pageSize={30}
        cols={[
          { key: "seq", label: "Seq", sort: (e) => e.seq, render: (e) => <Mono>{e.id}</Mono> },
          { key: "at", label: "Occurred", sort: (e) => e.at, render: (e) => fmtDateTime(e.at) },
          { key: "type", label: "Event type", sort: (e) => e.type, render: (e) => <span className="row gap-xs">{e.type.replace(/_/g, " ")}{e.simulated && <SimTag />}</span> },
          { key: "loan", label: "Application / case", render: (e) => e.loanId ? <Mono>{e.loanId}</Mono> : e.caseId ? <Mono>{e.caseId}</Mono> : "—" },
          { key: "actor", label: "Actor", render: (e) => <Emp id={e.actor} /> },
          { key: "sys", label: "AI system", render: (e) => (e.systemId ? <span className="xs">{systemName(e.systemId)}{e.modelVersion ? ` v${e.modelVersion}` : ""}</span> : "—") },
          { key: "sum", label: "Summary", render: (e) => <span className="ell-2 sm">{e.summary}</span>, width: "34%" },
          { key: "prov", label: "Provenance", render: (e) => <ProvBadge v={e.provenance} /> },
        ]} />
    </Card>
    <Drawer open={!!sel} onClose={() => setSel(null)} title={sel?.id ?? ""} sub={sel ? sel.type.replace(/_/g, " ") : ""}>
      {sel && <>
        <EventDetail e={sel} ok={app.store.verifyOne(sel)} />
        {sel.loanId && <p><Btn size="sm" onClick={() => navigate(`/app/loans/${sel.loanId}`)}>Open application {sel.loanId}</Btn></p>}
        {related.length > 0 && <><h4>Related records</h4>{related.map((r) => <button key={r.id} className="list-i btnlike" onClick={() => setSel(r)}><Mono>{r.id}</Mono><span className="sm ell">{r.type.replace(/_/g, " ")} — {r.summary}</span></button>)}</>}
        <Callout tone="info">This record cannot be edited through the application. To correct it, append a correction from the application page; the original stays preserved and both are hash-chained.</Callout>
      </>}
    </Drawer>
  </>;
}

function Coverage() {
  const app = useApp(); const { s } = app;
  const bounds = rangeBounds(app.range);
  const loans = filterLoans(s.loans, bounds);
  const cov = useMemo(() => coverageSummary(s, loans), [s, loans.length]);
  const byType = Object.entries(cov.gaps.reduce((m: Record<string, number>, g) => ((m[g.type] = (m[g.type] || 0) + 1), m), {})).map(([label, value]) => ({ label: label.replace(/_/g, " "), value }));
  const late = s.events.filter((e) => e.coverage === "late" && e.at >= (bounds.from ?? 0)).length;
  return <div className="stack">
    <div className="kpis kpis-5">
      <Stat label="Coverage" value={fmtPct(cov.pct, 2)} sub="captured ÷ expected" tone={cov.pct < 0.99 ? "warn" : undefined} />
      <Stat label="Expected events" value={fmtNum(cov.expected)} />
      <Stat label="Missing" value={fmtNum(cov.missing)} tone={cov.missing ? "danger" : undefined} />
      <Stat label="Late (> 24h lag)" value={fmtNum(late)} help="Events ingested more than 24 hours after they occurred." />
      <Stat label="Manually attested" value={fmtNum(cov.attested)} help="Recorded in LendTrace by a user rather than received from a source system." />
    </div>
    <Callout tone="info" title="A timeline is not proof of completeness">LendTrace computes the events it expects for each application (receipt, model execution, policy evaluation, required human review, final decision, and a notice for declines/counteroffers) and separates captured, late, manually attested and missing records. It cannot observe systems that are not connected.</Callout>
    <div className="grid-2">
      <Card title="Coverage by application month"><LineChart labels={cov.byMonth.map((x) => monthLabel(x.month))} series={[{ name: "Coverage", data: cov.byMonth.map((x) => x.pct) }]} yMin={0.9} yMax={1} fmt={(v) => (v * 100).toFixed(1) + "%"} refLine={{ y: 0.99, label: "target" }} /></Card>
      <Card title="Missing events by type"><HBars items={byType} /></Card>
    </div>
    <Card title="Applications with missing expected events" pad={false}>
      <Table rows={cov.gaps} rowKey={(g) => g.loanId + g.type} onRow={(g) => navigate(`/app/loans/${g.loanId}`)} dense cols={[{ key: "l", label: "Application", render: (g) => <LoanLink id={g.loanId} /> }, { key: "t", label: "Missing event", render: (g) => g.type.replace(/_/g, " ") }, { key: "p", label: "Product", render: (g) => s.loanById.get(g.loanId)?.product }, { key: "d", label: "Decision", render: (g) => s.loanById.get(g.loanId)?.final }]} />
    </Card>
  </div>;
}

function Integrity() {
  const app = useApp(); const { s } = app; const v = s.lastVerification;
  return <div className="stack">
    <Card title="Hash-chain verification" sub="Recomputes SHA-256 over each record's canonical content plus the previous record's hash, and checks every link." actions={app.can("verify_integrity") ? <Btn kind="primary" icon="hash" onClick={() => { const r = app.store.verify(app.user); app.toast(r.failures.length ? `${r.failures.length} integrity failure(s) detected` : "All records verified", r.failures.length ? "error" : "ok"); }}>Run verification</Btn> : <Badge tone="slate">Read-only</Badge>}>
      {v ? <KV cols={3} rows={[["Last run", fmtDateTime(v.at)], ["Run by", empName(v.by)], ["Duration", `${v.ms} ms`], ["Records checked", fmtNum(v.checked)], ["Failures", v.failures.length ? <Badge tone="red">{v.failures.length}</Badge> : <Badge tone="indigo">0</Badge>], ["Chain head", <Mono>{v.headHash.slice(0, 32)}…</Mono>]]} /> : <p className="muted">Not run yet in this session. Click “Run verification”.</p>}
      {v && v.failures.length > 0 && <>
        <Callout tone="danger" title="Altered records detected">The following records' stored content no longer matches the hash computed at ingestion. This is what an out-of-band database edit looks like. The chain links remain intact, which localizes the change to these records.</Callout>
        <table className="tbl"><thead><tr><th>Event</th><th>Seq</th><th>Failure</th><th>Application</th><th /></tr></thead><tbody>{v.failures.map((f) => <tr key={f.id + f.kind}><td><Mono>{f.id}</Mono></td><td>{f.seq}</td><td>{f.kind.replace(/_/g, " ")}</td><td>{f.loanId ? <LoanLink id={f.loanId} /> : "—"}</td><td><Btn size="sm" onClick={() => navigate("/app/ledger", { event: f.id })}>Inspect</Btn></td></tr>)}</tbody></table>
      </>}
    </Card>
    <Card title="How it works — and what it is not">
      <ol className="steps">
        <li>Each event is serialized canonically (sorted keys) and hashed with SHA-256 together with the previous event's hash.</li>
        <li>Records are append-only at the application level: there is no edit or delete path in the UI or action API. Corrections are new events that reference the original.</li>
        <li>Verification recomputes every hash. A content mismatch means a record changed after ingestion; a broken link means records were removed or reordered.</li>
      </ol>
      <Callout tone="warn" title="Prototype boundary">This is demonstrable tamper evidence, not immutable storage. Production would use write-once (WORM) object storage, periodic anchoring of chain heads with an external timestamping service, separate key custody and database-level controls. Use the Integrity Lab in Administration to simulate an out-of-band edit.</Callout>
    </Card>
  </div>;
}
