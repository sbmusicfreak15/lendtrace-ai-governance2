// Fair Lending → Regression analysis: configure, run, read, save and reproduce controlled comparisons.
import { useEffect, useRef, useState } from "react";
import { useApp } from "../ctx";
import { Badge, Btn, Callout, Card, Empty, Field, Help, KV, Mono, Select, Table } from "../components";
import { ApiError } from "../api";
import { createRun, getRun, listRuns, reproduceRun, type Reproduction, type Run, type RunSummary } from "../analysisApi";
import {
  ATTRIBUTES, EXPLORATORY, OUTCOMES, VARIABLES, analysisAccess, defaultParams, designOf, droppedText, isStandardDesign, normalizeParams, oddsOf, readingText, reasonText, reproductionReason, warningText,
  type AttributeId, type Comparison, type ModelResult, type OutcomeId, type Params, type Tier,
} from "../../data/stats/index";
import { BRANCHES, PRODUCTS, branchName, empName, productLabel } from "../../data/reference";

const EXAMPLES: { id: string; label: string; patch: Partial<Params> }[] = [
  { id: "S1", label: "S1: AI recommendation and final decision since model v2.5", patch: { outcomes: ["denial", "ai_denial"], attributes: ["cohort"], filters: { product: null, branch: null, from: "2026-04-01", to: null } } },
  { id: "S2", label: "S2: auto loans at Northgate since September 2025", patch: { attributes: ["cohort"], controls: ["score", "dti", "delinq24", "utilization"], filters: { product: "auto", branch: "northgate", from: "2025-09-01", to: null } } },
  { id: "S4", label: "S4: product mix only, before model v2.5", patch: { attributes: ["cohort"], controls: ["product"], filters: { product: null, branch: null, from: null, to: "2026-03-31" } } },
  { id: "S5", label: "S5: HELOC by age band (too little data)", patch: { attributes: ["ageBand"], filters: { product: "heloc", branch: null, from: null, to: null } } },
  { id: "APR", label: "Note APR, all products", patch: { outcomes: ["apr"] } },
];
const TIERS: { id: Tier; title: string; note: string }[] = [
  { id: "standard", title: "Credit and loan factors", note: "Known before the decision." },
  { id: "caution", title: "Use with care", note: "May carry part of the pattern under review. The run is marked." },
  { id: "downstream", title: "Produced by the decision process", note: "Can hide a difference. Only for a sensitivity check; the run is marked." },
];
const P = (p: number | null) => (p == null ? "—" : p < 0.001 ? "<0.001" : p.toFixed(3));
const N = (v: number | null, d = 1) => (v == null ? "—" : v.toFixed(d).replace("-", "−"));
const S = (v: number | null, d = 1) => (v == null ? "—" : (v > 0 ? "+" : "") + N(v, d));
const OR = (v: number | null) => (v == null ? "—" : v >= 100 ? v.toFixed(0) : v.toFixed(2));
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
const outcomeLabel = (id: OutcomeId) => OUTCOMES.find((o) => o.id === id)!.label;
const attrLabel = (id: AttributeId) => ATTRIBUTES.find((a) => a.id === id)!.label;
const selection = (p: Params) => [p.filters.product ? productLabel(p.filters.product) : "All products", p.filters.branch ? branchName(p.filters.branch) : "all branches", p.filters.from || p.filters.to ? `${p.filters.from ?? "start"} to ${p.filters.to ?? "latest"}` : "all dates"].join(", ");
const message = (e: unknown) => (e instanceof ApiError ? e.reason || e.code : (e as Error).message);

