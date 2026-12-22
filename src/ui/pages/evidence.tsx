import { useMemo, useState } from "react";
import { useApp, useRoute, navigate, rangeBounds } from "../ctx";
import { PageHeader, Card, Table, Btn, Select, Badge, Stat, Callout, Mono, KV, Field, Tabs, Empty, download, Meter, cx } from "../components";
import { StatusBadge, Emp, LoanLink, OutcomeBadge, ClassBadge } from "../domain";
import { REPORTS, buildReport, reportCsv, type ReportId } from "../../data/reports";
import { readiness, coverageSummary, type Filters } from "../../data/analytics";
import { reconstruct } from "../../data/reconstruct";
import { BRANCHES, PRODUCTS, EMPLOYEES, ROLES, roleLabel, empName, POLICIES, systemName, AI_SYSTEMS, productLabel } from "../../data/reference";
import { permsFor, ALL_PERMS, PERM_LABELS } from "../../data/permissions";
import { STAGES, FINDING_LABEL } from "../../data/store";
import { fmtDate, fmtDateTime, fmtNum, fmtPct, parseCsv, DEMO_NOW, DAY } from "../../lib/core";
import { validateEvent, FIELDS, EVENT_TYPES, SAMPLE_JSON, SCHEMA_VERSION } from "../../../shared/eventSchema.js";
import type { RoleId } from "../../data/types";
import { EncompassPanel } from "./connector";
import { OperationsPanel } from "./operations";

// ---------------- Reports & examinations ----------------
export function ReportsPage() {
  const app = useApp(); const { query } = useRoute();
  const examiner = app.role === "external_examiner";
  const [tab, setTab] = useState(examiner ? "exam-room" : query.tab ?? "reports");
  return (
    <div className="page">
      <PageHeader title={examiner ? "Examination Evidence Room" : "Reports & Examinations"} sub={examiner ? "You can access only evidence the institution has explicitly shared for this examination. All access is logged." : "Generate board, management and examination reports from current data, filters and date range. Readiness scoring uses transparent criteria and is not a regulatory certification."} />
      {!examiner && <Tabs value={tab} onChange={setTab} tabs={[{ id: "reports", label: "Report center" }, { id: "readiness", label: "Examination readiness" }, { id: "exam-room", label: "Examination evidence room" }, { id: "history", label: "Report history" }]} />}
      {tab === "reports" && !examiner && <ReportCenter />}
      {tab === "readiness" && !examiner && <Readiness />}
      {tab === "exam-room" && <ExamRoom />}
      {tab === "history" && !examiner && <Card pad={false}><Table rows={app.s.activity.filter((a) => a.action.includes("report") || a.action.includes("Exported") || a.action.includes("exam"))} rowKey={(a) => a.id} dense cols={[{ key: "at", label: "When", render: (a) => fmtDateTime(a.at) }, { key: "u", label: "User", render: (a) => <Emp id={a.user} /> }, { key: "a", label: "Action", render: (a) => a.action }, { key: "t", label: "Target", render: (a) => a.target }, { key: "d", label: "Detail", render: (a) => a.detail ?? "" }]} empty={<Empty title="No reports generated in this workspace yet" />} /></Card>}
    </div>
  );
}

function ReportCenter() {
  const app = useApp(); const [f, setF] = useState<Filters>({}); const [busy, setBusy] = useState<string | null>(null);
  const bounds = { ...rangeBounds(app.range), ...f };
  const gen = async (id: ReportId, fmt: "pdf" | "csv") => {
    setBusy(id + fmt);
    try {
      const def = REPORTS.find((r) => r.id === id)!;
      if (fmt === "pdf") { const r = await buildReport(app.store, id, bounds, app.user, app.role); download(`LendTrace_${def.title.replace(/[^A-Za-z0-9]+/g, "_")}.pdf`, r.bytes as BlobPart, "application/pdf"); }
      else download(`LendTrace_${id}.csv`, reportCsv(app.store, id, bounds, app.can("view_protected")), "text/csv");
      app.act("report.generated", { report: id, title: def.title, format: fmt, filters: JSON.stringify(f) });
    } finally { setBusy(null); }
  };
  const restricted = (id: string) => (id === "fair_lending" && !app.can("view_fairness_aggregate")) || (app.role === "executive" && ["overrides", "exceptions", "complaints"].includes(id) && false);
  return <>
    <div className="filters">
      <Select ariaLabel="Product" value={f.product ?? ""} onChange={(v) => setF({ ...f, product: v || undefined })} options={[{ value: "", label: "All products" }, ...PRODUCTS.map((p) => ({ value: p.id, label: p.label }))]} />
      <Select ariaLabel="Branch" value={f.branch ?? ""} onChange={(v) => setF({ ...f, branch: v || undefined })} options={[{ value: "", label: "All branches" }, ...BRANCHES.map((b) => ({ value: b.id, label: b.name }))]} />
      <span className="muted sm">Date range follows the global selector ({app.range}).</span>
    </div>
    {!app.can("export_reports") && <Callout tone="info">Your role cannot export reports.</Callout>}
    <div className="report-grid">{REPORTS.map((r) => <Card key={r.id} title={r.title} sub={r.desc}>
      <div className="row gap-s">{restricted(r.id) ? <Badge tone="slate">Restricted for your role</Badge> : <><Btn kind="primary" size="sm" icon="download" disabled={!app.can("export_reports") || !!busy} onClick={() => gen(r.id, "pdf")}>{busy === r.id + "pdf" ? "Generating…" : "PDF"}</Btn><Btn size="sm" icon="download" disabled={!app.can("export_reports") || !!busy} onClick={() => gen(r.id, "csv")}>CSV</Btn></>}</div>
    </Card>)}</div>
  </>;
}

