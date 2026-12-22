import { ApiKeysPanel } from "./apiKeys";
import { useState } from "react";
import { useView } from "../api";
import { ViewStatus } from "../view";
import { saveReport } from "./reportDownload";
import { useApp, useRoute, navigate, rangeBounds } from "../ctx";
import { PageHeader, Card, Table, Btn, Select, Badge, Stat, Callout, Mono, KV, Field, Tabs, Empty, download, Meter, cx } from "../components";
import { StatusBadge, Emp, LoanLink, OutcomeBadge, ClassBadge } from "../domain";
import { REPORTS, type ReportId } from "../../data/reportList";
import type { Filters } from "../../data/analytics";
import type { adminView, examItemView, examRoomView, integrationsView, readinessView, tamperDemo, WorkspaceInfo } from "../../data/workspaceViews";
import { BRANCHES, PRODUCTS, EMPLOYEES, ROLES, roleLabel, empName, POLICIES, systemName, AI_SYSTEMS, productLabel } from "../../data/reference";
import { permsFor, ALL_PERMS, PERM_LABELS } from "../../data/permissions";
import { STAGES, FINDING_LABEL } from "../../data/labels";
import { fmtDate, fmtDateTime, fmtNum, fmtPct, parseCsv, DEMO_NOW, DAY } from "../../lib/core";
import { FIELDS, EVENT_TYPES, SAMPLE_JSON, SCHEMA_VERSION } from "../../../shared/eventSchema.js";
import type { ActivityLog, RoleId, Thresholds as ThresholdValues } from "../../data/types";
import { EncompassPanel } from "./connector";
import { AccessPanel, ElevationGate } from "./access";
import { DocumentsPanel } from "./documents";
import { OperationsPanel } from "./operations";
import { AccessReviewsPanel, SignInActivityPanel } from "./accessreviews";
import { PasskeyPeople } from "./passkeys";
import { reportAccess } from "../../data/reportAccess";

// ---------------- Reports & examinations ----------------
export function ReportsPage() {
  const app = useApp(); const { query } = useRoute();
  const examiner = app.role === "external_examiner";
  const [tab, setTab] = useState(examiner ? "exam-room" : query.tab ?? "reports");
  return (
    <div className="page">
      <PageHeader title={examiner ? "Examination Evidence Room" : "Reports & Examinations"} sub={examiner ? "You can access only evidence the institution has explicitly shared for this examination." : "Generate board, management and examination reports from current data, filters and date range. Readiness scoring uses transparent criteria and is not a regulatory certification."} />
      {!examiner && <Tabs value={tab} onChange={setTab} tabs={[{ id: "reports", label: "Report center" }, { id: "readiness", label: "Examination readiness" }, { id: "exam-room", label: "Examination evidence room" }, { id: "history", label: "Report history" }, { id: "documents", label: "Documents" }]} />}
      {tab === "reports" && !examiner && <ReportCenter />}
      {tab === "readiness" && !examiner && <Readiness />}
      {tab === "exam-room" && <ExamRoom />}
      {(tab === "documents" || examiner) && <DocumentsPanel />}
      {tab === "history" && !examiner && <ReportHistory />}
    </div>
  );
}

function ReportHistory() {
  const app = useApp(); const v = useView<{ activity: ActivityLog[] }>(app.inst, app.role, "reportHistory");
  if (!v.data) return <ViewStatus v={v} what="report history" />;
  return <Card pad={false}><Table rows={v.data.activity} rowKey={(a) => a.id} dense cols={[{ key: "at", label: "When", render: (a) => fmtDateTime(a.at) }, { key: "u", label: "User", render: (a) => <Emp id={a.user} /> }, { key: "a", label: "Action", render: (a) => a.action }, { key: "t", label: "Target", render: (a) => a.target }, { key: "d", label: "Detail", render: (a) => a.detail ?? "" }]} empty={<Empty title="No reports generated in this workspace yet" />} /></Card>;
}

function ReportCenter() {
  const app = useApp(); const [f, setF] = useState<Filters>({}); const [busy, setBusy] = useState<string | null>(null);
  const bounds = { ...rangeBounds(app.range), ...f };
  const gen = async (id: ReportId, fmt: "pdf" | "csv") => {
    setBusy(id + fmt);
    const def = REPORTS.find((r) => r.id === id)!;
    try { await saveReport(app, id, { from: bounds.from, to: bounds.to, product: f.product, branch: f.branch }, fmt === "pdf" ? `LendTrace_${def.title.replace(/[^A-Za-z0-9]+/g, "_")}.pdf` : `LendTrace_${id}.csv`, fmt); }
    finally { setBusy(null); }
  };
  const restricted = (id: string) => app.can("export_reports") && !!reportAccess(app.role, id, []);
  return <>
    <div className="filters">
      <Select ariaLabel="Product" value={f.product ?? ""} onChange={(v) => setF({ ...f, product: v || undefined })} options={[{ value: "", label: "All products" }, ...PRODUCTS.map((p) => ({ value: p.id, label: p.label }))]} />
      <Select ariaLabel="Branch" value={f.branch ?? ""} onChange={(v) => setF({ ...f, branch: v || undefined })} options={[{ value: "", label: "All branches" }, ...BRANCHES.map((b) => ({ value: b.id, label: b.name }))]} />
      <span className="muted sm">Date range follows the global selector ({app.range}).</span>
    </div>
    {!app.can("export_reports") && <Callout tone="info">Your role cannot export reports.</Callout>}
    <div className="report-grid">{REPORTS.map((r) => <Card key={r.id} title={r.title} sub={r.desc}>
      <div className="row gap-s">{restricted(r.id) ? <Badge tone="slate" title={r.id === "fair_lending" ? "This report is built from loan-level monitoring data. Use the Fair Lending page for aggregates." : undefined}>Restricted for your role</Badge> : <><Btn kind="primary" size="sm" icon="download" disabled={!app.can("export_reports") || !!busy} onClick={() => gen(r.id, "pdf")}>{busy === r.id + "pdf" ? "Generating…" : "PDF"}</Btn><Btn size="sm" icon="download" disabled={!app.can("export_reports") || !!busy} onClick={() => gen(r.id, "csv")}>CSV</Btn></>}</div>
    </Card>)}</div>
  </>;
}