export function RegressionTab() {
  const app = useApp(); const { inst, role } = app; const access = analysisAccess(role);
  const [params, setParams] = useState<Params>(defaultParams);
  const [runs, setRuns] = useState<{ runs: RunSummary[]; total: number } | null>(null);
  const [run, setRun] = useState<Run | null>(null); const [rep, setRep] = useState<Reproduction | null>(null);
  const [busy, setBusy] = useState<"run" | "open" | "reproduce" | null>(null); const [error, setError] = useState<string | null>(null);
  const top = useRef<HTMLDivElement>(null); const scope = useRef(""); scope.current = inst + role;
  const guard = async (kind: NonNullable<typeof busy>, fn: () => Promise<() => void>) => {
    const at = scope.current; setBusy(kind); setError(null);
    try { const apply = await fn(); if (scope.current === at) apply(); } catch (e) { if (scope.current === at) setError(message(e)); } finally { setBusy(null); }
  };
  const refresh = () => { const at = scope.current; listRuns().then((r) => { if (scope.current === at) setRuns(r); }).catch((e) => { if (scope.current === at) setError(message(e)); }); };
  useEffect(() => { setRun(null); setRep(null); setRuns(null); setError(null); if (access.view) refresh(); }, [inst, role]);

  const patch = (p: Partial<Params>) => setParams((x) => ({ ...x, ...p }));
  const toggle = <T extends string>(list: T[], id: T, on: boolean, order: T[]) => order.filter((x) => (x === id ? on : list.includes(x)));
  const downstream = VARIABLES.filter((v) => v.tier === "downstream" && params.controls.includes(v.id));
  const problem = !params.outcomes.length ? "Choose at least one outcome." : !params.attributes.length ? "Choose at least one characteristic." : downstream.length && !params.allowDownstream ? "Confirm the sensitivity check below." : null;
  const checked = normalizeParams(params); const standard = "params" in checked && designOf(checked.params) !== EXPLORATORY;
  const start = () => { const v = normalizeParams(params); if ("error" in v) { setError(v.error); return; } void guard("run", async () => { const r = await createRun(params); return () => { setRun(r); setRep(null); refresh(); setTimeout(() => top.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); }; }); };
  const open = (id: number) => guard("open", async () => { const r = await getRun(id); return () => { setRun(r); setRep(null); setTimeout(() => top.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); }; });
  const check = (id: number) => guard("reproduce", async () => { const r = await reproduceRun(id); return () => setRep(r); });

  return <>
    <Callout tone="info" title="What this adds to the cohort analysis">
      Regression compares applicants with the same recorded credit factors. It reports a <strong>statistical difference after controls</strong>, with its uncertainty, <strong>for review by counsel</strong>. It cannot show why a difference exists, and finding none does not show that groups are treated the same. Every run is saved and cannot be edited or deleted, so agree with counsel how runs will be directed and kept before using real records.
    </Callout>
    {error && <Callout tone="danger" title="The analysis did not complete">{error}</Callout>}
    {access.create ? <Card title="Set up an analysis" sub="The standard set is fixed in advance: all three outcomes by all three characteristics, all applications, the credit and loan factors as controls. Anything else is saved as exploratory." actions={<><Badge tone={standard ? "indigo" : "amber"}>{standard ? "Standard set" : "Exploratory"}</Badge>{!standard && <Btn size="sm" onClick={() => setParams(defaultParams())}>Back to the standard set</Btn>}<Select className="reg-ex" ariaLabel="Load example settings" value="" onChange={(id) => { const e = EXAMPLES.find((x) => x.id === id); if (e) setParams({ ...defaultParams(), outcomes: ["denial"], ...e.patch }); }} options={[{ value: "", label: "Load example settings" }, ...EXAMPLES.map((e) => ({ value: e.id, label: e.label }))]} /></>}>
      <div className="grid-2">
        <div>
          <div className="field"><span className="field-l">Outcome</span><div className="checks">{OUTCOMES.map((o) => <label key={o.id} className="check"><input type="checkbox" checked={params.outcomes.includes(o.id)} onChange={(e) => patch({ outcomes: toggle(params.outcomes, o.id, e.target.checked, OUTCOMES.map((x) => x.id)) })} />{o.label}</label>)}</div></div>
          <div className="field"><span className="field-l">Characteristic and reference group</span><div>{ATTRIBUTES.map((a) => { const on = params.attributes.includes(a.id); return <div key={a.id} className="reg-attr"><label className="check"><input type="checkbox" checked={on} onChange={(e) => patch({ attributes: toggle(params.attributes, a.id, e.target.checked, ATTRIBUTES.map((x) => x.id)) })} />{a.label}</label><Select ariaLabel={`Reference group for ${a.label}`} value={params.references[a.id] ?? a.reference} onChange={(v) => patch({ references: { ...params.references, [a.id]: v } })} options={a.groups.map((g) => ({ value: g, label: `Compare with ${g}` }))} /></div>; })}</div></div>
        </div>
        <div className="reg-form">
          <Field label="Product"><Select value={params.filters.product ?? ""} onChange={(v) => patch({ filters: { ...params.filters, product: v || null } })} options={[{ value: "", label: "All products" }, ...PRODUCTS.map((p) => ({ value: p.id, label: p.label }))]} /></Field>
          <Field label="Branch"><Select value={params.filters.branch ?? ""} onChange={(v) => patch({ filters: { ...params.filters, branch: v || null } })} options={[{ value: "", label: "All branches" }, ...BRANCHES.map((b) => ({ value: b.id, label: b.name }))]} /></Field>
          <Field label="Applied from"><input type="date" className="inp" value={params.filters.from ?? ""} onChange={(e) => patch({ filters: { ...params.filters, from: e.target.value || null } })} /></Field>
          <Field label="Applied to"><input type="date" className="inp" value={params.filters.to ?? ""} onChange={(e) => patch({ filters: { ...params.filters, to: e.target.value || null } })} /></Field>
          <Field label="Counteroffers" hint="Neither an approval nor a denial as requested."><Select value={params.counteroffers} onChange={(v) => patch({ counteroffers: v as Params["counteroffers"] })} options={[{ value: "exclude", label: "Leave out and count" }, { value: "approved", label: "Treat as approved" }, { value: "denied", label: "Treat as denied" }]} /></Field>
          <Field label="Credit score enters as" hint="Bands do not assume a straight line."><Select value={params.scoreForm} onChange={(v) => patch({ scoreForm: v as Params["scoreForm"] })} options={[{ value: "linear", label: "Points" }, { value: "bands", label: "Five bands" }]} /></Field>
        </div>
      </div>
      <div className="reg-tiers">{TIERS.map((t) => <fieldset key={t.id} className="reg-tier"><legend>{t.title}</legend><p className="muted xs">{t.note}</p>{VARIABLES.filter((v) => v.tier === t.id).map((v) => <div key={v.id} className="row gap-xs"><label className="check"><input type="checkbox" checked={params.controls.includes(v.id)} onChange={(e) => patch({ controls: toggle(params.controls, v.id, e.target.checked, VARIABLES.map((x) => x.id)) })} />{v.label}</label><Help text={v.why} /></div>)}
        {t.id === "downstream" && downstream.length > 0 && <label className="check reg-ack"><input type="checkbox" checked={params.allowDownstream} onChange={(e) => patch({ allowDownstream: e.target.checked })} />Run as a flagged sensitivity check</label>}</fieldset>)}</div>
      <div className="row gap-s wrap"><Btn kind="primary" disabled={!!busy || !!problem} onClick={start}>{busy === "run" ? "Running…" : standard ? "Run and save the standard set" : "Run and save as exploratory"}</Btn>{problem && <span className="muted sm">{problem}</span>}</div>
    </Card> : <Callout tone="info" title="Viewing saved runs">Your role can read and reproduce saved runs. Compliance officers create them.</Callout>}
    <div ref={top} />
    {run && <RunView run={run} rep={rep?.runNo === run.runNo ? rep : null} busy={busy === "reproduce"} onReproduce={() => check(run.runNo)} />}
    <Card title="Saved runs" sub={runs ? `${runs.total} saved${runs.total > runs.runs.length ? `, newest ${runs.runs.length} shown` : ""}. All runs stay listed, so a reviewer can see how many specifications were tried.` : "Loading…"} pad={false}>
      {runs && <Table rows={runs.runs} rowKey={(r) => String(r.runNo)} onRow={(r) => open(r.runNo)} dense pageSize={10} empty={<Empty title="No runs yet">{access.create ? "Set up an analysis above and run it." : "A compliance officer has not saved one yet."}</Empty>}
        cols={[{ key: "no", label: "Run", render: (r) => <strong>{r.runNo}</strong> }, { key: "d0", label: "Type", render: (r) => <DesignBadge design={r.design} /> }, { key: "at", label: "Saved", render: (r) => <span className="nowrap">{when(r.createdAt)}</span> }, { key: "by", label: "By", render: (r) => empName(r.createdBy) }, { key: "o", label: "Outcomes", render: (r) => r.params.outcomes.map((o) => ({ denial: "Final decision", ai_denial: "AI recommendation", apr: "Note APR" })[o]).join(", ") }, { key: "a", label: "Characteristics", render: (r) => r.params.attributes.map(attrLabel).join(", ") }, { key: "s", label: "Selection", render: (r) => selection(r.params) }, { key: "c", label: "Controls", align: "right", render: (r) => r.params.controls.length }, { key: "d", label: "Differences / tests", align: "right", render: (r) => (r.family ? `${r.differences} / ${r.family.tested}` : <span className="muted">Not shown</span>) }]} />}
    </Card>
  </>;
}

