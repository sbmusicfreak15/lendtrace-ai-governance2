import { useEffect, useMemo, useState } from "react";
import { apiGet, useView } from "../api";
import { ViewStatus } from "../view";
import { useApp, useRoute, navigate, rangeBounds } from "../ctx";
import { PageHeader, Card, Table, Btn, Select, Badge, Tabs, Mono, Callout, Drawer, download, Stat, LineChart, HBars, KV } from "../components";
import { ProvBadge, ChainBadge, Emp, SimTag, LoanLink } from "../domain";
import { EventDetail } from "./loans";
import { coverageSummary, filterLoans } from "../../data/analytics";
import { AI_SYSTEMS, DEPARTMENTS, systemName, empName } from "../../data/reference";
import { fmtDateTime, toCsv, fmtNum, fmtPct, monthLabel } from "../../lib/core";
import type { AIEvent } from "../../data/types";

const TYPES = ["application_received", "ai_model_execution", "document_analysis", "automated_recommendation", "human_review", "human_override", "policy_evaluation", "exception_approval", "final_decision", "adverse_action_notice", "compliance_ai_interaction", "model_update", "vendor_approval", "risk_alert", "investigation_finding", "corrective_action", "record_correction", "unauthorized_ai_alert", "user_action"];

export function LedgerPage() {
  const app = useApp(); const { query } = useRoute();
  const view = query.view ?? "events";
  const head = useView<{ head: { count: number; headHash: string; actions: { count: number; headSeq: number; headHash: string } } }>(app.inst, app.role, "ledgerEvents", { pg: 0 }).data?.head;
  return (
    <div className="page">
      <PageHeader title="AI Activity Ledger" sub="Append-only, hash-chained system of record for observable AI-related activity. Corrections are appended as new linked events; nothing is silently modified."
        actions={head ? <Badge tone="slate">{fmtNum(head.count)} demo history records • {fmtNum(head.actions.count)} recorded in this workspace</Badge> : undefined} />
      <Tabs value={view} onChange={(v) => navigate("/app/ledger", { view: v === "events" ? undefined : v })} tabs={[{ id: "events", label: "Events" }, { id: "coverage", label: "Audit coverage" }, { id: "integrity", label: "Integrity verification" }]} />
      {view === "events" && <Events />}
      {view === "coverage" && <Coverage />}
      {view === "integrity" && <Integrity />}
    </div>
  );
}