function Readiness() {
  const app = useApp();
  const v = useView<ReturnType<typeof readinessView>>(app.inst, app.role, "readiness");
  const r = v.data;
  if (!r) return <ViewStatus v={v} what="examination readiness" />;
  return <div className="stack">
    <div className="grid-2">
      <Card title="Internal readiness indicator" sub="Weighted sum of documented criteria — not a regulatory rating or compliance certification">
        <div className="score"><div className="score-v">{r.total.toFixed(0)}<span>/ {r.max}</span></div><Meter value={r.total} max={r.max} tone={r.total / r.max > 0.8 ? "var(--indigo)" : "var(--amber)"} /></div>
        <p className="muted xs">The integrity criterion uses the last verification recorded in the ledger.</p>
      </Card>
      <Card title="Evidence snapshot"><KV rows={[["Applications on record", fmtNum(r.counts.loans)], ["Ledger records", fmtNum(r.counts.events)], ["Audit coverage", fmtPct(r.coverage, 2)], ["AI systems inventoried", r.counts.aiSystems], ["Effective policies", r.counts.effectivePolicies], ["Open complaints / incidents", `${r.counts.openComplaints} / ${r.counts.openIncidents}`]]} /></Card>
    </div>
    <Card title="Criteria" pad={false}><table className="tbl"><thead><tr><th>Criterion</th><th style={{ textAlign: "right" }}>Weight</th><th>Current result</th><th>Score</th><th /></tr></thead><tbody>{r.crit.map((c) => <tr key={c.id}><td>{c.label}</td><td style={{ textAlign: "right" }}>{c.weight}</td><td>{c.value}</td><td><Badge tone={c.score === 1 ? "indigo" : c.score > 0 ? "amber" : "red"}>{c.score === 1 ? "Met" : c.score > 0 ? "Partial" : "Not met"}</Badge> <span className="xs muted">{(c.weight * c.score).toFixed(1)} pts</span></td><td><Btn size="sm" kind="ghost" onClick={() => navigate(c.route.split("?")[0], Object.fromEntries(new URLSearchParams(c.route.split("?")[1] || "")))}>Open</Btn></td></tr>)}</tbody></table></Card>
    <div className="grid-2">
      <Card title="Missing evidence"><ul className="remind">{r.gaps.map((g) => <li key={g.loanId + g.type}><Badge tone="red">Missing</Badge><a href={`#/app/loans/${g.loanId}`}>{g.loanId}</a> — {g.type.replace(/_/g, " ")}</li>)}</ul>{r.gapCount > 8 && <a className="sm" href="#/app/ledger?view=coverage">+{r.gapCount - 8} more</a>}</Card>
      <Card title="Unresolved findings">{r.unresolved.length ? <ul className="remind">{r.unresolved.map((f) => <li key={f.id}><ClassBadge v={f.classification} /><a href={`#/app/complaints/${f.complaintId}`}>{f.complaintId}</a> {f.summary}…</li>)}</ul> : <p className="muted sm">None.</p>}</Card>
      <Card title="Incomplete approvals"><ul className="remind">{r.pendingPolicies.map((p) => <li key={p.id}><StatusBadge v={p.status} /><a href={`#/app/policies?id=${p.policyId}`}>{p.id}</a> {p.changeSummary}</li>)}{r.pendingSystems.map((a) => <li key={a.id}><StatusBadge v={a.status} /><a href={`#/app/inventory?id=${a.id}`}>{a.name}</a></li>)}</ul></Card>
      <Card title="Expired or missing documentation"><ul className="remind">{r.expiredDocs.map((d) => <li key={d.id}><StatusBadge v={d.status} /><a href={`#/app/vendors?id=${d.vendorId}`}>{d.vendor}</a> — {d.name}</li>)}</ul></Card>
    </div>
  </div>;
}

