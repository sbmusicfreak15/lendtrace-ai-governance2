import { useMemo, useState } from "react";
import { useApp, useRoute, navigate } from "../ctx";
import { PageHeader, Card, Btn, Select, Badge, Callout, Tabs, LineChart, BarChart, Field, KV, HBars } from "../components";
import { StatusBadge } from "../domain";
import { modelRisk, decided, GROUPS } from "../../data/analytics";
import { MODEL_VERSIONS, systemName, REASON_CODES } from "../../data/reference";
import { fmtPct, fmtDate, monthLabel, fmtNum, mean, DEMO_NOW, DAY } from "../../lib/core";
import { AlertRow } from "./shared";

export function ModelRiskPage() {
  const app = useApp(); const { s } = app; const { query } = useRoute();
  const sys = query.system ?? "AIS-001";
  const [tab, setTab] = useState(query.tab ?? "monitor");
  const mr = useMemo(() => modelRisk(s, sys, s.thresholds), [s, sys]);
  const vers = mr.rows.filter((r) => r.n > 0);
  const [a, setA] = useState<string>(""); const [b, setB] = useState<string>("");
  const va = vers.find((r) => r.mv.id === (a || vers[vers.length - 2]?.mv.id)) ?? vers[0], vb = vers.find((r) => r.mv.id === (b || vers[vers.length - 1]?.mv.id)) ?? vers[vers.length - 1];
  const markers = MODEL_VERSIONS.filter((m) => m.systemId === sys).map((m) => ({ i: mr.trend.findIndex((t) => t.month === new Date(m.deployedAt).toISOString().slice(0, 7)), label: "v" + m.version })).filter((m) => m.i > 0);
  const alerts = s.alerts.filter((x) => x.category === "model_risk");
  return (
    <div className="page">
      <PageHeader title="Model Risk & Performance" sub="Version history, validation, recommendation distributions, overrides, input stability and simulated outcome performance. Changes are indicators requiring review — not proof of drift." actions={<Select ariaLabel="AI system" value={sys} onChange={(v) => navigate("/app/model-risk", { system: v })} options={[{ value: "AIS-001", label: "UnderwriteIQ Consumer Credit" }, { value: "AIS-002", label: "MortgageAssist AUS Connector" }, { value: "AIS-003", label: "DocuLens Income Verification" }, { value: "AIS-004", label: "PriceOptima Loan Pricing" }]} />} />
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "monitor", label: "Monitoring" }, { id: "compare", label: "Before / after update" }, { id: "sandbox", label: "Testing sandbox" }, { id: "alerts", label: "Alerts", count: alerts.filter((x) => x.status !== "closed").length }]} />
      {tab === "monitor" && (sys === "AIS-003" || sys === "AIS-004" ? <AuxModel sys={sys} /> : <>
        <Card title="Monitoring indicators" sub={`Latest version vs prior version. Thresholds are configurable (PSI ≥ ${s.thresholds.psiAlert}, approval shift ≥ ${(s.thresholds.approvalShiftPp * 100).toFixed(0)} pp, override ≥ ${(s.thresholds.overrideRateAlert * 100).toFixed(0)}%).`}>
          <div className="indicators">{mr.indicators.map((i) => <div key={i.label} className={"ind ind-" + i.status}><div className="xs muted">{i.label}</div><div className="ind-v">{i.value}</div><Badge tone={i.status === "review" ? "amber" : "slate"}>{i.status === "review" ? "Review" : "Within threshold"}</Badge><div className="xs muted">{i.note}</div></div>)}</div>
        </Card>
        <Card title="Model versions" sub="Deployment, validation and recommendation behavior by version" pad={false}>
          <div className="tbl-scroll"><table className="tbl tbl-dense"><thead><tr><th>Version</th><th>Deployed</th><th>Validation</th><th style={{ textAlign: "right" }}>Decided</th><th style={{ textAlign: "right" }}>AI approve</th><th style={{ textAlign: "right" }}>Decline</th><th style={{ textAlign: "right" }}>Refer</th><th style={{ textAlign: "right" }}>Override</th><th style={{ textAlign: "right" }}>PSI credit</th><th style={{ textAlign: "right" }}>PSI score</th><th style={{ textAlign: "right" }}>AUC*</th><th style={{ textAlign: "right" }}>12m default*</th><th style={{ textAlign: "right" }}>Missing exec.</th><th style={{ textAlign: "right" }}>p95 latency</th></tr></thead>
            <tbody>{mr.rows.map((r) => <tr key={r.mv.id}><td><strong>v{r.mv.version}</strong><div className="xs muted">{r.mv.changeSummary}</div></td><td>{fmtDate(r.mv.deployedAt)}</td><td><StatusBadge v={r.mv.validation === "validated" ? "approved" : r.mv.validation} /></td><td style={{ textAlign: "right" }}>{fmtNum(r.n)}</td><td style={{ textAlign: "right" }}>{fmtPct(r.approve)}</td><td style={{ textAlign: "right" }}>{fmtPct(r.decline)}</td><td style={{ textAlign: "right" }}>{fmtPct(r.refer)}</td><td style={{ textAlign: "right" }}>{fmtPct(r.override)}</td><td style={{ textAlign: "right" }}>{r.psiCredit?.toFixed(3) ?? "base"}</td><td style={{ textAlign: "right" }}>{r.psiScore?.toFixed(3) ?? (sys === "AIS-002" ? "n/a" : "base")}</td><td style={{ textAlign: "right" }}>{r.auc?.toFixed(3) ?? <span className="xs muted">insufficient</span>}</td><td style={{ textAlign: "right" }}>{r.outcomes ? fmtPct(r.defaultRate) : "—"}</td><td style={{ textAlign: "right" }}>{fmtPct(r.missingExec)}</td><td style={{ textAlign: "right" }}>{sys === "AIS-002" ? r.latency + " s" : r.latency.toFixed(1) + " s"}</td></tr>)}</tbody></table></div>
          <p className="muted xs pad">*Performance metrics use simulated 12-month repayment outcomes for approved applications only (rank-ordering of the vendor score vs. simulated default). They are distinct from approval rates. Versions deployed within 12 months lack outcome history. {sys === "AIS-002" && "MortgageAssist provides findings without a numeric score; score-based metrics are not computed."}</p>
        </Card>
        <div className="grid-2">
          <Card title="AI approval and override rate by month" sub="Version deployments marked"><LineChart labels={mr.trend.map((t) => monthLabel(t.month))} series={[{ name: "AI approve rate", data: mr.trend.map((t) => t.approve) }, { name: "Override rate", data: mr.trend.map((t) => t.override), color: "#D97706" }]} fmt={(v) => (v * 100).toFixed(0) + "%"} yMax={1} markers={markers} /></Card>
          <Card title="Input data quality (latest version)"><KV rows={[["Thin-file applicants", fmtPct(vers[vers.length - 1]?.thinFile)], ["Income document variance > 5%", fmtPct(vers[vers.length - 1]?.docMismatch)], ["Missing execution records", fmtPct(vers[vers.length - 1]?.missingExec)], ["Error rate (simulated integration)", fmtPct(vers[vers.length - 1]?.errorRate, 2)], ["Mean credit score", fmtNum(Math.round(mean(s.loans.filter((l) => l.modelVersionId === vers[vers.length - 1]?.mv.id).map((l) => l.score))))]]} /></Card>
        </div>
      </>)}
      {tab === "compare" && va && vb && <>
        <div className="filters"><Select ariaLabel="Before" value={va.mv.id} onChange={setA} options={vers.map((r) => ({ value: r.mv.id, label: `Before: v${r.mv.version}` }))} /><Select ariaLabel="After" value={vb.mv.id} onChange={setB} options={vers.map((r) => ({ value: r.mv.id, label: `After: v${r.mv.version}` }))} /></div>
        <div className="grid-2">
          <Card title="Recommendation distribution"><BarChart labels={["Approve", "Refer", "Decline"]} series={[{ name: `v${va.mv.version}`, data: [va.approve, va.refer, va.decline], color: "#94A3B8" }, { name: `v${vb.mv.version}`, data: [vb.approve, vb.refer, vb.decline], color: "#4F46E5" }]} fmt={(v) => (v * 100).toFixed(0) + "%"} /></Card>
          <Card title="Top adverse reason code (share of non-approvals)"><div className="grid-2"><div><h4>v{va.mv.version}</h4><HBars items={va.reasonMix.slice(0, 6).map((x) => ({ label: `${x.code} ${REASON_CODES[x.code] ?? ""}`, value: x.share }))} fmt={(v) => fmtPct(v)} max={0.7} /></div><div><h4>v{vb.mv.version}</h4><HBars items={vb.reasonMix.slice(0, 6).map((x) => ({ label: `${x.code} ${REASON_CODES[x.code] ?? ""}`, value: x.share }))} fmt={(v) => fmtPct(v)} max={0.7} /></div></div></Card>
        </div>
        <Card title="Change summary"><KV cols={2} rows={[["AI approval rate", `${fmtPct(va.approve)} → ${fmtPct(vb.approve)} (${((vb.approve - va.approve) * 100).toFixed(1)} pp)`], ["Directional override rate", `${fmtPct(va.override)} → ${fmtPct(vb.override)}`], ["Population stability (credit score)", vb.psiCredit?.toFixed(3) ?? "—"], ["Score distribution PSI", vb.psiScore?.toFixed(3) ?? "—"], ["Documented change", vb.mv.changeSummary], ["Validation", vb.mv.validation.replace(/_/g, " ")]]} />
          {sys === "AIS-001" && <Callout tone="warn" title="Observed after v2.5">A new top reason code (R10 “limited time at current residence”) appears after the update, overrides rose at Riverside, and AI approval rates fell for Cohort B. These are signals to review with the model owner and fair lending team — <a href="#/app/fairness?product=personal&stage=compare&from=2026-04-01">open fair lending analysis</a>.</Callout>}
        </Card>
      </>}
      {tab === "sandbox" && <Sandbox />}
      {tab === "alerts" && <div className="alert-list">{alerts.map((x) => <AlertRow key={x.id} a={x} />)}</div>}
    </div>
  );
}