function Events() {
  const app = useApp(); const { query } = useRoute();
  const [q, setQ] = useState(query.q ?? query.loan ?? "");
  const [type, setType] = useState(query.type ?? ""); const [sys, setSys] = useState(query.system ?? ""); const [prov, setProv] = useState(""); const [dept, setDept] = useState(query.dept ?? ""); const [flag, setFlag] = useState(query.flag ?? ""); const [chain, setChain] = useState(query.chain ?? "");
  const [qd, setQd] = useState(q);
  useEffect(() => { const t = setTimeout(() => setQd(q), 300); return () => clearTimeout(t); }, [q]);
  const [pg, setPg] = useState(0);
  const bounds = rangeBounds(app.range);
  const filters = { q: qd.trim() || undefined, type, system: sys, provenance: prov, dept, flag, chain, ai: query.ai ? "1" : undefined, from: bounds.from };
  const fkey = JSON.stringify(filters);
  useEffect(() => { setPg(0); }, [fkey]);
  const v = useView<{ total: number; page: number; pageSize: number; events: (AIEvent & { ok: boolean })[] }>(app.inst, app.role, "ledgerEvents", { ...filters, pg });
  const [selId, setSelId] = useState<string | null>(query.event ?? null);
  const listed = v.data?.events.find((e) => e.id === selId);
  const detail = useView<{ event: AIEvent & { ok: boolean }; related: { id: string; type: string; summary: string }[] }>(app.inst, app.role, selId ? "ledgerEvent" : null, { id: selId ?? "" });
  const sel = detail.data?.event ?? listed ?? null;
  const exportRows = async (fmt: "csv" | "json") => {
    try {
      const r = await apiGet<{ total: number; limit: number; rows: Record<string, unknown>[] }>({ op: "view", name: "ledgerExport", ...filters });
      if (r.total > r.limit) app.toast(`Exported the newest ${r.limit.toLocaleString()} of ${r.total.toLocaleString()} matching records. Narrow the filters for a complete export.`, "info");
      if (fmt === "csv") download("lendtrace_ledger.csv", toCsv(r.rows), "text/csv"); else download("lendtrace_ledger.json", JSON.stringify(r.rows, null, 1), "application/json");
    } catch (e) { app.toast("Export failed: " + (e as Error).message, "error"); }
  };
  const total = v.data?.total ?? 0; const size = v.data?.pageSize ?? 30; const pages = Math.max(1, Math.ceil(total / size));
  return <>
    <div className="filters">
      <input className="inp grow" placeholder="Search event ID, application, case, actor or text" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search ledger" />
      <Select ariaLabel="Event type" value={type} onChange={setType} options={[{ value: "", label: "All event types" }, ...TYPES.map((t) => ({ value: t, label: t.replace(/_/g, " ") }))]} />
      <Select ariaLabel="AI system" value={sys} onChange={setSys} options={[{ value: "", label: "All AI systems" }, ...AI_SYSTEMS.map((a) => ({ value: a.id, label: a.name }))]} />
      <Select ariaLabel="Department" value={dept} onChange={setDept} options={[{ value: "", label: "All departments" }, ...DEPARTMENTS.map((d) => ({ value: d, label: d }))]} />
      <Select ariaLabel="Provenance" value={prov} onChange={setProv} options={[{ value: "", label: "Any provenance" }, ...["source_system", "imported", "manually_attested", "simulated", "lendtrace_generated"].map((p) => ({ value: p, label: p.replace(/_/g, " ") }))]} />
      <Select ariaLabel="Risk flag" value={flag} onChange={setFlag} options={[{ value: "", label: "Any risk flag" }, ...["insufficient_documentation", "exceeds_authority", "delivery_evidence_missing", "income_mismatch", "possible_member_pii", "unapproved_ai_tool"].map((p) => ({ value: p, label: p.replace(/_/g, " ") }))]} />
      <Select ariaLabel="Source of the record" value={chain} onChange={setChain} options={[{ value: "", label: "Demo history and recorded actions" }, { value: "database", label: "Recorded actions only" }, { value: "demo", label: "Demo history only" }]} />
      {app.can("export_reports") && <><Btn icon="download" onClick={() => exportRows("csv")}>CSV</Btn>
      <Btn icon="download" onClick={() => exportRows("json")}>JSON</Btn></>}
    </div>
    {!v.data ? <ViewStatus v={v} what="ledger records" /> : <Card pad={false}>
      <Table rows={v.data.events} rowKey={(e) => e.id} onRow={(e) => setSelId(e.id)} initialSort={{ key: "seq", dir: -1 }} dense pageSize={size}
        cols={[
          { key: "seq", label: "Seq", sort: (e) => e.seq, render: (e) => <Mono>{e.id}</Mono> },
          { key: "at", label: "Occurred", sort: (e) => e.at, render: (e) => fmtDateTime(e.at) },
          { key: "type", label: "Event type", sort: (e) => e.type, render: (e) => <span className="row gap-xs">{e.type.replace(/_/g, " ")}{e.simulated && <SimTag />}</span> },
          { key: "loan", label: "Application / case", render: (e) => e.loanId ? <Mono>{e.loanId}</Mono> : e.caseId ? <Mono>{e.caseId}</Mono> : "—" },
          { key: "actor", label: "Actor", render: (e) => <Emp id={e.actor} /> },
          { key: "sys", label: "AI system", render: (e) => (e.systemId ? <span className="xs">{systemName(e.systemId)}{e.modelVersion ? ` v${e.modelVersion}` : ""}</span> : "—") },
          { key: "sum", label: "Summary", render: (e) => <span className="ell-2 sm">{e.summary}</span>, width: "34%" },
          { key: "prov", label: "Provenance", render: (e: AIEvent) => <span className="row gap-xs"><ChainBadge e={e} /><ProvBadge v={e.provenance} /></span> },
        ]} />
      <div className="row gap-s pad" style={{ justifyContent: "space-between" }}>
        <span className="muted sm">{total ? `${(pg * size + 1).toLocaleString()}–${Math.min(total, (pg + 1) * size).toLocaleString()} of ${total.toLocaleString()} records` : "No matching records"}{v.loading ? " • updating…" : ""}</span>
        <span className="row gap-xs"><Btn size="sm" disabled={pg === 0} onClick={() => setPg(pg - 1)}>Newer</Btn><span className="muted xs">Page {pg + 1} of {pages.toLocaleString()}</span><Btn size="sm" disabled={pg + 1 >= pages} onClick={() => setPg(pg + 1)}>Older</Btn></span>
      </div>
    </Card>}
    <Drawer open={!!selId} onClose={() => setSelId(null)} title={selId ?? ""} sub={sel ? sel.type.replace(/_/g, " ") : ""}>
      {!sel ? <ViewStatus v={detail} what="this record" /> : <>
        <EventDetail e={sel} ok={sel.ok} />
        {sel.loanId && <p><Btn size="sm" onClick={() => navigate(`/app/loans/${sel.loanId}`)}>Open application {sel.loanId}</Btn></p>}
        {(detail.data?.related.length ?? 0) > 0 && <><h4>Related records</h4>{detail.data!.related.map((r) => <button key={r.id} className="list-i btnlike" onClick={() => setSelId(r.id)}><Mono>{r.id}</Mono><span className="sm ell">{r.type.replace(/_/g, " ")} — {r.summary}</span></button>)}</>}
        <Callout tone="info">This record cannot be edited through the application. To correct it, append a correction from the application page; the original stays preserved and both are hash-chained.</Callout>
      </>}
    </Drawer>
  </>;
}