function ExamRoom() {
  const app = useApp(); const examiner = app.role === "external_examiner";
  const v = useView<ReturnType<typeof examRoomView>>(app.inst, app.role, "examRoom");
  const pkgs = v.data?.packages ?? [];
  const [picked, setOpen] = useState<string | null>(null);
  const open = picked && pkgs.some((p) => p.id === picked) ? picked : pkgs[0]?.id ?? null;
  const [name, setName] = useState(""); const [items, setItems] = useState("LN-DEMO-1004");
  const pk = pkgs.find((p) => p.id === open);
  if (!v.data) return <ViewStatus v={v} what="examination packages" />;
  return <div className="stack">
    <Callout tone="info" title="Scoped access">{examiner ? "Only packages shared with you are visible. Other applications, monitoring data and administrative functions are not accessible to the examiner role." : "Packages are visible to the external examiner role only when shared. Sharing and withdrawal are logged in the ledger."}</Callout>
    <div className="pol-layout">
      <nav className="pol-list">{pkgs.map((p) => <button key={p.id} className={p.id === open ? "on" : ""} onClick={() => setOpen(p.id)}><strong>{p.name}</strong><span className="xs muted">{p.id} • {p.items.length} items • {fmtDate(p.createdAt)}</span>{p.sharedWithExaminer ? <Badge tone="indigo">Shared</Badge> : <Badge tone="slate">Not shared</Badge>}</button>)}{!pkgs.length && <Empty title="No packages shared" />}</nav>
      <div className="stack">
        {pk && <Card title={pk.name} sub={`${pk.note} • prepared by ${empName(pk.createdBy)}`} actions={<>{app.can("share_exam") && <Btn onClick={() => void app.act("exam.share", { id: pk.id, shared: !pk.sharedWithExaminer }, pk.sharedWithExaminer ? "Withdrawn from examiner" : "Shared with examiner")}>{pk.sharedWithExaminer ? "Withdraw" : "Share with examiner"}</Btn>}{app.can("export_reports") && <Btn icon="download" onClick={() => void saveReport(app, "exam", {}, "LendTrace_Examination_Package.pdf")}>Package summary PDF</Btn>}</>}>
          {pk.items.map((it) => <ExamItem key={pk.id + it.kind + it.id} kind={it.kind} id={it.id} title={it.title} />)}
        </Card>}
        {app.can("share_exam") && <Card title="Assemble a new package"><Field label="Package name"><input className="inp" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Adverse action sample — Q2 2026" /></Field><Field label="Application IDs (comma-separated)"><input className="inp mono" value={items} onChange={(e) => setItems(e.target.value)} /></Field><Btn kind="primary" onClick={async () => { const r = await app.act("exam.create", { name, items: items.split(",").map((x) => x.trim()).filter(Boolean).map((id) => ({ kind: "loan", id })) }, "Package created (not shared)"); if (r) { setOpen(r.id); setName(""); } }}>Create package</Btn></Card>}
      </div>
    </div>
  </div>;
}
function ExamItem({ kind, id, title }: { kind: string; id: string; title: string }) {
  const app = useApp(); const [o, setO] = useState(false);
  const v = useView<NonNullable<ReturnType<typeof examItemView>>>(app.inst, app.role, o && kind !== "report" ? "examItem" : null, { kind, id });
  let body: React.ReactNode = null; const d = v.data;
  if (kind === "report") body = <Btn size="sm" icon="download" onClick={() => void saveReport(app, id as ReportId, {}, `LendTrace_${id}.pdf`)}>Download</Btn>;
  else if (!d) body = <ViewStatus v={v} what="this item" />;
  else if (d.kind === "loan") body = <><p className="sm">{d.summary}</p>{d.sections!.map((sec) => <div key={sec.title}><h4>{sec.title}</h4><ul className="plain-list sm">{sec.items.map((t, k) => <li key={k}>{t}</li>)}</ul></div>)}</>;
  else if (d.kind === "complaint") body = <><p className="sm">{d.allegation}</p><p className="sm">Stage {d.stage}/9 — {STAGES[d.stage! - 1]}</p>{d.findings!.map((f) => <p key={f.id} className="sm"><ClassBadge v={f.classification} /> {f.summary}</p>)}</>;
  else if (d.kind === "policy") { const p = d.version!; body = <KV rows={[["Policy", d.name], ["Effective", `${fmtDate(p.effectiveFrom)} – ${fmtDate(p.effectiveTo)}`], ["Rules", Object.entries(p.rules).map(([k, x]) => `${k}: ${x}`).join("; ")], ["Approved by", p.approvedBy]]} />; }
  else if (d.kind === "system") { const a = d.system!; body = <KV rows={[["Purpose", a.purpose], ["Risk", a.risk], ["Status", a.status], ["Approved uses", a.approvedUses.join("; ")], ["Prohibited uses", a.prohibitedUses.join("; ")], ["Oversight", a.oversight]]} />; }
  return <div className="exam-item"><button className="exam-h" onClick={() => setO(!o)} aria-expanded={o}><Badge tone="slate">{kind}</Badge><strong>{title}</strong></button>{o && <div className="exam-b">{body}</div>}</div>;
}

// ---------------- Integrations ----------------
export function IntegrationsPage() {
  const app = useApp(); const { query } = useRoute();
  const [tab, setTab] = useState(query.tab ?? "connections");
  return <div className="page">
    <PageHeader title="Integration Center" sub="How LendTrace receives evidence from external systems. All connectors in this demo are simulated; LendTrace cannot observe activity in systems that are not connected." />
    <Callout tone="sim" title="Simulated integrations">No real financial institution, loan origination system or AI provider is connected. Simulated feeds, file imports and the sample API demonstrate the ingestion architecture with synthetic data.</Callout>
    <Tabs value={tab} onChange={setTab} tabs={[{ id: "connections", label: "Connections & health" }, { id: "simulator", label: "AI activity simulator" }, { id: "import", label: "CSV / JSON import" }, { id: "api", label: "Ingestion API" }, { id: "encompass", label: "Encompass connector (server)" }, { id: "history", label: "Ingestion history" }]} />
    {tab === "connections" && <Connections />}
    {tab === "simulator" && <Simulator />}
    {tab === "import" && <Importer />}
    {tab === "api" && <ApiDocs />}
    {tab === "encompass" && <EncompassPanel />}
    {tab === "history" && <ImportHistory />}
  </div>;
}

const useIntegrations = () => { const app = useApp(); return useView<ReturnType<typeof integrationsView>>(app.inst, app.role, "integrations"); };

function ImportHistory() {
  const v = useIntegrations();
  if (!v.data) return <ViewStatus v={v} what="ingestion history" />;
  return <Card pad={false}><Table rows={v.data.importBatches} rowKey={(b) => b.id} dense cols={[{ key: "id", label: "Batch", render: (b) => <Mono>{b.id}</Mono> }, { key: "at", label: "When", render: (b) => fmtDateTime(b.at) }, { key: "by", label: "By", render: (b) => <Emp id={b.by} /> }, { key: "f", label: "Format", render: (b) => b.format.toUpperCase() }, { key: "n", label: "File", render: (b) => b.fileName }, { key: "r", label: "Received", align: "right", render: (b) => b.received }, { key: "a", label: "Accepted", align: "right", render: (b) => b.accepted }, { key: "x", label: "Rejected", align: "right", render: (b) => b.rejected }, { key: "d", label: "Duplicates", align: "right", render: (b) => b.duplicates }]} /></Card>;
}

function Connections() {
  const v = useIntegrations();
  if (!v.data) return <ViewStatus v={v} what="connections" />;
  return <div className="int-grid">{v.data.integrations.map((i) => <Card key={i.id} title={i.name} sub={i.kind} actions={<StatusBadge v={i.status} />}>
    <p className="sm muted">{i.description}</p>
    <KV cols={2} rows={[["Mode", <Badge tone={i.mode === "simulated" ? "violet" : i.mode === "planned" ? "slate" : "blue"}>{i.mode}</Badge>], ["Last event", fmtDateTime(i.lastEventAt)], ["Events (24h)", fmtNum(i.eventsToday)], [i.mode === "simulated" ? "p95 latency (simulated)" : "p95 latency", i.latencyP95s ? `${i.latencyP95s} s` : "—"], ["Errors (24h)", i.errors24h]]} />
  </Card>)}</div>;
}

const SCN: { id: string; label: string; desc: string; params?: string[] }[] = [
  { id: "ai_approve", label: "AI recommends loan approval", desc: "Creates an application, AI approval, policy evaluation and automated approval.", params: ["product", "branch"] },
  { id: "ai_decline", label: "AI recommends loan denial", desc: "Creates an application awaiting documented human review.", params: ["product", "branch"] },
  { id: "human_override", label: "Human overrides an AI recommendation", desc: "AI approve → human decline; choose weak or documented justification.", params: ["product", "branch", "weak"] },
  { id: "policy_exception", label: "Human approves a policy exception", desc: "Outside-policy application approved by a lending manager with compensating factors.", params: ["product", "branch"] },
  { id: "missing_info", label: "AI output contains missing information", desc: "Model output lacks reason codes and income fields; raises a model-risk alert.", params: ["product"] },
  { id: "aa_mismatch", label: "Adverse action notice contains a mismatch", desc: "Decision reason DTI; notice cites insufficient credit history.", params: ["product"] },
  { id: "model_version", label: "A model version changes", desc: "Vendor webhook reports an unregistered UnderwriteIQ v2.6; one application scored by it." },
  { id: "fairness_disparity", label: "A potential fairness disparity is detected", desc: "Monitoring job emits a fair lending review signal." },
  { id: "missing_event", label: "An expected audit event is missing", desc: "Final decision arrives without the model execution record." },
  { id: "unauthorized_ai", label: "Unauthorized AI activity alert (security integration)", desc: "Simulated DLP feed reports member data entered into an unregistered AI tool." },
];
function Simulator() {
  const app = useApp(); const v = useIntegrations();
  const [p, setP] = useState({ product: "personal", branch: "downtown", weak: "true" });
  const [log, setLog] = useState<{ at: number; text: string; created: string[] }[]>([]);
  const kpi = v.data?.counts;
  if (!app.can("run_simulator")) return <Callout tone="info">Your role cannot run the simulator. Switch to compliance officer, risk manager or system administrator.</Callout>;
  return <div className="stack">
    <div className="kpis kpis-3"><Stat label="Ledger records" value={fmtNum(kpi?.events)} /><Stat label="Applications" value={fmtNum(kpi?.loans)} /><Stat label="Open alerts" value={fmtNum(kpi?.openAlerts)} /></div>
    <Card title="Parameters"><div className="grid-3"><Field label="Product"><Select value={p.product} onChange={(v) => setP({ ...p, product: v })} options={PRODUCTS.map((x) => ({ value: x.id, label: x.label }))} /></Field><Field label="Branch"><Select value={p.branch} onChange={(v) => setP({ ...p, branch: v })} options={BRANCHES.map((b) => ({ value: b.id, label: b.name }))} /></Field><Field label="Override justification"><Select value={p.weak} onChange={(v) => setP({ ...p, weak: v })} options={[{ value: "true", label: "Weak / insufficient" }, { value: "false", label: "Documented" }]} /></Field></div></Card>
    <div className="sim-grid">{SCN.map((sc) => <div key={sc.id} className="sim-card"><strong>{sc.label}</strong><p className="sm muted">{sc.desc}</p><Btn size="sm" kind="primary" icon="play" onClick={async () => { const r = await app.act("simulator.run", { scenario: sc.id, product: p.product, branch: p.branch, weak: p.weak === "true" }, "Simulated events generated and propagated"); if (r) setLog([{ at: Date.now(), text: r.summary, created: r.created ?? [] }, ...log]); }}>Generate</Btn></div>)}</div>
    {log.length > 0 && <Card title="Generated in this session">{log.map((x, i) => <div key={i} className="list-i"><span className="xs muted">{fmtDateTime(x.at)}</span><span className="sm">{x.text}</span>{x.created.map((id) => <LoanLink key={id} id={id} />)}</div>)}<p className="xs muted">Events are labeled “simulated”, stored in the database ledger, and reflected in dashboard metrics, loan timelines and alerts for everyone in this workspace until the nightly reset.</p></Card>}
  </div>;
}

function Importer() {
  const app = useApp(); const [busy, setBusy] = useState(false);
  const [fmt, setFmt] = useState<"json" | "csv">("json"); const [text, setText] = useState(""); const [fileName, setFileName] = useState("pasted");
  const [res, setRes] = useState<null | { rows: any[]; ok: number; duplicates: number; errors: { row: number; field: string; message: string }[]; received: number }>(null);
  // Rows are parsed here; the server checks every one against the event schema and the ledger, now and again on import.
  const none = { rows: [], ok: 0, duplicates: 0, errors: [], received: 0 };
  const validate = async () => {
    let rows: any[] = [];
    try {
      if (fmt === "json") { const j = JSON.parse(text); rows = Array.isArray(j) ? j : [j]; }
      else { const t = parseCsv(text); const h = t[0].map((x) => x.trim()); rows = t.slice(1).map((r) => Object.fromEntries(h.map((k, i) => [k, r[i]]))); }
    } catch (e) { setRes({ ...none, errors: [{ row: 0, field: "file", message: "Could not parse " + fmt.toUpperCase() + ": " + (e as Error).message }] }); return; }
    if (rows.length > 200) { setRes({ ...none, received: rows.length, errors: [{ row: 0, field: "file", message: "At most 200 rows per import. Split the file." }] }); return; }
    setBusy(true);
    try {
      const r = await app.check("import.batch", { format: fmt, fileName: fileName.slice(0, 120), rows });
      if (r) setRes({ rows, ok: r.events.length, duplicates: r.events.filter((x: any) => x._duplicate).length, errors: r.errors, received: r.received });
    } finally { setBusy(false); }
  };
  const sampleCsv = "eventId,eventType,occurredAt,sourceSystem,sourceRecordId,actor,actorRole,department,loanId,systemId,modelVersion,recommendation,finalDecision,reasonCodes,confidence,confidenceDefinition,policyVersion,summary\nCSV-1001,human_review,2026-11-30T19:10:00Z,LOS (simulated),HR-CSV-1001,EMP-109,underwriter,Consumer Lending,LN-DEMO-1004,,,,,,,,POL-CL-3.2,Backfilled review note (sample)\nCSV-1002,final_decision,2026-11-30T19:15:00Z,LOS (simulated),FD-CSV-1002,EMP-109,underwriter,Consumer Lending,LN-UNKNOWN-1,,,,approved,,,,,Bad loan reference (sample)\nCSV-1003,ai_model_execution,2026-11-30T19:20:00Z,UnderwriteIQ API (simulated),EXE-CSV-1003,UnderwriteIQ,ai_system,Consumer Lending,LN-DEMO-1003,AIS-001,2.5,decline,,R10;R05,0.71,,,Confidence without definition (sample)\n";
  if (!app.can("import_data")) return <Callout tone="info">Imports require the system administrator role.</Callout>;
  return <div className="stack">
    <Card title="Import events" sub={`Schema ${SCHEMA_VERSION}. Rows are validated, duplicates detected against the ledger, and accepted rows appended with provenance “imported”.`} actions={<><Btn size="sm" kind="ghost" onClick={() => { setFmt("json"); setText(JSON.stringify(SAMPLE_JSON, null, 2)); setFileName("sample_events.json"); setRes(null); }}>Load JSON sample</Btn><Btn size="sm" kind="ghost" onClick={() => { setFmt("csv"); setText(sampleCsv); setFileName("sample_events.csv"); setRes(null); }}>Load CSV sample</Btn></>}>
      <div className="row gap-s wrap mb"><Select ariaLabel="Format" value={fmt} onChange={(v) => setFmt(v as any)} options={[{ value: "json", label: "JSON" }, { value: "csv", label: "CSV" }]} /><label className="btn btn-secondary btn-sm">Choose file<input type="file" accept=".json,.csv,.txt" hidden onChange={async (e) => { const f = e.target.files?.[0]; if (!f) return; setFileName(f.name); setFmt(f.name.endsWith(".csv") ? "csv" : "json"); setText(await f.text()); setRes(null); }} /></label><span className="xs muted">{fileName}</span></div>
      <textarea className="inp mono" rows={10} value={text} onChange={(e) => { setText(e.target.value); setRes(null); }} placeholder="Paste JSON array or CSV with header row" aria-label="Import content" />
      <div className="row gap-s"><Btn onClick={validate} disabled={!text.trim() || busy}>{busy ? "Checking…" : "Validate"}</Btn>{res && res.ok > 0 && <Btn kind="primary" onClick={async () => { const r = await app.act("import.batch", { format: fmt, fileName: fileName.slice(0, 120), rows: res.rows }); if (r) { app.toast(`${r.batch.accepted} accepted, ${r.batch.duplicates} duplicate(s), ${r.batch.rejected} rejected`); setRes(null); setText(""); } }} disabled={busy}>Import {res.ok} valid row(s)</Btn>}</div>
    </Card>
    {res && <Card title="Validation result" sub={`${res.received} received • ${res.ok} valid${res.duplicates ? ` (${res.duplicates} already in the ledger)` : ""} • ${new Set(res.errors.map((e) => e.row)).size} rejected`}>
      {res.errors.length ? <table className="tbl tbl-dense"><thead><tr><th>Row</th><th>Field</th><th>Error</th></tr></thead><tbody>{res.errors.map((e, i) => <tr key={i}><td>{e.row}</td><td><Mono>{e.field}</Mono></td><td>{e.message}</td></tr>)}</tbody></table> : <p className="sm">All rows valid. Rows already in the ledger are skipped on import.</p>}
    </Card>}
    <Card title="Schema"><table className="tbl tbl-dense"><thead><tr><th>Field</th><th>Required</th><th>Type</th><th>Notes</th></tr></thead><tbody>{FIELDS.map((f: any) => <tr key={f.name}><td><Mono>{f.name}</Mono></td><td>{f.required ? "Yes" : ""}</td><td>{f.type}</td><td className="sm">{f.note}</td></tr>)}</tbody></table><p className="xs muted">Event types: {EVENT_TYPES.join(", ")}.</p></Card>
  </div>;
}

function ApiDocs() {
  const app = useApp(); const [out, setOut] = useState<string>(""); const [busy, setBusy] = useState(false);
  const origin = typeof location !== "undefined" ? location.origin : "https://<deployment>";
  const sample = JSON.stringify({ events: [SAMPLE_JSON[0], SAMPLE_JSON[2]] }, null, 2);
  const call = async () => {
    setBusy(true); setOut("");
    try { const r = await fetch("/api/ingest", { method: "POST", headers: { "content-type": "application/json", "x-lt-request": "1" }, body: sample }); setOut(`HTTP ${r.status}\n` + JSON.stringify(await r.json(), null, 2)); }
    catch (e) { setOut("Request failed: " + (e as Error).message + "\n(The API runs on the deployed Vercel site; it is not available in a static preview.)"); }
    finally { setBusy(false); }
  };
  return <div className="stack">
    <Callout title="Public API">The versioned API (/v1) covers ingestion, reading events, chain verification, evidence packages and key rotation. <a href="#/docs/api">Open the API reference</a>. The endpoint below keeps working.</Callout>
    <Card title="POST /api/ingest" sub="Serverless endpoint (Vercel function). Authenticated with a per-tenant API key; accepted events are appended to the tenant's hash-chained ledger in Postgres through a least-privilege database role, with row-level security.">
      <Callout tone="sim">With an API key, events are stored (synthetic data only). The button below uses the demo path instead: your session's role is checked, and the sample is validated and hashed but not stored, so no API key ever sits in this page. System administrators may import; other roles get a 403. Keys are created by an operator in the database and only their SHA-256 hash is kept.</Callout>
      <pre className="code">{`curl -X POST ${origin}/api/ingest \\
  -H "content-type: application/json" \\
  -H "authorization: Bearer lt_<prefix>_<secret>" \\
  -d '${JSON.stringify({ events: [SAMPLE_JSON[0]] })}'`}</pre>
      <div className="row gap-s wrap"><Btn kind="primary" disabled={busy} onClick={() => call()}>{app.can("import_data") ? "Send sample" : `Send sample as ${roleLabel(app.role).toLowerCase()} (expect 403)`}</Btn><Btn kind="ghost" onClick={async () => { try { const r = await fetch("/api/health"); setOut(`HTTP ${r.status}\n` + JSON.stringify(await r.json(), null, 2)); } catch (e) { setOut(String(e)); } }}>GET /api/health</Btn><Btn kind="ghost" onClick={async () => { try { const r = await fetch("/api/schema"); setOut(`HTTP ${r.status}\n` + JSON.stringify(await r.json(), null, 2).slice(0, 3000)); } catch (e) { setOut(String(e)); } }}>GET /api/schema</Btn></div>
      {out && <pre className="code">{out}</pre>}
    </Card>
    <Card title="Webhook pattern (implemented for Encompass, mock mode)"><ol className="steps sm"><li>Encompass posts a signed notification (Elli-Signature, HMAC-SHA256) to /api/encompass/webhook.</li><li>The signature, timestamp, schema and instance are checked; the event id makes delivery idempotent; the receipt is stored and a job queued, and the endpoint answers 202 immediately.</li><li>A worker fetches the authoritative loan data from the Encompass API (allowlisted host only), maps it to LendTrace events and appends them to the tenant's hash-chained ledger. Failures retry with backoff, then go to a dead-letter table.</li><li>A reconciliation job compares Encompass's event history with what was received and backfills gaps. See the Encompass connector (server) tab.</li></ol></Card>
  </div>;
}

// ---------------- Administration ----------------
type AdminData = ReturnType<typeof adminView>;
export function AdminPage() {
  const app = useApp(); const { query } = useRoute();
  const [tab, setTab] = useState(query.tab ?? "users");
  const v = useView<AdminData>(app.inst, app.role, "admin"); const d = v.data;
  const needs = ["activity", "thresholds", "integrity", "data"].includes(tab);
  return <div className="page">
    <PageHeader title="Administration & Settings" sub="People and their access, permissions, activity, monitoring and demo controls. Synthetic people and data." />
    <Tabs value={tab} onChange={setTab} tabs={[
      { id: "users", label: "Users & roles" }, { id: "perms", label: "Permission matrix" }, { id: "access", label: "Admin access & sessions" }, { id: "passkeys", label: "Passkey sign-in" }, { id: "access-reviews", label: "Access reviews" }, { id: "sign-ins", label: "Sign-in activity" },
      { id: "api-keys", label: "API keys" },
      { id: "activity", label: "Activity log", count: d?.activityCount }, { id: "operations", label: "Operations" }, { id: "thresholds", label: "Thresholds" }, { id: "integrity", label: "Integrity lab" }, { id: "data", label: "Data, retention & demo" }, { id: "security", label: "Security" }]} />
    {needs && !d && <ViewStatus v={v} what="administration data" />}
    {tab === "users" && <Card pad={false}><Table rows={EMPLOYEES} rowKey={(e) => e.id} pageSize={30} dense cols={[{ key: "id", label: "ID", render: (e) => <Mono>{e.id}</Mono> }, { key: "n", label: "Name", render: (e) => e.name, sort: (e) => e.name }, { key: "t", label: "Title", render: (e) => e.title }, { key: "r", label: "Role", render: (e) => roleLabel(e.role), sort: (e) => e.role }, { key: "d", label: "Department", render: (e) => e.department }, { key: "b", label: "Branch", render: (e) => e.branch }, { key: "l", label: "Approval authority", align: "right", render: (e) => (e.approvalLimit ? "$" + e.approvalLimit.toLocaleString() : "—") }, { key: "s", label: "Status", render: () => <Badge tone="slate">Synthetic user</Badge> }]} /></Card>}
    {tab === "perms" && <Card title="Role-based permissions" sub="Enforced on the server for every action and every view; hidden controls in the page are a convenience, not the control." pad={false}><div className="tbl-scroll"><table className="tbl tbl-dense matrix"><thead><tr><th>Permission</th>{ROLES.map((r) => <th key={r.id} title={r.blurb}>{r.label}</th>)}</tr></thead><tbody>{ALL_PERMS.map((p) => <tr key={p}><td>{PERM_LABELS[p]}</td>{ROLES.map((r) => <td key={r.id} className="c">{permsFor(r.id as RoleId).includes(p) ? "●" : ""}</td>)}</tr>)}</tbody></table></div></Card>}
    {tab === "activity" && d && <Card pad={false}><Table rows={d.activity} rowKey={(a) => a.id} dense pageSize={30} cols={[{ key: "at", label: "When", render: (a) => fmtDateTime(a.at), sort: (a) => a.at }, { key: "u", label: "User", render: (a) => <Emp id={a.user} /> }, { key: "r", label: "Role", render: (a) => roleLabel(a.role) }, { key: "a", label: "Action", render: (a) => a.action }, { key: "t", label: "Target", render: (a) => <Mono>{a.target}</Mono> }, { key: "d", label: "Detail", render: (a) => <span className="sm">{a.detail}</span> }]} /></Card>}
    {tab === "thresholds" && d && <Thresholds t={d.thresholds} />}
    {tab === "integrity" && d && <IntegrityLab d={d} />}
    {tab === "data" && d && <DataPanel d={d} />}
    {tab === "passkeys" && <PasskeyPeople />}
    {tab === "api-keys" && <ApiKeysPanel />}
    {tab === "access" && <AccessPanel />}
    {tab === "security" && <Security />}
    {tab === "access-reviews" && <AccessReviewsPanel />}
    {tab === "sign-ins" && <SignInActivityPanel />}
    {tab === "operations" && <OperationsPanel />}
  </div>;
}
function Thresholds({ t }: { t: ThresholdValues }) {
  const app = useApp();
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(Object.entries(t).map(([k, x]) => [k, String(x)])));
  const labels: Record<string, string> = { airReview: "Approval-rate ratio review threshold", ppReview: "Absolute difference review threshold (proportion)", minSample: "Small-sample threshold (n)", pValue: "Significance level (p)", overrideRateMultiple: "Reviewer override outlier multiple (× peer median)", psiAlert: "PSI alert level", approvalShiftPp: "Model approval-rate shift alert (proportion)", overrideRateAlert: "Model override-rate alert (proportion)", aaNoticeDays: "Adverse action notice timing rule (days, institution-validated)" };
  return <Card title="Monitoring thresholds" sub="Configurable review triggers. Changing them changes which signals are raised — it never changes historical records." actions={app.can("manage_settings") ? <ElevationGate><Btn kind="primary" onClick={() => void app.act("settings.thresholds", Object.fromEntries(Object.entries(v).filter(([k, x]) => x.trim() !== "" && +x !== (t as any)[k]).map(([k, x]) => [k, Number(x)])), "Thresholds updated and logged")}>Save</Btn></ElevationGate> : <Badge tone="slate">Read-only</Badge>}>
    <div className="grid-3">{Object.keys(t).map((k) => <Field key={k} label={labels[k] ?? k}><input className="inp" value={v[k]} disabled={!app.can("manage_settings")} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></Field>)}</div>
  </Card>;
}
function IntegrityLab({ d }: { d: AdminData }) {
  const app = useApp(); const v = d.last; const [demo, setDemo] = useState<ReturnType<typeof tamperDemo> | null>(null); const [busy, setBusy] = useState(false);
  const simulate = async () => { setBusy(true); try { setDemo(await app.fetchView("tamperDemo")); } catch (e) { app.toast("Simulation failed: " + (e as Error).message, "error"); } finally { setBusy(false); } };
  return <div className="stack">
    <Callout tone="warn" title="Integrity lab (demonstration)">Shows what happens when someone edits a record directly in the database, bypassing LendTrace. The simulation works on a copy of one record that only you see: stored evidence is never altered, for this or any other visitor.</Callout>
    <div className="grid-2">
      <Card title="1. Tamper with a copy of a record"><p className="sm">Flips the final decision on a copy of a recent ledger record and recomputes its hash.</p>{app.can("tamper_demo") ? <Btn kind="danger" disabled={busy} onClick={simulate}>Simulate out-of-band edit</Btn> : <Badge tone="slate">System administrator only</Badge>}
        {demo && <KV rows={[["Record", <><Mono>{demo.eventId}</Mono> {demo.loanId && <LoanLink id={demo.loanId} />}</>], ["Change", <span>{demo.field}: {demo.before} → <strong>{demo.after}</strong></span>], ["Hash stored with the record", <Mono>{demo.storedHash.slice(0, 32)}…</Mono>], ["Hash of the edited copy", <Mono>{demo.recomputedHash.slice(0, 32)}…</Mono>], ["Result", demo.detected ? <Badge tone="red">Edit detected: hashes differ</Badge> : <Badge tone="amber">Not detected</Badge>]]} />}
        <p className="xs muted mt">Records altered on purpose in the seeded history: {d.tamperedIds.map((id) => <span key={id} className="mr"><Mono>{id}</Mono></span>)}</p></Card>
      <Card title="2. Verify the stored chains">{app.can("verify_integrity") ? <Btn kind="primary" icon="hash" onClick={() => void app.act("integrity.verify", {}, "Verification finished and recorded")}>Run verification</Btn> : <Badge tone="slate">Not permitted</Badge>}{v && <p className="sm mt">Last run {fmtDateTime(v.at)} by <Emp id={v.by} />: {fmtNum(v.checked + (v.database?.checked ?? 0))} records, <strong>{v.failures.length} failure(s)</strong>. <a href="#/app/ledger?view=integrity">View details</a></p>}</Card>
    </div>
  </div>;
}
function DataPanel({ d }: { d: AdminData }) {
  const ws: WorkspaceInfo = d.workspace; const holds = d.holds;
  return <div className="stack">
    <div className="grid-2">
      <Card title="Where the data lives"><KV rows={[["Seeded dataset", "Deterministic synthetic records in Postgres, read-only at runtime"], ["Recorded actions", `${fmtNum(ws.actions)} in this workspace, stored in Postgres and hash-chained into the database ledger`], ["Scope", "Per institution, shared by everyone who uses this demo"], ["Workspace", `Run ${ws.epoch}${ws.startedAt ? `, started ${fmtDateTime(Date.parse(ws.startedAt))}` : ""}`]]} /></Card>
      <Card title="Nightly reset" sub="The shared demo workspace starts clean once a day."><p className="sm">A reset starts a new workspace run: pages show the seeded dataset again. Actions recorded earlier are not deleted. They stay in the append-only ledger and still pass verification; the app only stops showing them. There is no reset button, because one visitor could otherwise clear what others are working on.</p></Card>
    </div>
    <Card title="Retention schedules (configurable, illustrative)"><table className="tbl tbl-dense"><thead><tr><th>Record type</th><th>Retention</th><th>Basis (illustrative)</th><th>Deletion</th></tr></thead><tbody>
      <tr><td>Consumer credit application & decision records</td><td>25 months minimum</td><td><a href="https://www.consumerfinance.gov/rules-policy/regulations/1002/12/" target="_blank" rel="noreferrer">Reg B §1002.12</a> — institution to validate, incl. extended periods</td><td>Authorized deletion workflow (planned); suspended under legal hold</td></tr>
      <tr><td>Mortgage / HMDA-reportable records</td><td>Per applicable rules</td><td>Institution-configured</td><td>Same</td></tr>
      <tr><td>AI prompts & outputs (enterprise assistants)</td><td>12 months</td><td>AI Use Policy v1.1</td><td>Same</td></tr>
      <tr><td>Ledger hashes & integrity manifests</td><td>Life of record + 7 years</td><td>Institution-configured</td><td>Not deletable in prototype</td></tr></tbody></table></Card>
    <Card title="Active legal holds" sub="Linked records are exempt from deletion while a hold is active">{holds.length ? <ul className="remind">{holds.map((c) => <li key={c.id}><Badge tone="violet">Hold</Badge><a href={`#/app/complaints/${c.id}`}>{c.id}</a> {c.loanId && <>— application <Mono>{c.loanId}</Mono></>}</li>)}</ul> : <p className="muted">None.</p>}</Card>
  </div>;
}
function Security() {
  const rows: [string, string, string][] = [
    ["Role-based access control", "Implemented (prototype)", "The server checks the session's role on every action, every view and every record it sends. Machine APIs use per-tenant keys with roles; database access uses least-privilege roles."],
    ["Protected monitoring data segregation", "Implemented (prototype)", "Visible only to compliance and audit roles; never used by decision logic or the simulated models."],
    ["Append-only records & corrections", "Implemented (server + app)", "Server ledger in Postgres: no UPDATE/DELETE privileges plus rejecting triggers; corrections append new events."],
    ["Tamper-evident hash chain", "Implemented (server + app)", "Hashes computed inside the database; verifier plus MAC-signed checkpoints. Not WORM storage."],
    ["Access & activity logging", "Implemented", "Every user action is stored in Postgres and appended to the database ledger with who, in which role and when."],
    ["Synthetic data only", "Implemented", "No real borrower data, SSNs, credit reports or account numbers."],
    ["Authentication / SSO", "Partial", "People: OpenID Connect sign-in (Okta, Entra ID, Auth0) with group-based roles, tested against a stand-in provider, off until the institution sets it up. Institutions without one use passkeys, by invitation. The public demo signs you in as a synthetic person. Machines: hashed, revocable per-tenant API keys."],
    ["Phishing-resistant MFA", "Implemented (prototype)", "Roles that approve, administer or read loan-level monitoring data sign in only with a passkey, security key or similar: proven by the identity provider's claims, or checked here. Not yet tested with real devices or a real provider. Demo people are exempt and synthetic."],
    ["Sessions & administrator access", "Implemented (prototype)", "Server-side sessions, 15 minutes idle and 8 hours at most, revocable. Administrative operations need a written reason, last 60 minutes and are kept in an append-only audit trail."],
    ["Tenant isolation", "Implemented (server)", "Postgres row-level security on every tenant table; tenant taken from the session or API key; per-tenant pseudonym keys."],
    ["Encryption in transit / at rest", "Partial", "HTTPS; verified TLS to the database; storage encrypted by the provider; sensitive fields AES-256-GCM in the application. Keys are env-held, not KMS."],
    ["Operational monitoring", "Implemented (prototype)", "Alerts for failed ledger verification, dead letters, server errors and scheduled jobs; optional webhook delivery. Scheduled checks run once a day. See the Operations tab."],
    ["Access reviews & sign-in monitoring", "Implemented (prototype)", "Quarterly review with a second reviewer, immediate removal in LendTrace (passkeys included), and alerts on bursts and unusual sign-ins. Group membership stays with the identity provider."],
    ["Secrets management", "Partial", "Vercel sensitive environment variables; one master key stretched with HKDF into purpose-bound keys. Production target: managed KMS and rotation."],
    ["Backups, retention & legal holds", "Designed / partially simulated", "Legal hold flags on cases; retention schedules documented; deletion workflow planned."],
  ];
  return <Card title="Security posture — prototype vs. production" pad={false}><table className="tbl"><thead><tr><th>Control</th><th>Status</th><th>Notes</th></tr></thead><tbody>{rows.map(([a, b, c]) => <tr key={a}><td>{a}</td><td><Badge tone={b.startsWith("Implemented") ? "indigo" : b.startsWith("Not") ? "red" : "amber"}>{b}</Badge></td><td className="sm">{c}</td></tr>)}</tbody></table><p className="pad xs muted">This prototype is not production-secure, not legally compliant by itself, not regulatory-approved and not SOC 2 certified.</p></Card>;
}
export { DEMO_NOW, DAY, AI_SYSTEMS, systemName, productLabel, OutcomeBadge, cx, FINDING_LABEL };