function Readiness() {
  const app = useApp(); const { s } = app;
  const r = useMemo(() => readiness(s, s.thresholds), [s]);
  const expiredDocs = s.vendors.flatMap((v) => v.documents.filter((d) => d.status === "expired" || d.status === "missing").map((d) => ({ v, d })));
  const pending = s.policyVersions.filter((p) => p.status === "pending_approval" || p.status === "draft");
  const unresolved = s.complaints.flatMap((c) => c.findings.filter((f) => f.classification === "substantiated" || f.classification === "remediation_required").map((f) => ({ c, f }))).filter((x) => x.c.status === "open");
  const cov = coverageSummary(s, s.loans);
  return <div className="stack">
    <div className="grid-2">
      <Card title="Internal readiness indicator" sub="Weighted sum of documented criteria — not a regulatory rating or compliance certification">
        <div className="score"><div className="score-v">{r.total.toFixed(0)}<span>/ {r.max}</span></div><Meter value={r.total} max={r.max} tone={r.total / r.max > 0.8 ? "var(--indigo)" : "var(--amber)"} /></div>
        <p className="muted xs">Run integrity verification in the Ledger to satisfy the integrity criterion for this session.</p>
      </Card>
      <Card title="Evidence snapshot"><KV rows={[["Applications on record", fmtNum(s.loans.length)], ["Ledger records", fmtNum(s.events.length)], ["Audit coverage", fmtPct(cov.pct, 2)], ["AI systems inventoried", s.aiSystems.length], ["Effective policies", s.policyVersions.filter((p) => p.status === "effective").length], ["Open complaints / incidents", `${s.complaints.filter((c) => c.status === "open").length} / ${s.incidents.filter((i) => i.status !== "closed").length}`]]} /></Card>
    </div>
    <Card title="Criteria" pad={false}><table className="tbl"><thead><tr><th>Criterion</th><th style={{ textAlign: "right" }}>Weight</th><th>Current result</th><th>Score</th><th /></tr></thead><tbody>{r.crit.map((c) => <tr key={c.id}><td>{c.label}</td><td style={{ textAlign: "right" }}>{c.weight}</td><td>{c.value}</td><td><Badge tone={c.score === 1 ? "indigo" : c.score > 0 ? "amber" : "red"}>{c.score === 1 ? "Met" : c.score > 0 ? "Partial" : "Not met"}</Badge> <span className="xs muted">{(c.weight * c.score).toFixed(1)} pts</span></td><td><Btn size="sm" kind="ghost" onClick={() => navigate(c.route.split("?")[0], Object.fromEntries(new URLSearchParams(c.route.split("?")[1] || "")))}>Open</Btn></td></tr>)}</tbody></table></Card>
    <div className="grid-2">
      <Card title="Missing evidence"><ul className="remind">{cov.gaps.slice(0, 8).map((g) => <li key={g.loanId + g.type}><Badge tone="red">Missing</Badge><a href={`#/app/loans/${g.loanId}`}>{g.loanId}</a> — {g.type.replace(/_/g, " ")}</li>)}</ul>{cov.gaps.length > 8 && <a className="sm" href="#/app/ledger?view=coverage">+{cov.gaps.length - 8} more</a>}</Card>
      <Card title="Unresolved findings">{unresolved.length ? <ul className="remind">{unresolved.map(({ c, f }) => <li key={f.id}><ClassBadge v={f.classification} /><a href={`#/app/complaints/${c.id}`}>{c.id}</a> {f.summary.slice(0, 80)}…</li>)}</ul> : <p className="muted sm">None.</p>}</Card>
      <Card title="Incomplete approvals"><ul className="remind">{pending.map((p) => <li key={p.id}><StatusBadge v={p.status} /><a href={`#/app/policies?id=${p.policyId}`}>{p.id}</a> {p.changeSummary}</li>)}{s.aiSystems.filter((a) => a.status !== "approved" && a.status !== "retired").map((a) => <li key={a.id}><StatusBadge v={a.status} /><a href={`#/app/inventory?id=${a.id}`}>{a.name}</a></li>)}</ul></Card>
      <Card title="Expired or missing documentation"><ul className="remind">{expiredDocs.map(({ v, d }) => <li key={d.id}><StatusBadge v={d.status} /><a href={`#/app/vendors?id=${v.id}`}>{v.name}</a> — {d.name}</li>)}</ul></Card>
    </div>
  </div>;
}