function Coverage() {
  const app = useApp();
  const bounds = rangeBounds(app.range);
  const v = useView<any>(app.inst, app.role, "coverage", { from: bounds.from });
  if (!v.data) return <ViewStatus v={v} what="audit coverage" />;
  const cov = v.data; const byType = cov.byType; const late = cov.late;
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
      <Table rows={cov.gaps as { loanId: string; type: string; product?: string; final?: string }[]} rowKey={(g) => g.loanId + g.type} onRow={(g) => navigate(`/app/loans/${g.loanId}`)} dense cols={[{ key: "l", label: "Application", render: (g) => <LoanLink id={g.loanId} /> }, { key: "t", label: "Missing event", render: (g) => g.type.replace(/_/g, " ") }, { key: "p", label: "Product", render: (g) => g.product }, { key: "d", label: "Decision", render: (g) => g.final }]} />
    </Card>
  </div>;
}

interface Verification { at: number; by: string; checked: number; failures: { id: string; seq: number; kind: string; loanId?: string }[]; ms: number; headHash: string; database?: { checked: number; ok: boolean; headSeq: number; headHash: string } }
function Integrity() {
  const app = useApp(); const [busy, setBusy] = useState(false);
  const v = useView<{ last: Verification | null }>(app.inst, app.role, "integrity");
  const run = async () => {
    setBusy(true);
    try { const r = await app.act("integrity.verify", {}); if (r) app.toast(r.failures ? `${r.failures} integrity failure(s) detected` : "All records verified", r.failures ? "error" : "ok"); }
    finally { setBusy(false); }
  };
  const r = v.data?.last;
  return <div className="stack">
    <Card title="Integrity verification" sub="Runs on the server over the records in Postgres. Two hash chains are checked: the seeded demo history, whose chain the application computes, and the database ledger, which holds recorded actions and connector events and whose chain Postgres computes." actions={app.can("verify_integrity") ? <Btn kind="primary" icon="hash" disabled={busy} onClick={run}>{busy ? "Verifying…" : "Run verification"}</Btn> : <Badge tone="slate">Read-only</Badge>}>
      {!v.data ? <ViewStatus v={v} what="the last verification" /> : r ? <>
        <KV cols={3} rows={[["Last run", fmtDateTime(r.at)], ["Run by", empName(r.by)], ["Failures", r.failures.length ? <Badge tone="red">{r.failures.length}</Badge> : <Badge tone="indigo">0</Badge>]]} />
        <div className="grid-2">
          <div><h4>Demo history</h4><KV rows={[["Records checked", fmtNum(r.checked)], ["Chain head", <Mono>{r.headHash.slice(0, 32)}…</Mono>], ["Duration", `${fmtNum(r.ms)} ms`]]} /></div>
          {r.database && <div><h4>Database ledger</h4><KV rows={[["Records checked", fmtNum(r.database.checked)], ["Chain head", <Mono>{r.database.headHash.slice(0, 32)}…</Mono>], ["Result", r.database.ok ? <Badge tone="indigo">Chain intact, actions match</Badge> : <Badge tone="red">Failed</Badge>]]} /></div>}
        </div></> : <p className="muted">Not run yet in this workspace. Each run is recorded in the ledger.</p>}
      {r && r.failures.length > 0 && <>
        {r.failures.some((f) => f.kind === "content_mismatch") && <Callout tone="danger" title="Altered records detected">The stored content of the records marked “content mismatch” no longer matches the hash computed at ingestion. This is what an out-of-band database edit looks like.</Callout>}
        {r.failures.some((f) => f.kind !== "content_mismatch") && <Callout tone="danger" title="Missing or reordered records detected">The chain does not link up, or the number of records differs from the number originally loaded. Records were removed, added or reordered.</Callout>}
        <table className="tbl"><thead><tr><th>Event</th><th>Seq</th><th>Failure</th><th>Application</th><th /></tr></thead><tbody>{r.failures.map((f) => <tr key={f.id + f.kind}><td><Mono>{f.id}</Mono></td><td>{f.seq || "—"}</td><td>{f.kind.replace(/_/g, " ")}</td><td>{f.loanId ? <LoanLink id={f.loanId} /> : "—"}</td><td>{f.kind !== "record_count_mismatch" && f.id.startsWith("EV-") && <Btn size="sm" onClick={() => navigate("/app/ledger", { event: f.id })}>Inspect</Btn>}</td></tr>)}</tbody></table>
      </>}
    </Card>
    <Card title="How it works — and what it is not">
      <ol className="steps">
        <li>Each event is serialized canonically (sorted keys) and hashed with SHA-256 together with the previous event's hash.</li>
        <li>Actions are appended to the database ledger. No runtime role can update or delete a record there, and triggers reject both. Corrections are new events that reference the original.</li>
        <li>Verification recomputes every hash. A content mismatch means a record changed after ingestion; a broken link means records were removed or reordered.</li>
      </ol>
      <Callout tone="warn" title="Prototype boundary">This is demonstrable tamper evidence, not immutable storage. Production would use write-once (WORM) object storage, periodic anchoring of chain heads with an external timestamping service, separate key custody and database-level controls. Use the Integrity Lab in Administration to simulate an out-of-band edit.</Callout>
    </Card>
  </div>;
}