function AuxModel({ sys }: { sys: string }) {
  const app = useApp(); const { s } = app;
  if (sys === "AIS-003") {
    const ls = s.loans.filter((l) => l.docAnalysis);
    const months = Array.from(new Set(ls.map((l) => new Date(l.appAt).toISOString().slice(0, 7)))).sort();
    return <div className="grid-2"><Card title="DocuLens extraction variance by month" sub="Share of documents where extracted income differs from stated by > 5%"><LineChart labels={months.map(monthLabel)} series={[{ name: "Variance > 5%", data: months.map((m) => { const x = ls.filter((l) => new Date(l.appAt).toISOString().startsWith(m)); return x.filter((l) => l.docAnalysis!.mismatchPct > 5).length / Math.max(1, x.length); }) }]} fmt={(v) => (v * 100).toFixed(1) + "%"} /></Card>
      <Card title="Versions"><KV rows={MODEL_VERSIONS.filter((m) => m.systemId === sys).map((m) => [`v${m.version}`, `${fmtDate(m.deployedAt)} • ${m.validation.replace(/_/g, " ")} • ${m.changeSummary}`])} /><p className="muted xs">Vendor confidence values are field-extraction confidence as defined by the vendor; they are not credit metrics.</p></Card></div>;
  }
  const ls = s.loans.filter((l) => l.recApr != null && l.pricingVersionId);
  const changed = ls.filter((l) => l.apr !== l.recApr);
  return <div className="grid-2"><Card title="PriceOptima — recommendations vs final APR"><KV rows={[["Priced approvals", fmtNum(ls.length)], ["Final APR differs from recommendation", `${fmtNum(changed.length)} (${fmtPct(changed.length / Math.max(1, ls.length))})`], ["Mean reduction when changed", changed.length ? (mean(changed.map((l) => l.recApr! - l.apr!))).toFixed(2) + " pts" : "—"]]} /></Card>
    <Card title="Validation"><KV rows={MODEL_VERSIONS.filter((m) => m.systemId === sys).map((m) => [`v${m.version}`, <span>{fmtDate(m.deployedAt)} • <StatusBadge v={m.validation === "validated" ? "approved" : m.validation} /> • last validated {fmtDate(m.validatedAt)}</span>])} /><Callout tone="warn">v1.9 has been in production since Feb 2026 with an expired annual validation. Tracked as an incident.</Callout></Card></div>;
}