const DesignBadge = ({ design }: { design: string }) => <Badge tone={isStandardDesign(design) ? "indigo" : "amber"}>{isStandardDesign(design) ? "Standard" : "Exploratory"}</Badge>;

function RunView({ run, rep, busy, onReproduce }: { run: Run; rep: Reproduction | null; busy: boolean; onReproduce: () => void }) {
  const f = run.results?.family; const skipped = f ? f.planned - f.tested : 0;
  return <Card title={`Run ${run.runNo}`} sub={`${selection(run.params)}. Saved ${when(run.createdAt)} by ${empName(run.createdBy)}${run.identitySource === "demo" ? " (demo persona)" : ""}.`}
    actions={<><DesignBadge design={run.design} />{rep && <Badge tone={rep.status === "reproduced" ? "teal" : "red"}>{rep.status === "reproduced" ? "Reproduced" : "Differs"}</Badge>}<Btn size="sm" disabled={busy} onClick={onReproduce}>{busy ? "Recomputing…" : "Reproduce"}</Btn></>}>
    {!isStandardDesign(run.design) && <Callout tone="warn" title="Exploratory run">The outcomes, characteristics, controls or applications were chosen outside the standard set, possibly after seeing earlier results. The same comparison can be marked here and not in a larger run. Treat a marked difference as a reason to look further, not as a result.</Callout>}
    {rep && <Callout tone={rep.status === "reproduced" ? "info" : "danger"} title={rep.status === "reproduced" ? "Recomputed from the database with identical results" : "The run could not be reproduced exactly"}>
      {rep.status === "reproduced" ? <>The same {run.rowsSelected.toLocaleString()} applications, as they stood when the run was saved, gave the same results.{!rep.checks.method && ` Recomputed with method version ${rep.methodVersion.current}; saved with ${rep.methodVersion.saved}.`}</> : <>{rep.reasons.map(reproductionReason).join(" ")}{rep.difference && ` ${rep.difference.differing} stored values differ${rep.difference.maxRelative != null ? `, by at most ${(rep.difference.maxRelative * 100).toPrecision(2)}%` : ""}.`}</>}
      {rep.since.reset ? " The workspace has been reset since then; the run was rebuilt from the earlier actions." : rep.since.actions ? ` ${rep.since.actions} action${rep.since.actions === 1 ? " has" : "s have"} been recorded since the run and ${rep.since.actions === 1 ? "is" : "are"} not part of it.` : ""}
    </Callout>}
    {run.groupCountsWithheld && <p className="muted sm">Counts and rates by group are not shown to your role, and estimates are rounded: comparing similar runs could otherwise reveal an individual's monitoring data.</p>}
    {run.withheld && <Callout tone="info" title="Results not shown to your role">{run.withheld === "recorded_decisions" ? "This run includes decisions recorded in the app since the last data load. Comparing it with an earlier run would give away an applicant's group." : "This run covers a selection in which some groups are small. Comparing it with similar runs could give away an applicant's group."} You can still reproduce it, and a compliance officer or internal auditor can read it.</Callout>}
    {run.results?.models.map((m) => <ModelView key={m.key} m={m} />)}
    {f && <p className="muted sm">{f.tested} of {f.planned} planned comparisons could be tested{skipped > 0 ? `; ${skipped} not estimable` : ""}. Adjusted p-values use the {f.method} procedure across all {f.tested} in this run. It depends on which outcomes and characteristics were run together, and does not cover other runs, so read this one alongside the full list of saved runs. A comparison is marked when its adjusted p-value is below {f.alpha}.</p>}
    <details className="reg-details"><summary>Record of this run</summary><KV rows={[["Type", isStandardDesign(run.design) ? `Standard set (${run.design})` : "Exploratory"], ["Records used", `The loaded dataset plus ${run.workspace.seq ? `actions 1 to ${run.workspace.seq} of workspace ${run.workspace.epoch} (last action ${run.workspace.action}), which changed or added ${run.workspace.decisions} application${run.workspace.decisions === 1 ? "" : "s"}` : `no recorded actions (workspace ${run.workspace.epoch})`}`], ["Method version", <Mono>{run.methodVersion}</Mono>], ["Applications selected", run.rowsSelected.toLocaleString()], ["Counteroffers", { exclude: "Left out and counted", approved: "Treated as approved", denied: "Treated as denied" }[run.params.counteroffers]], ["Credit score", run.params.scoreForm === "bands" ? "Five bands" : "Points"], ["Controls", run.params.controls.map((c) => VARIABLES.find((v) => v.id === c)?.label ?? c).join("; ") || "None"], ["Dataset digest", <Mono>{run.datasetDigest}</Mono>], ["Data snapshot", <Mono>{run.snapshotHash}</Mono>], ["Results hash", <Mono>{run.resultsHash}</Mono>], ["Computed on", run.runtime]]} /></details>
  </Card>;
}

function ModelView({ m }: { m: ModelResult }) {
  const o = OUTCOMES.find((x) => x.id === m.outcome)!; const unit = m.kind === "ols" ? "bp" : "pp"; const raw = (v: number | null) => (v == null ? "—" : m.kind === "ols" ? N(v, 2) + "%" : N(v) + "%");
  const ends = m.comparisons.flatMap((c) => [c.effectLo, c.effectHi]).filter((v): v is number => v != null); const span = Math.max(1e-9, ...ends.map(Math.abs)) * 1.05;
  return <section className="reg-model">
    <h4>{outcomeLabel(m.outcome)}, by {attrLabel(m.attribute).toLowerCase()}</h4>
    <p className="muted sm">{o.question} Compared with {m.reference}{m.refN != null ? ` (${m.refN.toLocaleString()} applications)` : ""}.</p>
    {m.warnings.map((w) => <div key={w.code} className="reg-warn"><Badge tone={w.code === "downstream_controls" ? "red" : "amber"}>{w.code === "downstream_controls" ? "Sensitivity only" : "Note"}</Badge><span className="sm">{warningText(w)}</span></div>)}
    <div className="tbl-scroll"><table className="tbl tbl-dense reg-tbl"><thead><tr><th>Group</th><th className="r">Applications</th><th className="r">{m.kind === "ols" ? "Mean APR" : "Decline rate"}<Help text={`${m.kind === "ols" ? "Average note APR" : "Share declined"} in the applications used by the model, before controls. The reference group's figure is in brackets.`} /></th>{m.kind === "logit" && <th className="r">Odds ratio (95% CI)<Help text={`Odds of ${oddsOf(m)} relative to the reference group with the controls held equal, with its 95% confidence interval. 1 means no difference.`} /></th>}<th className="r">After controls (95% CI)<Help text={m.kind === "ols" ? "Difference in note APR in basis points (100 basis points = 1 percentage point), with heteroskedasticity-robust (HC3) standard errors." : `Average difference in the probability of ${oddsOf(m)}, in percentage points, if the same applicants belonged to this group rather than the reference group.`} /></th><th className="reg-iv" aria-hidden="true" /><th className="r">p</th><th className="r">Adjusted p<Help text="Adjusted for the number of comparisons in this run (Benjamini-Hochberg)." /></th></tr></thead>
      <tbody>{m.comparisons.map((c) => <tr key={c.group} className={c.signal === "difference" ? "row-flag" : ""}><td className="nowrap"><strong>{c.group}</strong></td><td className="r">{c.n == null ? (c.reason?.code === "group_too_small" ? "Fewer than 10" : "—") : c.n.toLocaleString()}</td><td className="r">{raw(c.raw)}{c.refRaw != null && <span className="muted"> ({raw(c.refRaw)})</span>}</td>{m.kind === "logit" && <td className="r nowrap">{c.oddsRatio == null ? "—" : <><strong>{OR(c.oddsRatio)}</strong> ({OR(c.orLo)} to {OR(c.orHi)})</>}</td>}<td className="r nowrap">{c.effect == null ? "—" : <><strong>{S(c.effect)} {unit}</strong> ({S(c.effectLo)} to {S(c.effectHi)})</>}</td><td className="reg-iv"><Interval c={c} span={span} /></td><td className="r">{P(c.p)}</td><td className="r"><strong>{P(c.pAdj)}</strong></td></tr>)}</tbody></table></div>
    <ul className="reg-read">{m.comparisons.map((c) => <li key={c.group}><strong>{c.group}.</strong> {readingText(m, c)}{c.warnings.map((w) => <span key={w.code} className="muted"> {warningText(w)}</span>)}</li>)}</ul>
    <details className="reg-details"><summary>Sample, fit and coefficients</summary>
      <div className="grid-2"><div><KV rows={[["Applications selected", m.selected.toLocaleString()], ["Used in the model", m.n.toLocaleString()], ...(m.events != null ? [["Denials used", m.events.toLocaleString()] as [string, string]] : []), ["Variables", m.variables ?? "—"], [m.kind === "logit" ? "Denials or approvals per variable" : "Applications per variable", N(m.perVariable)], [m.kind === "logit" ? "Pseudo R-squared (McFadden)" : "R-squared", N(m.pseudoR2 ?? m.r2, 3)], ["Condition number", N(m.condition)], ["Largest variance inflation factor", m.maxVif ? `${m.maxVif.value.toFixed(1)} (${m.maxVif.term})` : "—"], ...(m.maxLeverage != null ? [["Largest leverage", N(m.maxLeverage, 3)] as [string, string]] : [])]} /></div>
        <div><table className="tbl tbl-dense"><thead><tr><th>Left out</th><th className="r">Applications</th></tr></thead><tbody>{m.dropped.length ? m.dropped.map((d) => <tr key={d.reason + d.detail}><td>{droppedText(d)}</td><td className="r">{d.n.toLocaleString()}</td></tr>) : <tr><td colSpan={2}>None</td></tr>}</tbody></table>
          {m.notProvided && <p className="muted sm">Applicants who did not provide this information: {m.notProvided.n.toLocaleString()}, {m.kind === "ols" ? "mean APR" : "decline rate"} {raw(m.notProvided.raw)}.</p>}
          {m.removedControls.length > 0 && <p className="muted sm">Controls removed: {m.removedControls.map((r) => `${r.term} (${r.why === "constant" ? "same for every application" : "already determined by other controls"})`).join("; ")}.</p>}</div></div>
      {m.coefficients.length > 0 && <div className="tbl-scroll"><table className="tbl tbl-dense"><thead><tr><th>Term</th><th className="r">Coefficient{m.kind === "logit" ? " (log odds)" : " (APR points)"}</th><th className="r">Standard error</th><th className="r">p, unadjusted</th><th className="r">VIF</th></tr></thead><tbody>{m.coefficients.map((c) => <tr key={c.term}><td>{c.term}{c.tier === "downstream" || c.tier === "caution" ? <Badge tone={c.tier === "downstream" ? "red" : "amber"}>{c.tier === "downstream" ? "decision process" : "use with care"}</Badge> : null}</td><td className="r">{N(c.coef, 4)}</td><td className="r">{N(c.se, 4)}</td><td className="r">{P(c.p)}</td><td className="r">{N(c.vif)}</td></tr>)}</tbody></table></div>}
    </details>
    {m.status === "not_estimable" && <p className="sm"><strong>Not estimable.</strong> {reasonText(m.reason)}</p>}
  </section>;
}

function Interval({ c, span }: { c: Comparison; span: number }) {
  if (c.effect == null || c.effectLo == null || c.effectHi == null) return null;
  const W = 92, x = (v: number) => W / 2 + (v / span) * (W / 2 - 3); const color = c.signal === "difference" ? "#B45309" : "#64748B";
  return <svg width={W} height={18} aria-hidden="true"><line x1={W / 2} x2={W / 2} y1={1} y2={17} stroke="#CBD5E1" /><line x1={x(c.effectLo)} x2={x(c.effectHi)} y1={9} y2={9} stroke={color} strokeWidth={2} /><circle cx={x(c.effect)} cy={9} r={3.5} fill={color} /></svg>;
}