function ExamRoom() {
  const app = useApp(); const { s } = app; const examiner = app.role === "external_examiner";
  const pkgs = s.examPackages.filter((p) => !examiner || p.sharedWithExaminer);
  const [open, setOpen] = useState<string | null>(pkgs[0]?.id ?? null);
  const [name, setName] = useState(""); const [items, setItems] = useState("LN-DEMO-1004");
  const pk = pkgs.find((p) => p.id === open);
  return <div className="stack">
    <Callout tone="info" title="Scoped access">{examiner ? "Only packages shared with you are visible. Other applications, monitoring data and administrative functions are not accessible to the examiner role." : "Packages are visible to the external examiner role only when shared. Sharing and withdrawal are logged in the ledger."}</Callout>
    <div className="pol-layout">
      <nav className="pol-list">{pkgs.map((p) => <button key={p.id} className={p.id === open ? "on" : ""} onClick={() => setOpen(p.id)}><strong>{p.name}</strong><span className="xs muted">{p.id} • {p.items.length} items • {fmtDate(p.createdAt)}</span>{p.sharedWithExaminer ? <Badge tone="indigo">Shared</Badge> : <Badge tone="slate">Not shared</Badge>}</button>)}{!pkgs.length && <Empty title="No packages shared" />}</nav>
      <div className="stack">
        {pk && <Card title={pk.name} sub={`${pk.note} • prepared by ${empName(pk.createdBy)}`} actions={<>{app.can("share_exam") && <Btn onClick={() => app.act("exam.share", { id: pk.id, shared: !pk.sharedWithExaminer }, pk.sharedWithExaminer ? "Withdrawn from examiner" : "Shared with examiner")}>{pk.sharedWithExaminer ? "Withdraw" : "Share with examiner"}</Btn>}<Btn icon="download" onClick={async () => { const r = await buildReport(app.store, "exam", {}, app.user, app.role); download("LendTrace_Examination_Package.pdf", r.bytes as BlobPart, "application/pdf"); }}>Package summary PDF</Btn></>}>
          {pk.items.map((it) => <ExamItem key={it.kind + it.id} kind={it.kind} id={it.id} />)}
        </Card>}
        {app.can("share_exam") && <Card title="Assemble a new package"><Field label="Package name"><input className="inp" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Adverse action sample — Q2 2026" /></Field><Field label="Application IDs (comma-separated)"><input className="inp mono" value={items} onChange={(e) => setItems(e.target.value)} /></Field><Btn kind="primary" onClick={() => { const r = app.act("exam.create", { name, items: items.split(",").map((x) => x.trim()).filter((x) => s.loanById.has(x)).map((id) => ({ kind: "loan", id })) }, "Package created (not shared)"); if (r) { setOpen(r.id); setName(""); } }}>Create package</Btn></Card>}
      </div>
    </div>
  </div>;
}
function ExamItem({ kind, id }: { kind: string; id: string }) {
  const app = useApp(); const { s } = app; const [o, setO] = useState(false);
  let title = id, body: React.ReactNode = null;
  if (kind === "loan") { const l = s.loanById.get(id); if (l) { const rec = reconstruct(s, l, (e) => app.store.verifyOne(e)); title = `Application ${id} — decision reconstruction`; body = <><p className="sm">{rec.summary}</p>{rec.sections.map((sec) => <div key={sec.title}><h4>{sec.title}</h4><ul className="plain-list sm">{sec.items.map((i, k) => <li key={k}>{i.text}</li>)}</ul></div>)}</>; } }
  if (kind === "complaint") { const c = s.complaints.find((x) => x.id === id); if (c) { title = `Complaint ${id} — ${c.type}`; body = <><p className="sm">{c.allegation}</p><p className="sm">Stage {c.stage}/9 — {STAGES[c.stage - 1]}</p>{c.findings.map((f) => <p key={f.id} className="sm"><ClassBadge v={f.classification} /> {f.summary}</p>)}</>; } }
  if (kind === "policy") { const p = s.policyVersions.find((x) => x.id === id); if (p) { title = `Policy ${id}`; body = <KV rows={[["Policy", POLICIES.find((x) => x.id === p.policyId)?.name], ["Effective", `${fmtDate(p.effectiveFrom)} – ${fmtDate(p.effectiveTo)}`], ["Rules", Object.entries(p.rules).map(([k, v]) => `${k}: ${v}`).join("; ")], ["Approved by", p.approvedBy]]} />; } }
  if (kind === "system") { const a = s.aiSystems.find((x) => x.id === id); if (a) { title = `AI system ${a.name}`; body = <KV rows={[["Purpose", a.purpose], ["Risk", a.risk], ["Status", a.status], ["Approved uses", a.approvedUses.join("; ")], ["Prohibited uses", a.prohibitedUses.join("; ")], ["Oversight", a.oversight]]} />; } }
  if (kind === "report") { title = `Report: ${REPORTS.find((r) => r.id === id)?.title ?? id}`; body = <Btn size="sm" icon="download" onClick={async () => { const r = await buildReport(app.store, id as ReportId, {}, app.user, app.role); download(`LendTrace_${id}.pdf`, r.bytes as BlobPart, "application/pdf"); }}>Download</Btn>; }
  return <div className="exam-item"><button className="exam-h" onClick={() => setO(!o)} aria-expanded={o}><Badge tone="slate">{kind}</Badge><strong>{title}</strong></button>{o && <div className="exam-b">{body ?? <span className="muted">Not available.</span>}</div>}</div>;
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
    {tab === "history" && <Card pad={false}><Table rows={app.s.importBatches} rowKey={(b) => b.id} dense cols={[{ key: "id", label: "Batch", render: (b) => <Mono>{b.id}</Mono> }, { key: "at", label: "When", render: (b) => fmtDateTime(b.at) }, { key: "by", label: "By", render: (b) => <Emp id={b.by} /> }, { key: "f", label: "Format", render: (b) => b.format.toUpperCase() }, { key: "n", label: "File", render: (b) => b.fileName }, { key: "r", label: "Received", align: "right", render: (b) => b.received }, { key: "a", label: "Accepted", align: "right", render: (b) => b.accepted }, { key: "x", label: "Rejected", align: "right", render: (b) => b.rejected }, { key: "d", label: "Duplicates", align: "right", render: (b) => b.duplicates }]} /></Card>}
  </div>;
}

function Connections() {
  const app = useApp(); const { s } = app;
  return <div className="int-grid">{s.integrations.map((i) => <Card key={i.id} title={i.name} sub={i.kind} actions={<StatusBadge v={i.status} />}>
    <p className="sm muted">{i.description}</p>
    <KV cols={2} rows={[["Mode", <Badge tone={i.mode === "simulated" ? "violet" : i.mode === "planned" ? "slate" : "blue"}>{i.mode}</Badge>], ["Last event", fmtDateTime(i.lastEventAt)], ["Events (24h)", fmtNum(i.eventsToday)], ["p95 latency", i.latencyP95s ? `${i.latencyP95s} s` : "—"], ["Errors (24h)", i.errors24h]]} />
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
  const app = useApp(); const { s } = app;
  const [p, setP] = useState({ product: "personal", branch: "downtown", weak: "true" });
  const [log, setLog] = useState<{ at: number; text: string; created: string[] }[]>([]);
  const kpi = { events: s.events.length, loans: s.loans.length, alerts: s.alerts.filter((a) => a.status !== "closed").length };
  if (!app.can("run_simulator")) return <Callout tone="info">Your role cannot run the simulator. Switch to compliance officer, risk manager or system administrator.</Callout>;
  return <div className="stack">
    <div className="kpis kpis-3"><Stat label="Ledger records" value={fmtNum(kpi.events)} /><Stat label="Applications" value={fmtNum(kpi.loans)} /><Stat label="Open alerts" value={kpi.alerts} /></div>
    <Card title="Parameters"><div className="grid-3"><Field label="Product"><Select value={p.product} onChange={(v) => setP({ ...p, product: v })} options={PRODUCTS.map((x) => ({ value: x.id, label: x.label }))} /></Field><Field label="Branch"><Select value={p.branch} onChange={(v) => setP({ ...p, branch: v })} options={BRANCHES.map((b) => ({ value: b.id, label: b.name }))} /></Field><Field label="Override justification"><Select value={p.weak} onChange={(v) => setP({ ...p, weak: v })} options={[{ value: "true", label: "Weak / insufficient" }, { value: "false", label: "Documented" }]} /></Field></div></Card>
    <div className="sim-grid">{SCN.map((sc) => <div key={sc.id} className="sim-card"><strong>{sc.label}</strong><p className="sm muted">{sc.desc}</p><Btn size="sm" kind="primary" icon="play" onClick={() => { const r = app.act("simulator.run", { scenario: sc.id, product: p.product, branch: p.branch, weak: p.weak === "true" }, "Simulated events generated and propagated"); if (r) setLog([{ at: Date.now(), text: r.summary, created: r.created ?? [] }, ...log]); }}>Generate</Btn></div>)}</div>
    {log.length > 0 && <Card title="Generated in this session">{log.map((x, i) => <div key={i} className="list-i"><span className="xs muted">{fmtDateTime(x.at)}</span><span className="sm">{x.text}</span>{x.created.map((id) => <LoanLink key={id} id={id} />)}</div>)}<p className="xs muted">Events are labeled “simulated”, hash-chained into the ledger, and reflected in dashboard metrics, loan timelines and alerts.</p></Card>}
  </div>;
}

function Importer() {
  const app = useApp(); const { s } = app;
  const [fmt, setFmt] = useState<"json" | "csv">("json"); const [text, setText] = useState(""); const [fileName, setFileName] = useState("pasted");
  const [res, setRes] = useState<null | { ok: any[]; errors: { row: number; field: string; message: string }[]; received: number }>(null);
  const known = useMemo(() => Object.fromEntries(s.aiSystems.map((a) => [a.id, s.events.filter((e) => e.systemId === a.id && e.modelVersion).map((e) => e.modelVersion!).filter((v, i, arr) => arr.indexOf(v) === i)])), [s.aiSystems.length]);
  const validate = () => {
    let rows: any[] = [];
    try {
      if (fmt === "json") { const j = JSON.parse(text); rows = Array.isArray(j) ? j : [j]; }
      else { const t = parseCsv(text); const h = t[0].map((x) => x.trim()); rows = t.slice(1).map((r) => Object.fromEntries(h.map((k, i) => [k, r[i]]))); }
    } catch (e) { setRes({ ok: [], errors: [{ row: 0, field: "file", message: "Could not parse " + fmt.toUpperCase() + ": " + (e as Error).message }], received: 0 }); return; }
    const ok: any[] = []; const errors: { row: number; field: string; message: string }[] = []; const seen = new Set<string>();
    rows.forEach((r, i) => {
      const v = validateEvent(r, { knownSystems: known, loanExists: (id: string) => s.loanById.has(id), now: Date.now() });
      if (!v.ok) v.errors.forEach((e: any) => errors.push({ row: i + 1, ...e }));
      else { const ev = v.event!; const k = ev.eventId || ev.sourceRecordId; if (seen.has(k)) errors.push({ row: i + 1, field: "eventId", message: "Duplicate within file" }); else { seen.add(k); ok.push({ ...ev, _row: i + 1 }); } }
    });
    setRes({ ok, errors, received: rows.length });
  };
  const sampleCsv = "eventId,eventType,occurredAt,sourceSystem,sourceRecordId,actor,actorRole,department,loanId,systemId,modelVersion,recommendation,finalDecision,reasonCodes,confidence,confidenceDefinition,policyVersion,summary\nCSV-1001,human_review,2026-11-30T19:10:00Z,LOS (simulated),HR-CSV-1001,EMP-109,underwriter,Consumer Lending,LN-DEMO-1004,,,,,,,,POL-CL-3.2,Backfilled review note (sample)\nCSV-1002,final_decision,2026-11-30T19:15:00Z,LOS (simulated),FD-CSV-1002,EMP-109,underwriter,Consumer Lending,LN-UNKNOWN-1,,,,approved,,,,,Bad loan reference (sample)\nCSV-1003,ai_model_execution,2026-11-30T19:20:00Z,UnderwriteIQ API (simulated),EXE-CSV-1003,UnderwriteIQ,ai_system,Consumer Lending,LN-DEMO-1003,AIS-001,2.5,decline,,R10;R05,0.71,,,Confidence without definition (sample)\n";
  if (!app.can("import_data")) return <Callout tone="info">Imports require the system administrator role.</Callout>;
  return <div className="stack">
    <Card title="Import events" sub={`Schema ${SCHEMA_VERSION}. Rows are validated, duplicates detected against the ledger, and accepted rows appended with provenance “imported”.`} actions={<><Btn size="sm" kind="ghost" onClick={() => { setFmt("json"); setText(JSON.stringify(SAMPLE_JSON, null, 2)); setFileName("sample_events.json"); setRes(null); }}>Load JSON sample</Btn><Btn size="sm" kind="ghost" onClick={() => { setFmt("csv"); setText(sampleCsv); setFileName("sample_events.csv"); setRes(null); }}>Load CSV sample</Btn></>}>
      <div className="row gap-s wrap mb"><Select ariaLabel="Format" value={fmt} onChange={(v) => setFmt(v as any)} options={[{ value: "json", label: "JSON" }, { value: "csv", label: "CSV" }]} /><label className="btn btn-secondary btn-sm">Choose file<input type="file" accept=".json,.csv,.txt" hidden onChange={async (e) => { const f = e.target.files?.[0]; if (!f) return; setFileName(f.name); setFmt(f.name.endsWith(".csv") ? "csv" : "json"); setText(await f.text()); setRes(null); }} /></label><span className="xs muted">{fileName}</span></div>
      <textarea className="inp mono" rows={10} value={text} onChange={(e) => { setText(e.target.value); setRes(null); }} placeholder="Paste JSON array or CSV with header row" aria-label="Import content" />
      <div className="row gap-s"><Btn onClick={validate} disabled={!text.trim()}>Validate</Btn>{res && res.ok.length > 0 && <Btn kind="primary" onClick={() => { const r = app.act("import.batch", { format: fmt, fileName, received: res.received, errors: res.errors, events: res.ok }); if (r) { app.toast(`${r.batch.accepted} accepted, ${r.batch.duplicates} duplicate(s), ${r.batch.rejected} rejected`); setRes(null); setText(""); } }}>Import {res.ok.length} valid row(s)</Btn>}</div>
    </Card>
    {res && <Card title="Validation result" sub={`${res.received} received • ${res.ok.length} valid • ${new Set(res.errors.map((e) => e.row)).size} rejected`}>
      {res.errors.length ? <table className="tbl tbl-dense"><thead><tr><th>Row</th><th>Field</th><th>Error</th></tr></thead><tbody>{res.errors.map((e, i) => <tr key={i}><td>{e.row}</td><td><Mono>{e.field}</Mono></td><td>{e.message}</td></tr>)}</tbody></table> : <p className="sm">All rows valid. Duplicates against the existing ledger are detected at import.</p>}
    </Card>}
    <Card title="Schema"><table className="tbl tbl-dense"><thead><tr><th>Field</th><th>Required</th><th>Type</th><th>Notes</th></tr></thead><tbody>{FIELDS.map((f: any) => <tr key={f.name}><td><Mono>{f.name}</Mono></td><td>{f.required ? "Yes" : ""}</td><td>{f.type}</td><td className="sm">{f.note}</td></tr>)}</tbody></table><p className="xs muted">Event types: {EVENT_TYPES.join(", ")}.</p></Card>
  </div>;
}

function ApiDocs() {
  const app = useApp(); const [out, setOut] = useState<string>(""); const [busy, setBusy] = useState(false);
  const origin = typeof location !== "undefined" ? location.origin : "https://<deployment>";
  const sample = JSON.stringify({ events: [SAMPLE_JSON[0], SAMPLE_JSON[2]] }, null, 2);
  const call = async (role: string) => {
    setBusy(true); setOut("");
    try { const r = await fetch("/api/ingest", { method: "POST", headers: { "content-type": "application/json", "x-lendtrace-role": role, "x-lendtrace-tenant": app.inst }, body: sample }); setOut(`HTTP ${r.status}\n` + JSON.stringify(await r.json(), null, 2)); }
    catch (e) { setOut("Request failed: " + (e as Error).message + "\n(The API runs on the deployed Vercel site; it is not available in a static preview.)"); }
    finally { setBusy(false); }
  };
  return <div className="stack">
    <Card title="POST /api/ingest" sub="Serverless endpoint (Vercel function). Authenticated with a per-tenant API key; accepted events are appended to the tenant's hash-chained ledger in Postgres through a least-privilege database role, with row-level security.">
      <Callout tone="sim">With an API key, events are stored (synthetic data only). The buttons below use the demo path instead: no key, validated and hashed but not stored, so no credential ever sits in this page. Keys are created by an operator in the database and only their SHA-256 hash is kept.</Callout>
      <pre className="code">{`curl -X POST ${origin}/api/ingest \\
  -H "content-type: application/json" \\
  -H "authorization: Bearer lt_<prefix>_<secret>" \\
  -d '${JSON.stringify({ events: [SAMPLE_JSON[0]] })}'`}</pre>
      <div className="row gap-s wrap"><Btn kind="primary" disabled={busy} onClick={() => call("integration")}>Send sample as integration</Btn><Btn disabled={busy} onClick={() => call("underwriter")}>Send as underwriter (expect 403)</Btn><Btn kind="ghost" onClick={async () => { try { const r = await fetch("/api/health"); setOut(`HTTP ${r.status}\n` + JSON.stringify(await r.json(), null, 2)); } catch (e) { setOut(String(e)); } }}>GET /api/health</Btn><Btn kind="ghost" onClick={async () => { try { const r = await fetch("/api/schema"); setOut(`HTTP ${r.status}\n` + JSON.stringify(await r.json(), null, 2).slice(0, 3000)); } catch (e) { setOut(String(e)); } }}>GET /api/schema</Btn></div>
      {out && <pre className="code">{out}</pre>}
    </Card>
    <Card title="Webhook pattern (implemented for Encompass, mock mode)"><ol className="steps sm"><li>Encompass posts a signed notification (Elli-Signature, HMAC-SHA256) to /api/encompass/webhook.</li><li>The signature, timestamp, schema and instance are checked; the event id makes delivery idempotent; the receipt is stored and a job queued, and the endpoint answers 202 immediately.</li><li>A worker fetches the authoritative loan data from the Encompass API (allowlisted host only), maps it to LendTrace events and appends them to the tenant's hash-chained ledger. Failures retry with backoff, then go to a dead-letter table.</li><li>A reconciliation job compares Encompass's event history with what was received and backfills gaps. See the Encompass connector (server) tab.</li></ol></Card>
  </div>;
}

// ---------------- Administration ----------------
export function AdminPage() {
  const app = useApp(); const { s } = app; const { query } = useRoute();
  const [tab, setTab] = useState(query.tab ?? "users");
  return <div className="page">
    <PageHeader title="Administration & Settings" sub="Users and roles, permissions, activity logs, monitoring thresholds, retention and the integrity lab. Demo workspace — no real credentials." />
    <Tabs value={tab} onChange={setTab} tabs={[{ id: "users", label: "Users & roles" }, { id: "perms", label: "Permission matrix" }, { id: "activity", label: "Activity log", count: s.activity.length }, { id: "thresholds", label: "Thresholds" }, { id: "integrity", label: "Integrity lab" }, { id: "data", label: "Data, retention & demo" }, { id: "security", label: "Security" }, { id: "operations", label: "Operations" }]} />
    {tab === "users" && <Card pad={false}><Table rows={EMPLOYEES} rowKey={(e) => e.id} pageSize={30} dense cols={[{ key: "id", label: "ID", render: (e) => <Mono>{e.id}</Mono> }, { key: "n", label: "Name", render: (e) => e.name, sort: (e) => e.name }, { key: "t", label: "Title", render: (e) => e.title }, { key: "r", label: "Role", render: (e) => roleLabel(e.role), sort: (e) => e.role }, { key: "d", label: "Department", render: (e) => e.department }, { key: "b", label: "Branch", render: (e) => e.branch }, { key: "l", label: "Approval authority", align: "right", render: (e) => (e.approvalLimit ? "$" + e.approvalLimit.toLocaleString() : "—") }, { key: "s", label: "Status", render: () => <Badge tone="slate">Synthetic user</Badge> }]} /></Card>}
    {tab === "perms" && <Card title="Role-based permissions" sub="Enforced in the action layer for every state change (and server-side on the ingestion API); hidden UI is a convenience, not the control." pad={false}><div className="tbl-scroll"><table className="tbl tbl-dense matrix"><thead><tr><th>Permission</th>{ROLES.map((r) => <th key={r.id} title={r.blurb}>{r.label}</th>)}</tr></thead><tbody>{ALL_PERMS.map((p) => <tr key={p}><td>{PERM_LABELS[p]}</td>{ROLES.map((r) => <td key={r.id} className="c">{permsFor(r.id as RoleId).includes(p) ? "●" : ""}</td>)}</tr>)}</tbody></table></div></Card>}
    {tab === "activity" && <Card pad={false}><Table rows={s.activity} rowKey={(a) => a.id} dense pageSize={30} cols={[{ key: "at", label: "When", render: (a) => fmtDateTime(a.at), sort: (a) => a.at }, { key: "u", label: "User", render: (a) => <Emp id={a.user} /> }, { key: "r", label: "Role", render: (a) => roleLabel(a.role) }, { key: "a", label: "Action", render: (a) => a.action }, { key: "t", label: "Target", render: (a) => <Mono>{a.target}</Mono> }, { key: "d", label: "Detail", render: (a) => <span className="sm">{a.detail}</span> }]} /></Card>}
    {tab === "thresholds" && <Thresholds />}
    {tab === "integrity" && <IntegrityLab />}
    {tab === "data" && <DataPanel />}
    {tab === "security" && <Security />}
    {tab === "operations" && <OperationsPanel />}
  </div>;
}
function Thresholds() {
  const app = useApp(); const t = app.s.thresholds;
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(Object.entries(t).map(([k, x]) => [k, String(x)])));
  const labels: Record<string, string> = { airReview: "Approval-rate ratio review threshold", ppReview: "Absolute difference review threshold (proportion)", minSample: "Small-sample threshold (n)", pValue: "Significance level (p)", overrideRateMultiple: "Reviewer override outlier multiple (× peer median)", psiAlert: "PSI alert level", approvalShiftPp: "Model approval-rate shift alert (proportion)", overrideRateAlert: "Model override-rate alert (proportion)", aaNoticeDays: "Adverse action notice timing rule (days, institution-validated)" };
  return <Card title="Monitoring thresholds" sub="Configurable review triggers. Changing them changes which signals are raised — it never changes historical records." actions={app.can("manage_settings") ? <Btn kind="primary" onClick={() => app.act("settings.thresholds", v, "Thresholds updated and logged")}>Save</Btn> : <Badge tone="slate">Read-only</Badge>}>
    <div className="grid-3">{Object.keys(t).map((k) => <Field key={k} label={labels[k] ?? k}><input className="inp" value={v[k]} disabled={!app.can("manage_settings")} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></Field>)}</div>
  </Card>;
}
function IntegrityLab() {
  const app = useApp(); const { s } = app; const v = s.lastVerification;
  return <div className="stack">
    <Callout tone="warn" title="Integrity lab (demonstration)">Simulates a direct database edit that bypasses LendTrace's application layer — the kind of change the hash chain is designed to reveal. The simulation itself is logged. Reset the demo workspace to restore the original records.</Callout>
    <div className="grid-2">
      <Card title="1. Tamper with a record"><p className="sm">Flips the stored final decision on a recent ledger record without recomputing its hash.</p>{app.can("tamper_demo") ? <Btn kind="danger" onClick={() => { const r = app.act("admin.tamper", {}, "Out-of-band edit simulated"); if (r) app.toast(`Altered ${r.eventId}. Now run verification.`, "info"); }}>Simulate out-of-band edit</Btn> : <Badge tone="slate">System administrator only</Badge>}<p className="xs muted mt">Records altered so far (seeded + simulated): {s.tamperedIds.map((id) => <Mono key={id}>{id}</Mono>)}</p></Card>
      <Card title="2. Verify the chain">{app.can("verify_integrity") ? <Btn kind="primary" icon="hash" onClick={() => app.store.verify(app.user)}>Run verification</Btn> : <Badge tone="slate">Not permitted</Badge>}{v && <p className="sm mt">Last run {fmtDateTime(v.at)}: {fmtNum(v.checked)} records, <strong>{v.failures.length} failure(s)</strong>. <a href="#/app/ledger?view=integrity">View details</a></p>}</Card>
    </div>
  </div>;
}
function DataPanel() {
  const app = useApp(); const { s } = app;
  const holds = s.complaints.filter((c) => c.legalHold);
  return <div className="stack">
    <div className="grid-2">
      <Card title="Persistence model (prototype)"><KV rows={[["Base dataset", "Deterministic synthetic generator (seed LT-2026), regenerated identically on load"], ["Your changes", `${s.journal.length} journaled action(s), stored in this browser's localStorage and replayed on load`], ["Scope", "Per browser and per institution. Not shared between users or devices. Not a secure multi-user database."], ["Build time", `${s.buildMs} ms`]]} /><Callout tone="info">Production would store records in a tenant-isolated relational database with append-only event tables, WORM evidence storage and server-side authorization.</Callout></Card>
      <Card title="Reset demo workspace" sub="Clears your journaled actions for this institution and regenerates the synthetic dataset. Affects nothing outside this browser.">{app.can("reset_demo") ? <Btn kind="danger" onClick={() => { if (confirm("Reset the demo workspace for this institution? Your local changes will be discarded.")) { app.store.reset(); app.toast("Demo workspace restored"); } }}>Reset demo data</Btn> : <p className="sm muted">Switch to the System administrator role to reset. (Demo-only control.)</p>}</Card>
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
    ["Role-based access control", "Implemented (prototype)", "Permission checks in the action layer and route guards. Server APIs use per-tenant API keys with roles; database access uses least-privilege roles."],
    ["Protected monitoring data segregation", "Implemented (prototype)", "Visible only to compliance and audit roles; never used by decision logic or the simulated models."],
    ["Append-only records & corrections", "Implemented (server + app)", "Server ledger in Postgres: no UPDATE/DELETE privileges plus rejecting triggers; corrections append new events."],
    ["Tamper-evident hash chain", "Implemented (server + app)", "Hashes computed inside the database; verifier plus MAC-signed checkpoints. Not WORM storage."],
    ["Access & activity logging", "Implemented", "User actions appended to the ledger and activity log."],
    ["Synthetic data only", "Implemented", "No real borrower data, SSNs, credit reports or account numbers."],
    ["Authentication / SSO", "Partial", "Machine access: hashed, revocable per-tenant API keys. People: demo role switcher only; production needs SAML/OIDC SSO with phishing-resistant MFA."],
    ["Tenant isolation", "Implemented (server)", "Postgres row-level security on every tenant table, tenant set from the credential; per-tenant pseudonym keys. Browser demo datasets remain separate per institution."],
    ["Encryption in transit / at rest", "Partial", "HTTPS; verified TLS to the database; storage encrypted by the provider; sensitive fields AES-256-GCM in the application. Keys are env-held, not KMS."],
    ["Operational monitoring", "Implemented (prototype)", "Alerts for failed ledger verification, dead letters, server errors and scheduled jobs; optional webhook delivery. Scheduled checks run once a day. See the Operations tab."],
    ["Secrets management", "Partial", "Vercel sensitive environment variables; one master key stretched with HKDF into purpose-bound keys. Production target: managed KMS and rotation."],
    ["Backups, retention & legal holds", "Designed / partially simulated", "Legal hold flags on cases; retention schedules documented; deletion workflow planned."],
  ];
  return <Card title="Security posture — prototype vs. production" pad={false}><table className="tbl"><thead><tr><th>Control</th><th>Status</th><th>Notes</th></tr></thead><tbody>{rows.map(([a, b, c]) => <tr key={a}><td>{a}</td><td><Badge tone={b.startsWith("Implemented") ? "indigo" : b.startsWith("Not") ? "red" : "amber"}>{b}</Badge></td><td className="sm">{c}</td></tr>)}</tbody></table><p className="pad xs muted">This prototype is not production-secure, not legally compliant by itself, not regulatory-approved and not SOC 2 certified.</p></Card>;
}
export { DEMO_NOW, DAY, AI_SYSTEMS, systemName, productLabel, OutcomeBadge, cx, FINDING_LABEL };
