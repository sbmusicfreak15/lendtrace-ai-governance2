import { useMemo, useState, useEffect } from "react";
import { useApp, rangeBounds, navigate, useRoute } from "../ctx";
import { PageHeader, Stat, Card, LineChart, BarChart, HBars, Donut, Select, Btn, Badge, Tabs, download, Callout } from "../components";
import { type Filters } from "../../data/analytics";
import { useView } from "../api";
import { ViewStatus } from "../view";
import { BRANCHES, DEPARTMENTS, PRODUCTS, VENDORS, MODEL_VERSIONS, INSTITUTIONS, systemName } from "../../data/reference";
import { fmtNum, fmtPct, monthLabel, fmtDate, DEMO_NOW } from "../../lib/core";
import { AlertRow } from "./shared";
import { saveReport } from "./reportDownload";
import type { Alert } from "../../data/types";
import { LoanLink, OutcomeBadge } from "../domain";

export function useFilters(extra: Filters = {}) {
  const { range } = useApp();
  return { ...rangeBounds(range), ...extra };
}

export function Overview() {
  const app = useApp(); const route = useRoute();
  const [f, setF] = useState<Filters>({});
  const bounds = useFilters(f);
  const v = useView<any>(app.inst, app.role, "overview", bounds as any);
  const [alertTab, setAlertTab] = useState("open");
  useEffect(() => { if (route.query.tab === "alerts") setTimeout(() => document.getElementById("alerts")?.scrollIntoView({ behavior: "smooth" }), 50); }, [route.query.tab]);
  const inst = INSTITUTIONS.find((i) => i.id === app.inst)!;
  const q = (extra: Record<string, string | undefined>) => ({ product: f.product, branch: f.branch, ...extra });
  const exec = app.role === "executive";
  const allAlerts: Alert[] = v.data?.alerts ?? [];
  const alerts = allAlerts.filter((a) => (alertTab === "open" ? a.status !== "closed" : alertTab === "closed" ? a.status === "closed" : true)).sort((a, b) => ["critical", "high", "medium", "low"].indexOf(a.severity) - ["critical", "high", "medium", "low"].indexOf(b.severity) || b.at - a.at);
  const d = v.data; const k = d?.kpi;
  const months = d ? d.series.map((x: any) => monthLabel(x.month)) : [];
  const demo: { id: string; final: string; scenario?: string }[] = d?.demo ?? [];
  return (
    <div className="page">
      <PageHeader eyebrow={`${inst.name} • synthetic demo institution • ${inst.size.replace(" (synthetic)", "")}`} title="AI governance overview" sub={<>Where AI is used, how it influences lending decisions, where people intervene and what needs review. Demo clock: <strong>{fmtDate(DEMO_NOW)}</strong>.</>}
        actions={<>{app.can("export_reports") && <Btn icon="download" onClick={() => void saveReport(app, exec ? "board" : "executive", { from: bounds.from, product: f.product, branch: f.branch }, `LendTrace_${exec ? "Board" : "Executive"}_Report.pdf`)}>Executive report</Btn>}<Btn kind="primary" icon="compass" onClick={() => { app.setTour(true); app.setTourStep(0); }}>Guided demo</Btn></>} />
      <div className="filters">
        <Select ariaLabel="Branch" value={f.branch ?? ""} onChange={(v) => setF({ ...f, branch: v || undefined })} options={[{ value: "", label: "All branches" }, ...BRANCHES.map((b) => ({ value: b.id, label: b.name }))]} />
        <Select ariaLabel="Department" value={f.dept ?? ""} onChange={(v) => setF({ ...f, dept: v || undefined })} options={[{ value: "", label: "All departments" }, ...DEPARTMENTS.map((x) => ({ value: x, label: x }))]} />
        <Select ariaLabel="Loan product" value={f.product ?? ""} onChange={(v) => setF({ ...f, product: v || undefined })} options={[{ value: "", label: "All products" }, ...PRODUCTS.map((p) => ({ value: p.id, label: p.label }))]} />
        <Select ariaLabel="AI provider" value={f.provider ?? ""} onChange={(v) => setF({ ...f, provider: v || undefined })} options={[{ value: "", label: "All AI providers" }, ...VENDORS.map((v) => ({ value: v.id, label: v.name }))]} />
        <Select ariaLabel="Model version" value={f.modelVersion ?? ""} onChange={(v) => setF({ ...f, modelVersion: v || undefined })} options={[{ value: "", label: "All model versions" }, ...MODEL_VERSIONS.filter((m) => m.systemId === "AIS-001" || m.systemId === "AIS-002").map((m) => ({ value: m.id, label: `${systemName(m.systemId).split(" ")[0]} v${m.version}` }))]} />
        {Object.values(f).some(Boolean) && <Btn kind="ghost" size="sm" onClick={() => setF({})}>Clear filters</Btn>}
      </div>
      {!d ? <ViewStatus v={v} what="the overview" /> : <>
      <div className="kpis">
        <Stat label="Monitored AI interactions" value={fmtNum(k.interactions)} sub="model runs, document AI, pricing, assistants" onClick={() => navigate("/app/ledger", { ai: "1" })} spark={d.series.map((x) => x.aiEvents)} help="Count of ledger events produced by AI systems in the selected period." />
        <Stat label="AI-assisted applications" value={fmtNum(k.aiApps)} sub={`${fmtPct(k.aiPct)} of ${fmtNum(k.apps)} applications`} onClick={() => navigate("/app/loans", q({}))} />
        <Stat label="AI recommendations" value={<span className="split"><b>{fmtNum(k.aiRec.approve)}</b> / <b>{fmtNum(k.aiRec.decline)}</b> / <b>{fmtNum(k.aiRec.refer)}</b></span>} sub="approve / decline / refer" onClick={() => navigate("/app/loans", q({ ai: "decline" }))} help="Original AI recommendations, before any human action." />
        <Stat label="Final decisions" value={<span className="split"><b>{fmtNum(k.final.approved + k.final.counteroffer)}</b> / <b>{fmtNum(k.final.declined)}</b></span>} sub={`approved (incl. ${k.final.counteroffer} counteroffers) / declined • ${k.final.pending} pending`} onClick={() => navigate("/app/loans", q({ final: "declined" }))} />
        <Stat label="Approval / denial rate" value={`${fmtPct(k.approvalRate)} / ${fmtPct(k.denialRate)}`} sub="of decided applications" spark={d.series.map((x) => x.approvalRate)} />
        <Stat label="Human override rate" value={fmtPct(k.overrideRate)} sub={`${fmtNum(k.directionalOverrides)} approve↔decline of ${fmtNum(k.aiRec.approve + k.aiRec.decline)}`} onClick={() => navigate("/app/oversight")} help="Directional overrides (AI approve → decline or decline → approve) as a share of AI approve/decline recommendations. Referrals resolved by staff are tracked separately." spark={d.series.map((x) => x.overrideRate)} />
        <Stat label="Potential fair lending disparities" value={k.fairOpen} tone={k.fairOpen ? "warn" : undefined} sub="open review signals, institution-wide" onClick={() => navigate("/app/fairness")} help="Open fair lending alerts. These are review signals for qualified personnel, not legal conclusions. An alert describes a pattern rather than one application, so the filters above do not apply." />
        <Stat label="Outstanding investigations" value={k.openInvestigations} sub="open complaints, institution-wide" onClick={() => navigate("/app/complaints")} />
        <Stat label="Policy exceptions" value={fmtNum(k.exceptions)} sub="approved in period" onClick={() => navigate("/app/loans", q({ exception: "1" }))} />
        <Stat label="Unresolved model risk alerts" value={k.modelAlerts} sub="institution-wide" tone={k.modelAlerts ? "warn" : undefined} onClick={() => navigate("/app/model-risk")} />
        <Stat label="Missing audit records" value={fmtNum(k.missing)} tone={k.missing ? "danger" : undefined} sub="expected events not captured" onClick={() => navigate("/app/ledger", { view: "coverage" })} />
        <Stat label="Audit coverage" value={fmtPct(k.coverage, 2)} sub="captured / expected decision events" onClick={() => navigate("/app/ledger", { view: "coverage" })} help="For each application LendTrace expects receipt, model execution, policy evaluation, human review where required, final decision and a notice for declines. Coverage = captured ÷ expected." />
        <Stat label="AI systems by risk tier" value={<span className="split">{k.riskCounts.slice().reverse().map((r) => <b key={r.label} title={r.label}>{r.value}</b>).reduce((a: any[], b, i) => (i ? [...a, " / ", b] : [b]), [])}</span>} sub="critical / high / moderate / low, institution-wide" onClick={() => navigate("/app/inventory")} />
        <Stat label="Avg. investigation time" value={isFinite(k.avgInvestigationDays) ? `${k.avgInvestigationDays.toFixed(1)} d` : "—"} sub="closed complaints, institution-wide" onClick={() => navigate("/app/complaints", { status: "closed" })} />
      </div>

      <div className="grid-2">
        <Card title="AI usage over time" sub="Monthly AI events and AI-assisted applications. Click a month to open its applications." help="AI events include model executions, document analysis, pricing recommendations and compliance/assistant interactions captured by connected (simulated) systems.">
          <LineChart labels={months} series={[{ name: "AI events", data: d.series.map((x) => x.aiEvents) }, { name: "Applications", data: d.series.map((x) => x.apps), color: "#0EA5E9" }]} onPoint={(i) => navigate("/app/loans", { month: d.series[i].month })} />
        </Card>
        <Card title="AI usage by department" sub="Share of AI events in period">
          <HBars items={d.byDept.slice(0, 8).map((x) => ({ label: x.label, value: x.value }))} onClick={(dept) => navigate("/app/ledger", { dept })} />
        </Card>
        <Card title="Approval and denial trends" sub="Final decisions by month">
          <BarChart labels={months} stacked series={[{ name: "Approved", data: d.series.map((x) => x.approvals), color: "#4F46E5" }, { name: "Declined", data: d.series.map((x) => x.denials), color: "#94A3B8" }]} onBar={(i, si) => navigate("/app/loans", { month: d.series[i].month, final: si ? "declined" : "approved" })} />
        </Card>
        <Card title="Human override trend" sub="Directional override rate by month" help="Spikes are prompts to look at documentation and reviewer patterns, not evidence of misconduct.">
          <LineChart labels={months} series={[{ name: "Override rate", data: d.series.map((x) => x.overrideRate), color: "#D97706" }]} fmt={(v) => (v * 100).toFixed(0) + "%"} onPoint={() => navigate("/app/oversight")} />
        </Card>
        <Card title="AI model performance by version" sub="UnderwriteIQ: AI approval rate, override rate and AUC on simulated 12-month outcomes" help="AUC uses simulated repayment outcomes for approved loans older than 12 months; recent versions lack outcome history. Approval-rate changes are indicators, not proof of drift.">
          <table className="tbl tbl-dense"><thead><tr><th>Version</th><th style={{ textAlign: "right" }}>Decided</th><th style={{ textAlign: "right" }}>AI approve</th><th style={{ textAlign: "right" }}>Override</th><th style={{ textAlign: "right" }}>AUC*</th></tr></thead>
            <tbody>{d.perf.map((p) => <tr key={p.label} className="clickable" onClick={() => navigate("/app/model-risk", { system: "AIS-001" })}><td><strong>{p.label}</strong></td><td style={{ textAlign: "right" }}>{fmtNum(p.n)}</td><td style={{ textAlign: "right" }}>{fmtPct(p.approval)}</td><td style={{ textAlign: "right" }}>{fmtPct(p.override)}</td><td style={{ textAlign: "right" }}>{p.auc ? p.auc.toFixed(3) : <span className="muted xs">insufficient outcomes</span>}</td></tr>)}</tbody></table>
          <BarChart height={140} labels={d.perf.map((p) => p.label)} series={[{ name: "AI approve", data: d.perf.map((p) => p.approval) }, { name: "Override", data: d.perf.map((p) => p.override), color: "#D97706" }]} fmt={(v) => (v * 100).toFixed(0) + "%"} />
        </Card>
        <Card title="Risk distribution" sub="AI systems by risk classification, institution-wide">
          <Donut items={d.risk.slice().reverse().map((r, i) => ({ label: r.label[0].toUpperCase() + r.label.slice(1), value: r.value, color: ["#B91C1C", "#D97706", "#4F46E5", "#94A3B8"][i] }))} center={<><b>{d.aiSystems}</b><span>systems</span></>} onClick={(l) => navigate("/app/inventory", { risk: l.toLowerCase() })} />
        </Card>
        <Card title="Open investigations & incidents by severity" sub="Institution-wide: the filters above do not apply">
          <BarChart labels={d.sev.map((x) => x.label)} stacked series={[{ name: "Complaints", data: d.sev.map((x) => x.complaints), color: "#4F46E5" }, { name: "Incidents", data: d.sev.map((x) => x.incidents), color: "#E11D48" }]} onBar={(_, si) => navigate(si ? "/app/incidents" : "/app/complaints")} />
        </Card>
        <Card title="Audit record completeness" sub="Captured ÷ expected decision events by application month" help="Coverage dips identify months where source systems did not send expected events.">
          <LineChart labels={d.cov.byMonth.map((x) => monthLabel(x.month))} series={[{ name: "Coverage", data: d.cov.byMonth.map((x) => x.pct), color: "#4F46E5" }]} yMin={0.9} yMax={1} fmt={(v) => (v * 100).toFixed(1) + "%"} refLine={{ y: 0.99, label: "99% target" }} onPoint={() => navigate("/app/ledger", { view: "coverage" })} />
        </Card>
      </div>

      </>}
      <Card id="alerts" title="Alerts & review signals" sub="Institution-wide: the filters above do not apply. Generated by deterministic monitoring rules over recorded data. Each requires human review." actions={<Tabs value={alertTab} onChange={setAlertTab} tabs={[{ id: "open", label: "Open", count: allAlerts.filter((a) => a.status !== "closed").length }, { id: "closed", label: "Closed", count: allAlerts.filter((a) => a.status === "closed").length }, { id: "all", label: "All" }]} />}>
        <div className="alert-list">{alerts.slice(0, exec ? 8 : 40).map((a) => <AlertRow key={a.id} a={a} />)}</div>
      </Card>

      {!exec ? <Card title="Curated demonstration cases" sub="Synthetic applications that illustrate common governance situations">
        <div className="cases">{demo.map((l) => <a key={l.id} className="case" href={`#/app/loans/${l.id}`}><div className="row gap-s"><LoanLink id={l.id} /><OutcomeBadge v={l.final} /></div><div className="sm">{l.scenario}</div></a>)}</div>
      </Card> : <Callout tone="info" title="Executive view">Borrower-level detail is limited for the executive role. Aggregate metrics, alerts and board reporting remain available.</Callout>}
      <p className="muted xs foot-note">All institutions, people, vendors and applicants are synthetic. Integrations are simulated. LendTrace is a governance and evidence tool — it does not make credit decisions and is not a substitute for compliance personnel, legal counsel or independent model validation. <Badge tone="violet">Prototype</Badge></p>
    </div>
  );
}