function Sandbox() {
  const app = useApp(); const { s } = app; const agg = app.can("view_fairness_aggregate");
  const [cfg, setCfg] = useState({ approve: 650, decline: 575, residence: "on", maxDti: 50 });
  const [ran, setRan] = useState<null | ReturnType<typeof run>>(null);
  function run() {
    const ls = s.loans.filter((l) => decided(l) && l.aiSystemId === "AIS-001" && l.appAt > DEMO_NOW - 365 * DAY && l.aiScore != null);
    const pd = (l: typeof ls[number]) => 1 / (1 + Math.exp(-(-3.0 - (l.score - 680) / 38 + (l.dti - 36) / 11 + l.delinq24 * 0.45 + (l.thinFile ? 0.3 : 0))));
    const res = ls.map((l) => {
      let sc = l.aiScore!;
      const v25 = l.modelVersionId === "MV-001-25";
      if (v25 && cfg.residence === "off") sc += l.residenceYears < 2 ? 140 : l.residenceYears < 4 ? 40 : 0;
      if (!v25 && cfg.residence === "on") sc -= l.residenceYears < 2 ? 140 : l.residenceYears < 4 ? 40 : 0;
      const rec = l.dti > cfg.maxDti ? "decline" : sc >= cfg.approve ? "approve" : sc < cfg.decline ? "decline" : "refer";
      return { l, rec, pd: pd(l) };
    });
    const appr = res.filter((r) => r.rec === "approve");
    const byG = GROUPS.cohort.map((g) => { const x = res.filter((r) => r.l.mon.cohort === g); return { g, rate: x.filter((r) => r.rec === "approve").length / Math.max(1, x.length), n: x.length }; });
    const ref = byG[0].rate;
    return { n: res.length, approve: appr.length / res.length, refer: res.filter((r) => r.rec === "refer").length / res.length, decline: res.filter((r) => r.rec === "decline").length / res.length, expDefault: mean(appr.map((r) => r.pd)), byG: byG.map((x) => ({ ...x, ratio: x.rate / ref })), baseApprove: res.filter((r) => r.l.aiRec === "approve").length / res.length };
  }
  return <div className="stack">
    <Callout tone="sim" title="Synthetic sandbox — no effect on lending decisions">Evaluates a proposed UnderwriteIQ configuration against the last 12 months of synthetic applications using stored vendor scores. Results are estimates on synthetic data and are never written to the ledger as decisions. A real implementation would run vendor challenger models in an isolated environment.</Callout>
    <Card title="Proposed configuration">
      <div className="grid-4">
        <Field label="Approve threshold (score ≥)"><input className="inp" type="number" value={cfg.approve} onChange={(e) => setCfg({ ...cfg, approve: +e.target.value })} /></Field>
        <Field label="Decline threshold (score <)"><input className="inp" type="number" value={cfg.decline} onChange={(e) => setCfg({ ...cfg, decline: +e.target.value })} /></Field>
        <Field label="Residence-stability feature"><Select value={cfg.residence} onChange={(v) => setCfg({ ...cfg, residence: v })} options={[{ value: "on", label: "Enabled (v2.5 behavior)" }, { value: "off", label: "Disabled" }]} /></Field>
        <Field label="Hard DTI cap (%)"><input className="inp" type="number" value={cfg.maxDti} onChange={(e) => setCfg({ ...cfg, maxDti: +e.target.value })} /></Field>
      </div>
      <Btn kind="primary" icon="play" onClick={() => setRan(run())}>Evaluate on synthetic data</Btn>
    </Card>
    {ran && <div className="grid-2">
      <Card title="Outcome estimate" sub={`${fmtNum(ran.n)} synthetic applications`}><KV rows={[["Approve / refer / decline", `${fmtPct(ran.approve)} / ${fmtPct(ran.refer)} / ${fmtPct(ran.decline)}`], ["Production AI approval rate (same apps)", fmtPct(ran.baseApprove)], ["Expected 12-month default among approvals (synthetic model)", fmtPct(ran.expDefault, 2)]]} /></Card>
      <Card title="Approval-rate ratio by cohort (aggregate)">{agg ? <table className="tbl tbl-dense"><thead><tr><th>Group</th><th style={{ textAlign: "right" }}>n</th><th style={{ textAlign: "right" }}>Approve</th><th style={{ textAlign: "right" }}>Ratio vs Cohort A</th></tr></thead><tbody>{ran.byG.map((x) => <tr key={x.g} className={x.ratio < s.thresholds.airReview ? "row-flag" : ""}><td>{x.g}</td><td style={{ textAlign: "right" }}>{x.n}</td><td style={{ textAlign: "right" }}>{fmtPct(x.rate)}</td><td style={{ textAlign: "right" }}>{x.ratio.toFixed(2)}</td></tr>)}</tbody></table> : <p className="muted sm">Aggregate fairness statistics not available to your role.</p>}<p className="muted xs">Pre-deployment fairness testing on synthetic data; not a legal determination.</p></Card>
    </div>}
  </div>;
}
