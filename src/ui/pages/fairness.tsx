import { useMemo, useState } from "react";
import { useApp, useRoute, navigate } from "../ctx";
import { PageHeader, Card, Btn, Select, Badge, Callout, Tabs, LineChart, BarChart, Table, Mono, Help, Modal, PALETTE } from "../components";
import { ClassBadge, LoanLink, OutcomeBadge } from "../domain";
import { fairness, fairnessTrend, divergentPairs, filterLoans, reasonDistribution, METRICS, GROUPS, REFERENCE, type Attr, type Metric, type Stage, type Control } from "../../data/analytics";
import { BRANCHES, PRODUCTS, REASON_CODES, branchName, productLabel } from "../../data/reference";
import { SCENARIOS } from "../../data/generate";
import { fmtPct, fmtDate, DATA_START } from "../../lib/core";
import { AlertRow, IncidentModal } from "./shared";
import { SideBySide } from "./loans";
import type { Loan } from "../../data/types";

const SCENARIO_Q: Record<string, Record<string, string>> = {
  S1: { product: "personal", stage: "compare", from: "2026-04-01", attr: "cohort" },
  S2: { product: "auto", branch: "northgate", stage: "compare", from: "2025-09-01", attr: "cohort", ref: "Cohort A" },
  S3: { product: "personal", branch: "riverside", stage: "compare", from: "2026-04-01", attr: "cohort" },
  S4: { stage: "final", metric: "denial", to: "2026-03-31", control: "product", attr: "cohort" },
  S5: { product: "heloc", attr: "ageBand", stage: "final" },
};

