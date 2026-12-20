import { useMemo, useState } from "react";
import { useView } from "../api";
import { ViewStatus, LocalActionsNote } from "../view";
import { useApp, useRoute, navigate, rangeBounds } from "../ctx";
import { PageHeader, Card, Table, Btn, Select, Badge, Stat, BarChart, HBars, Callout, Mono, Tabs, download } from "../components";
import { Emp, LoanLink } from "../domain";
import { overrideAnalytics, filterLoans } from "../../data/analytics";
import { EMPLOYEES, branchName, productLabel, mvById, empName } from "../../data/reference";
import { fmtDate, fmtNum, fmtPct, monthLabel } from "../../lib/core";
import { InvestigationModal } from "./shared";
import { reportCsv } from "../../data/reports";
import type { Override } from "../../data/types";

const KIND_LABEL: Record<string, string> = { approve_to_decline: "AI approve → declined", decline_to_approve: "AI decline → approved", refer_to_approve: "Referral → approved", refer_to_decline: "Referral → declined", amount_change: "Loan amount changed", rate_change: "Interest rate changed", term_change: "Term changed", condition_change: "Conditions changed" };

export function OversightPage() {
  const app = useApp(); const { s } = app; const { query } = useRoute();
  const bounds = rangeBounds(app.range);
  const v = useView<any>(app.inst, app.role, "oversight", { from: bounds.from });
  const oa = v.data;
  const reviewer = query.reviewer ?? ""; const filter = query.filter ?? "";
  const [kind, setKind] = useState("");
  const [inv, setInv] = useState<string | null>(null);
  const [dim, setDim] = useState("branch");
  if (!oa) return <div className="page"><PageHeader title="Human Oversight & Override Monitoring" /><ViewStatus v={v} what="oversight analytics" /></div>;
  const th = oa.thresholds;
  const list = (oa.ovs as Override[]).filter((o) => (!reviewer || o.by === reviewer) && (!kind || o.kind === kind) && (filter !== "exceeds_authority" || !o.withinAuthority) && (filter !== "insufficient_documentation" || o.documentation !== "sufficient") && (filter !== "rate_change" || o.kind === "rate_change"));
  const count = (k: string) => oa.kinds[k] ?? 0;
  const rows: any[] = oa.rows;
  const rev = reviewer ? rows.find((r) => r.emp.id === reviewer) : undefined;
  const dimData = dim === "branch" ? oa.byBranch.map((x: any) => ({ ...x, label: branchName(x.label) })) : dim === "product" ? oa.byProduct.map((x: any) => ({ ...x, label: productLabel(x.label) })) : oa.byModel.map((x: any) => ({ ...x, label: "v" + (mvById(x.label)?.version ?? x.label) + " " + (mvById(x.label)?.systemId === "AIS-002" ? "(MortgageAssist)" : "(UnderwriteIQ)") }));
  return (
    <div className="page">
      <PageHeader title="Human Oversight & Override Monitoring" sub="How employees interact with AI recommendations — direction, documentation, authority and patterns. AI outputs are preserved; overrides are appended with justification."
        actions={<>{app.can("export_reports") && <Btn icon="download" onClick={() => { if (!s.full) { app.toast("Records are still loading from the database. Try again in a moment.", "info"); return; } download("lendtrace_overrides.csv", reportCsv(app.store, "overrides", bounds, false), "text/csv"); }}>Export overrides</Btn>}</>} />
      <LocalActionsNote />
      <div className="kpis">
        <Stat label="AI approvals overridden to declines" value={count("approve_to_decline")} onClick={() => setKind("approve_to_decline")} />
        <Stat label="AI declines overridden to approvals" value={count("decline_to_approve")} onClick={() => setKind("decline_to_approve")} />
        <Stat label="AI referrals decided by staff" value={count("refer_to_approve") + count("refer_to_decline")} onClick={() => setKind("refer_to_approve")} help="Referrals carry no AI approve/decline; staff decisions on them are tracked separately from directional overrides." />
        <Stat label="Loan amount changes" value={count("amount_change")} onClick={() => setKind("amount_change")} />
        <Stat label="Interest rate changes" value={count("rate_change")} onClick={() => setKind("rate_change")} />
        <Stat label="Term / condition changes" value={count("term_change") + count("condition_change")} sub="none recorded in period" />
        <Stat label="Policy exceptions" value={oa.exceptions} onClick={() => navigate("/app/loans", { exception: "1" })} />
        <Stat label="AI recommendations upheld" value={fmtNum(oa.upheld)} />
        <Stat label="Decisions without required review" value={oa.missingReview.length} tone={oa.missingReview.length ? "danger" : undefined} onClick={() => navigate("/app/oversight", { filter: "missing_review" })} />
        <Stat label="Overrides lacking documentation" value={(oa.ovs as Override[]).filter((o) => o.documentation !== "sufficient").length} tone="warn" onClick={() => navigate("/app/oversight", { filter: "insufficient_documentation" })} />
        <Stat label="Overrides exceeding authority" value={(oa.ovs as Override[]).filter((o) => !o.withinAuthority).length} tone="danger" onClick={() => navigate("/app/oversight", { filter: "exceeds_authority" })} />
      </div>
      <Card title="Reviewer comparison" sub={`Peer median approve→decline rate ${fmtPct(oa.medA2d)}; flag threshold ${th.overrideRateMultiple}× median (configurable).`} help="Rates use each underwriter's assigned queue as the denominator. An unusual override rate is a reason to review documentation and outcomes. It is not by itself evidence of discrimination or misconduct." pad={false}>
        <Table rows={rows} rowKey={(r) => r.emp.id} initialSort={{ key: "a2dr", dir: -1 }} onRow={(r) => navigate("/app/oversight", { reviewer: r.emp.id })} rowClass={(r) => (r.flagged ? "row-flag" : r.emp.id === reviewer ? "row-sel" : undefined)} dense
          cols={[{ key: "n", label: "Underwriter", render: (r) => <strong>{r.emp.name}</strong>, sort: (r) => r.emp.name }, { key: "b", label: "Branch", render: (r) => branchName(r.emp.branch) }, { key: "q", label: "Queue", align: "right", sort: (r) => r.queue, render: (r) => fmtNum(r.queue) }, { key: "ap", label: "AI approvals", align: "right", sort: (r) => r.aiApprovals, render: (r) => r.aiApprovals },
            { key: "a2d", label: "Approve→decline", align: "right", sort: (r) => r.a2d, render: (r) => r.a2d }, { key: "a2dr", label: "Rate", align: "right", sort: (r) => r.a2dRate, render: (r) => <span className={r.a2dRate > oa.medA2d * th.overrideRateMultiple && r.aiApprovals >= 10 ? "txt-amber strong" : ""}>{fmtPct(r.a2dRate)}</span> },
            { key: "d2a", label: "Decline→approve", align: "right", sort: (r) => r.d2a, render: (r) => r.d2a }, { key: "ins", label: "Insufficient docs", align: "right", sort: (r) => r.insufficient, render: (r) => r.insufficient }, { key: "ex", label: "Beyond authority", align: "right", sort: (r) => r.exceeds, render: (r) => r.exceeds },
            { key: "f", label: "Review signal", render: (r) => (r.flagged ? <Badge tone="amber" title={r.reason}>Requires investigation</Badge> : <span className="muted xs">—</span>) }]} />
      </Card>
      {rev && <Card title={`${rev.emp.name} — ${rev.emp.title}`} sub={rev.reason || "No unusual pattern detected by current thresholds."} actions={<>{app.can("manage_complaints") && rev.flagged && <Btn kind="primary" onClick={() => setInv(rev.emp.id)}>Create compliance investigation</Btn>}<Btn onClick={() => navigate("/app/loans", { reviewer: rev.emp.id })}>Open queue</Btn><Btn kind="ghost" onClick={() => navigate("/app/oversight")}>Clear</Btn></>}>
        <Callout tone="info">Before drawing conclusions, compare documentation quality, the applications' legitimate credit characteristics and outcomes for similarly situated applicants. {app.can("view_fairness_aggregate") && <a href={`#/app/fairness?product=auto&branch=${rev.emp.branch}&stage=compare`}>Open fair lending analysis for {branchName(rev.emp.branch)}</a>}</Callout>
      </Card>}
      <div className="grid-2">
        <Card title="Override activity over time" sub="Count by month and type">
          <BarChart labels={oa.trend.map((t) => monthLabel(t.month))} stacked series={[{ name: "Approve→decline", data: oa.trend.map((t) => t.a2d), color: "#E11D48" }, { name: "Decline→approve", data: oa.trend.map((t) => t.d2a), color: "#4F46E5" }, { name: "Referral decisions", data: oa.trend.map((t) => t.refer), color: "#94A3B8" }, { name: "Terms changed", data: oa.trend.map((t) => t.terms), color: "#D97706" }]} />
        </Card>
        <Card title="Directional override rate by dimension" actions={<Tabs value={dim} onChange={setDim} tabs={[{ id: "branch", label: "Branch" }, { id: "product", label: "Product" }, { id: "model", label: "Model" }]} />}>
          <HBars items={dimData.map((x) => ({ label: x.label, value: x.rate, sub: `(${x.overrides}/${x.n})` }))} fmt={(v) => fmtPct(v)} />
        </Card>
      </div>
      {filter === "missing_review" ? <Card title="Decisions without a required human review record" pad={false}>
        <Table rows={oa.missingReview} rowKey={(l) => l.id} onRow={(l) => navigate(`/app/loans/${l.id}`)} dense cols={[{ key: "id", label: "Application", render: (l) => <LoanLink id={l.id} /> }, { key: "d", label: "Date", render: (l) => fmtDate(l.appAt) }, { key: "p", label: "Product", render: (l) => productLabel(l.product) }, { key: "ai", label: "AI", render: (l) => l.aiRec }, { key: "f", label: "Final", render: (l) => l.final }, { key: "r", label: "Loan record reviewer", render: (l) => <Emp id={l.reviewer} /> }]} />
      </Card> : <Card title={`Override records${kind ? ` — ${KIND_LABEL[kind]}` : ""}${filter ? ` — ${filter.replace(/_/g, " ")}` : ""}${reviewer ? ` — ${empName(reviewer)}` : ""}`} actions={<><Select ariaLabel="Override type" value={kind} onChange={setKind} options={[{ value: "", label: "All types" }, ...Object.entries(KIND_LABEL).map(([k, v]) => ({ value: k, label: v }))]} /><Select ariaLabel="Reviewer" value={reviewer} onChange={(v) => navigate("/app/oversight", { ...query, reviewer: v || undefined })} options={[{ value: "", label: "All employees" }, ...EMPLOYEES.filter((e) => e.role === "underwriter" || e.role === "lending_manager").map((e) => ({ value: e.id, label: e.name }))]} />{filter && <Btn size="sm" kind="ghost" onClick={() => navigate("/app/oversight", { reviewer: reviewer || undefined })}>Clear filter</Btn>}</>} pad={false}>
        <Table rows={list} rowKey={(o) => o.id} onRow={(o) => navigate(`/app/loans/${o.loanId}`)} initialSort={{ key: "at", dir: -1 }} dense
          cols={[{ key: "id", label: "Override", render: (o) => <Mono>{o.id}</Mono> }, { key: "loan", label: "Application", render: (o) => <Mono>{o.loanId}</Mono> }, { key: "at", label: "Date", sort: (o) => o.at, render: (o) => fmtDate(o.at) }, { key: "by", label: "By", render: (o) => <Emp id={o.by} /> },
            { key: "k", label: "Type", render: (o) => KIND_LABEL[o.kind] }, { key: "ft", label: "Original → revised", render: (o) => <span className="sm">{o.from} → {o.to}</span> }, { key: "j", label: "Justification", render: (o) => <span className="ell-2 sm">{o.justification}</span>, width: "28%" },
            { key: "doc", label: "Documentation", render: (o: Override) => <Badge tone={o.documentation === "sufficient" ? "slate" : "amber"}>{o.documentation}</Badge> }, { key: "auth", label: "Authority", render: (o) => (o.withinAuthority ? <span className="xs muted">within{o.secondApprover ? ` • 2nd: ${empName(o.secondApprover)}` : ""}</span> : <Badge tone="red">exceeds</Badge>) }]} />
      </Card>}
      {inv && <InvestigationModal alert={s.alerts.find((a) => a.category === "override" && a.title.includes(empName(inv).split(" ")[1])) ?? { id: "ALR-OVR", inst: s.inst, at: Date.now(), category: "override", severity: "high", title: `Override pattern — ${empName(inv)}`, detail: rev?.reason ?? "", classification: "requires_investigation", status: "open", loanIds: (oa.ovs as Override[]).filter((o) => o.by === inv).map((o) => o.loanId) }} loanId={(oa.ovs as Override[]).find((o) => o.by === inv && o.kind === "approve_to_decline")?.loanId} onClose={() => setInv(null)} />}
    </div>
  );
}