export function FairnessPage() {
  const app = useApp(); const { s } = app; const { query } = useRoute();
  const prot = app.can("view_protected");
  const set = (patch: Record<string, string | undefined>) => navigate("/app/fairness", { ...query, ...patch });
  const attr = (query.attr as Attr) || "cohort"; const metric = (query.metric as Metric) || (query.tab ? "approval" : "approval");
  const stage = (query.stage as Stage | "compare") || "compare"; const control = (query.control as Control) || "none";
  const ref = query.ref || REFERENCE[attr];
  const from = query.from ? Date.parse(query.from) : undefined; const to = query.to ? Date.parse(query.to) + 86399999 : undefined;
  const [tab, setTab] = useState(query.tab ?? "analysis");
  const [pair, setPair] = useState<{ a: Loan; b: Loan } | null>(null);
  const [inc, setInc] = useState(false);
  const loans = useMemo(() => filterLoans(s.loans, { product: query.product, branch: query.branch, from, to }), [s, query.product, query.branch, from, to]);
  const th = s.thresholds;
  const ai = useMemo(() => fairness(s, { loans, attr, metric, stage: "ai", control, ref, th }), [s, loans, attr, metric, control, ref, th]);
  const fin = useMemo(() => fairness(s, { loans, attr, metric, stage: "final", control, ref, th }), [s, loans, attr, metric, control, ref, th]);
  const primary = stage === "ai" ? ai : fin;
  const trend = useMemo(() => fairnessTrend(s, loans, attr, metric, stage === "ai" ? "ai" : "final"), [s, loans, attr, metric, stage]);
  const pairs = useMemo(() => (tab === "pairs" && prot ? divergentPairs(s, loans, 40) : []), [tab, s, loans, prot]);
  const md = METRICS.find((m) => m.id === metric)!;
  const fmtV = (v: number) => (md.kind === "rate" ? fmtPct(v) : isFinite(v) ? v.toFixed(2) : "—");
  const stageApplicable = ["approval", "denial"].includes(metric);
  const alerts = s.alerts.filter((a) => a.category === "fair_lending");
  const reasons = useMemo(() => reasonDistribution(loans, attr), [loans, attr]);
  return (
    <div className="page">
      <PageHeader title="Fair Lending Intelligence" sub="Cohort comparisons for AI-assisted and human decisions with denominators, ratios, significance, small-sample warnings and controlled comparisons. Findings are review signals for qualified personnel." actions={app.can("manage_incidents") ? <Btn onClick={() => setInc(true)}>Escalate as incident</Btn> : undefined} />
      <Callout tone="warn" title="How to read this page">
        <strong>Descriptive</strong> statistics compare raw rates. <strong>Controlled</strong> comparisons weight differences within strata of legitimate underwriting characteristics (product, score band, DTI band). Neither establishes <strong>causation</strong> or unlawful discrimination; a qualified reviewer documents any finding. Monitoring data is synthetic, restricted and never a decision input. Characteristics are not inferred from names, addresses or other proxies.
      </Callout>
      <div className="scenarios">{SCENARIOS.map((sc) => <button key={sc.id} className="scn" onClick={() => { setTab("analysis"); navigate("/app/fairness", SCENARIO_Q[sc.id]); }} title={sc.detail}><Badge tone="violet">{sc.id}</Badge><span>{sc.title}</span></button>)}</div>
      <div className="filters">
        <Select ariaLabel="Product" value={query.product ?? ""} onChange={(v) => set({ product: v || undefined })} options={[{ value: "", label: "All products" }, ...PRODUCTS.map((p) => ({ value: p.id, label: p.label }))]} />
        <Select ariaLabel="Branch" value={query.branch ?? ""} onChange={(v) => set({ branch: v || undefined })} options={[{ value: "", label: "All branches" }, ...BRANCHES.map((b) => ({ value: b.id, label: b.name }))]} />
        <label className="inline-f"><span className="xs muted">From</span><input type="date" className="inp" value={query.from ?? ""} min={new Date(DATA_START).toISOString().slice(0, 10)} onChange={(e) => set({ from: e.target.value || undefined })} /></label>
        <label className="inline-f"><span className="xs muted">To</span><input type="date" className="inp" value={query.to ?? ""} onChange={(e) => set({ to: e.target.value || undefined })} /></label>
        <Select ariaLabel="Monitoring attribute" value={attr} onChange={(v) => set({ attr: v, ref: undefined })} options={[{ value: "cohort", label: "Cohort (race/ethnicity proxy-free, synthetic)" }, { value: "ageBand", label: "Age band" }, { value: "sex", label: "Sex" }]} />
        <Select ariaLabel="Reference group" value={ref} onChange={(v) => set({ ref: v })} options={GROUPS[attr].map((g) => ({ value: g, label: `Reference: ${g}` }))} />
        <Select ariaLabel="Metric" value={metric} onChange={(v) => set({ metric: v })} options={METRICS.map((m) => ({ value: m.id, label: m.label }))} />
        <Select ariaLabel="Stage" value={stage} onChange={(v) => set({ stage: v })} options={[{ value: "compare", label: "AI vs final (compare)" }, { value: "ai", label: "AI recommendation" }, { value: "final", label: "Final decision" }]} />
        <Select ariaLabel="Control for" value={control} onChange={(v) => set({ control: v })} options={[{ value: "none", label: "No controls (descriptive)" }, { value: "product", label: "Control: product" }, { value: "score", label: "Control: score band" }, { value: "product_score", label: "Control: product + score" }, { value: "product_score_dti", label: "Control: product + score + DTI" }]} />
        {Object.keys(query).length > 0 && <Btn size="sm" kind="ghost" onClick={() => navigate("/app/fairness")}>Reset</Btn>}
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "analysis", label: "Cohort analysis" }, { id: "pairs", label: "Comparative loan analysis" }, { id: "reasons", label: "Adverse action reasons" }, { id: "alerts", label: "Fair lending alerts", count: alerts.filter((a) => a.status !== "closed").length }]} />
      {tab === "analysis" && <>
        <div className="row gap-s wrap mb"><Badge tone="slate">{primary.total.toLocaleString()} decided applications</Badge><Badge tone={primary.missingPct > 0.1 ? "amber" : "slate"} title="Monitoring information not provided">{fmtPct(primary.missingPct)} monitoring info not provided ({primary.notProvided})</Badge><Badge tone="slate">Review thresholds: ratio &lt; {th.airReview}, |diff| ≥ {(th.ppReview * 100).toFixed(0)} pp, p &lt; {th.pValue}, min n {th.minSample}</Badge>{app.can("manage_settings") && <a className="xs" href="#/app/admin?tab=thresholds">Configure</a>}</div>
        {stage === "compare" && stageApplicable ? <div className="grid-2">
          <StatTable title="AI recommendation stage" r={ai} fmtV={fmtV} />
          <StatTable title="Final decision stage (after human review)" r={fin} fmtV={fmtV} />
          <Card title="AI recommendation vs final decision" sub={`${md.label} by group`} help="Compare how the observable disparity changes between the model's recommendation and the final human-reviewed decision. Human review can introduce, amplify or reduce differences.">
            <BarChart labels={GROUPS[attr]} series={[{ name: "AI recommendation", data: ai.groups.map((g) => g.value), color: "#94A3B8" }, { name: "Final decision", data: fin.groups.map((g) => g.value), color: "#4F46E5" }]} fmt={(v) => fmtV(v)} />
            <div className="ratio-compare">{GROUPS[attr].filter((g) => g !== ref).map((g) => { const a = ai.groups.find((x) => x.group === g)!, f = fin.groups.find((x) => x.group === g)!; const delta = (f.ratio ?? 0) - (a.ratio ?? 0); return <div key={g}><strong>{g}</strong><span>ratio {a.ratio?.toFixed(2) ?? "—"} → {f.ratio?.toFixed(2) ?? "—"}</span><Badge tone={Math.abs(delta) < 0.02 ? "slate" : delta > 0 ? "indigo" : "amber"}>{Math.abs(delta) < 0.02 ? "little change" : delta > 0 ? "human review reduced gap" : "human review widened gap"}</Badge></div>; })}</div>
          </Card>
          <TrendCard trend={trend} attr={attr} fmtV={fmtV} ref_={ref} title={`Trend — final decision ${md.label.toLowerCase()}`} />
        </div> : <div className="grid-2">
          <StatTable title={`${stage === "ai" && stageApplicable ? "AI recommendation" : "Final decision"} — ${md.label}`} r={stage === "ai" ? ai : fin} fmtV={fmtV} />
          <TrendCard trend={trend} attr={attr} fmtV={fmtV} ref_={ref} title={`Quarterly trend — ${md.label}`} />
        </div>}
        <Card title="Controlled comparison" sub={control === "none" ? "Choose a control to compare within strata of legitimate underwriting characteristics." : `Weighted difference vs ${ref} within strata (${control.replace(/_/g, " + ")}).`} help="Mantel–Haenszel-style weighting: differences are computed within each stratum with at least 3 applicants per group and combined with weights n₁n₂/(n₁+n₂). This reduces confounding by the controlled factors but cannot rule out others, and is not causal.">
          {control === "none" ? <p className="muted sm">Descriptive view only. Try “Control: product” with scenario S4 to see an apparent disparity shrink.</p> :
            <table className="tbl"><thead><tr><th>Group</th><th>Descriptive diff</th><th>Controlled diff</th><th>Strata used</th><th>Applications used</th><th>Interpretation</th></tr></thead><tbody>{primary.controlled.map((c) => { const g = primary.groups.find((x) => x.group === c.group)!; const shrink = Math.abs(c.diff) < Math.abs(g.diff) * 0.5; return <tr key={c.group}><td>{c.group}</td><td>{md.kind === "rate" ? (g.diff * 100).toFixed(1) + " pp" : g.diff.toFixed(2)}</td><td><strong>{md.kind === "rate" ? (c.diff * 100).toFixed(1) + " pp" : c.diff.toFixed(2)}</strong></td><td>{c.strata}</td><td>{c.usedN.toLocaleString()}</td><td className="sm">{!isFinite(c.diff) ? "Insufficient overlap" : shrink ? "Gap largely explained by controlled factors" : "Gap persists after controls — requires investigation"}</td></tr>; })}</tbody></table>}
        </Card>
      </>}
      {tab === "pairs" && (prot ? <Card title="Applications with similar legitimate characteristics but different outcomes" sub="Same product and policy version; score within 12, DTI within 2.5 points, income within 20%, same delinquency count. Select a pair to inspect side by side." pad={false}>
        <Table rows={pairs} rowKey={(p) => p.a.id + p.b.id} onRow={(p) => setPair({ a: p.a, b: p.b })} dense pageSize={15}
          cols={[{ key: "a", label: "Declined", render: (p) => <Mono>{p.a.id}</Mono> }, { key: "b", label: "Approved", render: (p) => <Mono>{p.b.id}</Mono> }, { key: "p", label: "Product", render: (p) => productLabel(p.a.product) }, { key: "s", label: "Score (declined/approved)", render: (p) => `${p.a.score} / ${p.b.score}` }, { key: "d", label: "DTI", render: (p) => `${p.a.dti} / ${p.b.dti}` }, { key: "ai", label: "AI recs", render: (p) => <span className="row gap-xs"><OutcomeBadge v={p.a.aiRec} /><OutcomeBadge v={p.b.aiRec} /></span> }, { key: "h", label: "Human", render: (p) => `${p.a.reviewStatus} / ${p.b.reviewStatus}` }, { key: "c", label: "Cohorts (restricted)", render: (p) => `${p.a.mon[attr]} / ${p.b.mon[attr]}` }, { key: "r", label: "Declined reason", render: (p) => <span className="xs">{p.a.finalReasons.map((r) => r.code).join(", ")}</span> }]} />
      </Card> : <Callout tone="info" title="Loan-level comparison restricted">Your role can view aggregate fair lending statistics but not loan-level monitoring data. Compliance officers and auditors can compare individual applications.</Callout>)}
      {tab === "reasons" && <Card title="Principal decline reasons by group" sub="Share of declined applications in each group citing each reason">
        <table className="tbl"><thead><tr><th>Reason</th>{GROUPS[attr].map((g) => <th key={g} style={{ textAlign: "right" }}>{g}</th>)}</tr></thead><tbody>{Object.entries(reasons).sort().map(([code, m]) => { const tot = (g: string) => loans.filter((l) => l.final === "declined" && l.mon[attr] === g).length; return <tr key={code}><td>{code} — {REASON_CODES[code]}</td>{GROUPS[attr].map((g) => <td key={g} style={{ textAlign: "right" }}>{fmtPct((m[g] || 0) / Math.max(1, tot(g)))}</td>)}</tr>; })}</tbody></table>
        <p className="muted xs">A reason that is cited much more often for one group (e.g. R10 “limited time at residence” after UnderwriteIQ v2.5) can indicate a model feature acting as a proxy and should be reviewed with the model owner.</p>
      </Card>}
      {tab === "alerts" && <div className="alert-list">{alerts.map((a) => <AlertRow key={a.id} a={a} />)}</div>}
      <Modal open={!!pair} onClose={() => setPair(null)} title="Side-by-side comparison" wide footer={<><Btn onClick={() => navigate(`/app/loans/${pair?.a.id}`)}>Open declined application</Btn><Btn onClick={() => navigate(`/app/loans/${pair?.b.id}`)}>Open approved application</Btn></>}>{pair && <SideBySide a={pair.a} b={pair.b} prot={prot} />}</Modal>
      {inc && <IncidentModal onClose={() => setInc(false)} preset={{ type: "Potential fair lending disparity", title: `Potential disparity — ${productLabel(query.product ?? "all products")}${query.branch ? ", " + branchName(query.branch) : ""} (${md.label.toLowerCase()}, ${attr})` }} />}
    </div>
  );
}

function StatTable({ title, r, fmtV }: { title: string; r: ReturnType<typeof fairness>; fmtV: (v: number) => string }) {
  return <Card title={title} sub={`Reference group: ${r.ref}`}>
    <table className="tbl tbl-dense stat-tbl"><thead><tr><th>Group</th><th style={{ textAlign: "right" }}>n</th><th style={{ textAlign: "right" }}>{r.metric.kind === "rate" ? "Rate" : "Mean"}</th><th style={{ textAlign: "right" }}>Diff</th><th style={{ textAlign: "right" }}>Ratio<Help text={r.metric.kind === "rate" ? (r.metric.lowerIsWorse ? "Group rate ÷ reference rate (adverse impact ratio). Below the threshold triggers review." : "Reference rate ÷ group rate, so values below 1 indicate the group experiences the adverse outcome more often.") : "Group mean ÷ reference mean."} /></th><th style={{ textAlign: "right" }}>p<Help text="Two-sided two-proportion z-test (rates) or Welch normal approximation (means). Not adjusted for multiple comparisons." /></th><th>Signal</th></tr></thead>
      <tbody>{r.groups.map((g) => <tr key={g.group} className={g.classification === "potential_disparity" ? "row-flag" : ""}><td><strong>{g.group}</strong>{g.small && <Badge tone="amber" title="Small sample">small n</Badge>}</td><td style={{ textAlign: "right" }}>{g.n.toLocaleString()}</td><td style={{ textAlign: "right" }}>{fmtV(g.value)}</td><td style={{ textAlign: "right" }}>{g.classification === "reference" ? "—" : r.metric.kind === "rate" ? (g.diff >= 0 ? "+" : "") + (g.diff * 100).toFixed(1) + " pp" : g.diff.toFixed(2)}</td><td style={{ textAlign: "right" }}>{g.ratio?.toFixed(2) ?? "—"}</td><td style={{ textAlign: "right" }}>{g.p == null ? "—" : g.p < 0.001 ? "<0.001" : g.p.toFixed(3)}</td><td>{g.classification === "reference" ? <Badge tone="slate">Reference</Badge> : g.classification === "none" ? <span className="muted xs">No signal</span> : <ClassBadge v={g.classification} />}</td></tr>)}</tbody></table>
  </Card>;
}

function TrendCard({ trend, attr, fmtV, ref_, title }: { trend: Record<string, any>[]; attr: Attr; fmtV: (v: number) => string; ref_: string; title: string }) {
  return <Card title={title} sub="Quarters with fewer than 8 applications per group are omitted">
    <LineChart labels={trend.map((t) => t.q)} series={GROUPS[attr].map((g, i) => ({ name: g, data: trend.map((t) => t[g] as number), color: PALETTE[i], dashed: g === ref_ }))} fmt={fmtV} yMin={0} yMax={undefined} markers={trend.findIndex((t) => t.q === "2026 Q2") >= 0 ? [{ i: trend.findIndex((t) => t.q === "2026 Q2"), label: "UIQ v2.5" }] : undefined} />
  </Card>;
}
export { fmtDate, LoanLink };
