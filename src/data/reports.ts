import { fmtDate, fmtDateTime, fmtMoney, fmtPct, toCsv, DATA_START, DEMO_NOW, DAY, mean } from "../lib/core";
import { DocRecorder, renderDoc, type ReportDoc } from "./reportDoc";
import { REPORTS, type ReportId } from "./reportList";
import { INSTITUTIONS, empName, productLabel, branchName, systemName, vendorName, mvById, MODEL_VERSIONS, POLICIES, REASON_CODES, roleLabel } from "./reference";
import { MIN_AGGREGATE_GROUP, aaAnalysis, aggregateSelectionIssue, AA_LABEL, comparables, coverageSummary, dashboard, fairness, filterLoans, modelRisk, overrideAnalytics, readiness, decided, type ControlledStat, type Filters, GROUPS } from "./analytics";
import { reconstruct, BASIS_LABEL, draftResponse } from "./reconstruct";
import { approvalCounts } from "./approvals";
import type { State, Store } from "./store";
import { verifyOne } from "./verify";
import { FINDING_LABEL, STAGES } from "./store";
import { can } from "./permissions";
import { scopeLoan } from "./scope";
import type { Complaint, Loan, RoleId } from "./types";

export { REPORTS, type ReportId } from "./reportList";

// Reports are computed on the server from its state as a list of layout steps (ReportDoc). The browser only draws them
// as a PDF (renderDoc), so it never needs the records a report was computed from.

const meta = (s: State, user: string, role: RoleId, classification = "Confidential — internal") => ({ generatedAt: fmtDateTime(Date.now()), generatedBy: `${empName(user)} (${roleLabel(role)})`, institution: INSTITUTIONS.find((i) => i.id === s.inst)?.name + " (synthetic)", classification });
const filterText = (f: Filters) => [f.from ? `from ${fmtDate(f.from)}` : "", f.to ? `to ${fmtDate(f.to)}` : "", f.branch ? `branch ${branchName(f.branch)}` : "", f.product ? `product ${productLabel(f.product)}` : "", f.dept ? `dept ${f.dept}` : "", f.provider ? `provider ${vendorName(f.provider)}` : "", f.modelVersion ? `model ${mvById(f.modelVersion)?.version}` : ""].filter(Boolean).join(", ") || "all records";

/** s must hold the full event records of the complaint's application, and monitoring data for roles that may see it. */
export function evidencePackageDoc(s: State, c: Complaint, user: string, role: RoleId): ReportDoc {
  const l = c.loanId ? s.loanById.get(c.loanId) : undefined;
  const b = new DocRecorder(`Investigation Evidence Package — ${c.id}`, `${c.source} • ${c.type} • Prepared for investigation; contains restricted information`, meta(s, user, role, "Restricted — Compliance"));
  const rec = l ? reconstruct(s, l, verifyOne) : null;
  b.h1("1. Executive case summary");
  b.kv([["Complaint", c.id], ["Source", c.source], ["Type", c.type], ["Received", fmtDateTime(c.receivedAt)], ["Response deadline", fmtDate(c.dueAt) + " (configurable rule)"], ["Investigator", empName(c.investigator)], ["Priority", c.priority], ["Stage", `${c.stage}/9 — ${STAGES[c.stage - 1]}`], ["Legal hold", c.legalHold ? "Applied — deletion suspended for linked records" : "Not applied"], ["Application", c.loanId ?? "None linked"]]);
  if (rec) b.callout(rec.summary, rec.missing.length || rec.integrity.failed.length ? "warn" : "info");
  b.h1("2. Complaint allegation"); b.para(c.allegation);
  if (l && rec) {
    b.h1("3. Chronological decision history");
    const evs = (s.eventsByLoan.get(l.id) || []).slice().sort((a, b2) => a.at - b2.at);
    b.table(["Time", "Event", "Actor", "Detail", "Provenance", "Integrity"], evs.map((e) => [fmtDateTime(e.at), e.type.replace(/_/g, " "), e.actor.startsWith("EMP") ? empName(e.actor) : e.actor, e.summary, e.provenance.replace(/_/g, " "), verifyOne(e) ? "Verified" : "FAILED"]), [14, 13, 13, 38, 10, 9], { highlight: (r) => (r[5] === "FAILED" ? "danger" : null) });
    for (const sec of rec.sections) {
      const num = { "AI recommendation (historical)": "4", "Human intervention": "5", "Policy in effect": "6", "Adverse action notice": "7" }[sec.title];
      b.h1(`${num ? num + ". " : ""}${sec.title === "Policy in effect" ? "Relevant policy versions" : sec.title === "AI recommendation (historical)" ? "Recorded AI recommendations" : sec.title === "Human intervention" ? "Human intervention history" : sec.title === "Adverse action notice" ? "Adverse action documentation" : sec.title}`);
      b.table(["Basis", "Statement"], sec.items.map((i) => [BASIS_LABEL[i.basis], i.text + (i.ref ? ` [${i.ref}]` : "")]), [22, 78], { highlight: (r) => (String(r[0]).startsWith("Missing") ? "warn" : String(r[0]).startsWith("Integrity") ? "danger" : null) });
    }
    b.h1("8. Comparative loan analysis");
    const comp = comparables(s, l, { limit: 12 });
    b.para(`Applications with the same product and similar legitimate credit characteristics (score ±20, DTI ±3 points, income ±25%, same delinquency count, within 240 days). Descriptive comparison only — not a causal or legal finding.`);
    const canProtected = role === "compliance_officer" || role === "internal_auditor";
    b.table(["Application", "Date", "Score", "DTI", "Income", "AI rec", "Final", "Policy", canProtected ? "Cohort (restricted)" : "Monitoring"], [[l.id + " (subject)", fmtDate(l.appAt), l.score, l.dti, fmtMoney(l.income), l.aiRec, l.final, l.policyVersionId, canProtected ? l.mon?.cohort ?? "Not loaded" : "Restricted"], ...comp.matches.map((m) => [m.loan.id, fmtDate(m.loan.appAt), m.loan.score, m.loan.dti, fmtMoney(m.loan.income), m.loan.aiRec, m.loan.final, m.loan.policyVersionId, canProtected ? m.loan.mon?.cohort ?? "Not loaded" : "Restricted"])], [17, 11, 7, 7, 11, 9, 10, 12, 14], { highlight: (r) => (r[6] !== l.final && String(r[0]) !== l.id + " (subject)" ? "warn" : null) });
    b.para(`${comp.matches.length} comparable(s): ${comp.approved} approved, ${comp.declined} declined; ${comp.differentOutcome} with an outcome different from the subject application.`);
  }
  b.h1("9. Supporting evidence");
  const ev = [...(l ? (s.eventsByLoan.get(l.id) || []).flatMap((e) => [e.inputRef, e.outputRef, ...(e.evidence || []), ...(e.documents || [])]).filter(Boolean) : []), ...c.evidence];
  b.bullets(ev.length ? Array.from(new Set(ev)).map(String) : ["No supporting documents referenced."]);
  b.para("References are secure pointers (vault://) to evidence held in the source systems; LendTrace stores references and hashes rather than copies in this prototype.", { size: 8, color: undefined });
  b.h1("10. Missing information");
  b.bullets(rec?.missing.length ? rec.missing.map((m) => `${m} — expected but not captured`) : ["No expected decision events missing."], undefined);
  b.h1("11. Integrity verification");
  if (rec) b.kv([["Records checked", rec.integrity.checked], ["Failed verification", rec.integrity.failed.length ? rec.integrity.failed.join(", ") : "None"], ["Method", "SHA-256 over canonical record content chained to previous record hash (application-level, prototype). Production would anchor hashes externally and use write-once storage."]]);
  b.h1("12. Investigation findings");
  if (c.findings.length) b.table(["Date", "By", "Classification", "Finding"], c.findings.map((f) => [fmtDate(f.at), empName(f.by), FINDING_LABEL[f.classification], f.summary]), [12, 15, 23, 50]); else b.para("No findings documented yet.");
  b.callout("Classifications are review outcomes documented by qualified personnel. A statistical signal alone is never treated as a determination of unlawful discrimination.", "info");
  b.h1("13. Corrective action history");
  if (c.actions.length) b.table(["Initiated", "Action", "Owner", "Due", "Status"], c.actions.map((a) => [fmtDate(a.at), a.action, empName(a.owner), fmtDate(a.due), a.status]), [12, 48, 16, 12, 12]); else b.para("No corrective actions initiated.");
  b.h2("Stage history"); b.table(["Stage", "Date", "By", "Note"], c.stages.map((x) => [`${x.stage}. ${STAGES[x.stage - 1]}`, fmtDateTime(x.at), empName(x.by), x.note]), [28, 20, 17, 35]);
  if (c.responseDraft) { b.h2("Draft response (requires human approval)"); b.para(c.responseDraft.text, { size: 8.5 }); b.para(c.responseDraft.approvedBy ? `Approved by ${empName(c.responseDraft.approvedBy)} on ${fmtDateTime(c.responseDraft.approvedAt)}` : "Not yet approved."); }
  b.h1("14. Report generation"); b.kv([["Generated", fmtDateTime(Date.now())], ["Requested by", `${empName(user)} (${roleLabel(role)})`], ["Redaction", "Monitoring data shown only to authorized compliance/audit roles"], ["Source", "LendTrace demo workspace — synthetic data"]]);
  return b.doc();
}

const ctl = (c?: ControlledStat): [string, string] => { const f = (v: number) => (v * 100).toFixed(1); return !c || !isFinite(c.diff) ? ["—", "—"] : [isFinite(c.lo) ? `${f(c.diff)} (${f(c.lo)} to ${f(c.hi)})` : f(c.diff), c.p == null ? "—" : c.p < 0.001 ? "<0.001" : c.p.toFixed(3)]; };

/** Roles without loan-level monitoring data must not learn one applicant's group from a narrow selection. */
export const MIN_REPORT_GROUP = MIN_AGGREGATE_GROUP;
/** Why a role without loan-level monitoring data may not have this selection: the same rules as the Fair Lending page. */
function selectionIssue(s: State, f: Filters, product: string, role: RoleId): string | null {
  if (can(role, "view_protected")) return null;
  if (f.dept || f.provider || f.modelVersion) return "Your role can filter this report by product or by branch only.";
  const day = (t?: number) => (t == null ? undefined : new Date(t).toISOString().slice(0, 10));
  const from = f.from != null && f.from <= DATA_START ? undefined : day(f.from), to = f.to != null && f.to >= DEMO_NOW ? undefined : day(f.to);
  return aggregateSelectionIssue(s, { product, branch: f.branch, from, to }, "cohort", "approval");
}
const tooSmall = (loans: Loan[], role: RoleId) => !can(role, "view_protected") && GROUPS.cohort.concat("Not provided").some((g) => { const n = loans.filter((l) => decided(l) && l.mon.cohort === g).length; return n > 0 && n < MIN_REPORT_GROUP; });

/** s: the state as the role may see it (scopeState), with monitoring data for the fair lending report. user: name or id shown as "requested by". */
export function buildReportDoc(s: State, id: ReportId, f: Filters, user: string, role: RoleId): ReportDoc {
  const th = s.thresholds; const def = REPORTS.find((r) => r.id === id)!;
  const b = new DocRecorder(def.title, `Scope: ${filterText(f)} • ${def.desc}`, meta(s, user, role, id === "board" || id === "executive" ? "Confidential — management" : "Confidential — internal"));
  const loans = filterLoans(s.loans, f);
  const d = dashboard(s, f);
  const k = d.kpi;
  const kpiRows: [string, unknown][] = [["Monitored AI interactions", k.interactions.toLocaleString()], ["Applications (AI-assisted)", `${k.apps.toLocaleString()} (${fmtPct(k.aiPct)} AI-assisted)`], ["AI recommendations", `Approve ${k.aiRec.approve} • Decline ${k.aiRec.decline} • Refer ${k.aiRec.refer}`], ["Final decisions", `Approved ${k.final.approved} • Counteroffer ${k.final.counteroffer} • Declined ${k.final.declined} • Withdrawn ${k.final.withdrawn}`], ["Approval / denial rate", `${fmtPct(k.approvalRate)} / ${fmtPct(k.denialRate)}`], ["Directional human override rate", fmtPct(k.overrideRate)], ["Open fair lending review signals (institution-wide)", k.fairOpen], ["Open complaint investigations (institution-wide)", k.openInvestigations], ["Policy exceptions", k.exceptions], ["Unresolved model risk alerts (institution-wide)", k.modelAlerts], ["Missing expected audit records", k.missing], ["Audit coverage", fmtPct(k.coverage, 2)], ["Avg. complaint investigation time (closed)", isFinite(k.avgInvestigationDays) ? k.avgInvestigationDays.toFixed(1) + " days" : "—"]];
  const r = readiness(s, th);
  switch (id) {
    case "executive": case "board": {
      b.h1("Summary"); b.kv(kpiRows);
      b.h1("AI exposure by risk tier"); b.table(["Tier", "Systems", "Approved", "Restricted/pending"], (["critical", "high", "moderate", "low"] as const).map((t) => [t, s.aiSystems.filter((x) => x.risk === t).length, s.aiSystems.filter((x) => x.risk === t && x.status === "approved").length, s.aiSystems.filter((x) => x.risk === t && x.status !== "approved").length]));
      b.h1("Top open risks"); b.table(["Severity", "Category", "Alert", "Status"], s.alerts.filter((a) => a.status !== "closed").sort((a, b2) => ["critical", "high", "medium", "low"].indexOf(a.severity) - ["critical", "high", "medium", "low"].indexOf(b2.severity)).slice(0, 12).map((a) => [a.severity, a.category.replace(/_/g, " "), a.title, a.status]), [10, 15, 60, 15], { highlight: (row) => (row[0] === "critical" ? "danger" : row[0] === "high" ? "warn" : null) });
      b.h1("Examination readiness (transparent criteria)"); b.table(["Criterion", "Weight", "Result", "Points"], r.crit.map((c) => [c.label, c.weight, c.value, (c.weight * c.score).toFixed(1)]), [55, 10, 22, 13]); b.para(`Score ${r.total.toFixed(0)} / ${r.max}. This internal readiness indicator is not a regulatory rating or compliance certification.`);
      b.h1("Incidents & remediation"); b.table(["Incident", "Severity", "Status", "Owner", "Due"], s.incidents.filter((i) => i.status !== "closed").map((i) => [i.title, i.severity, i.status, id === "board" ? "—" : empName(i.owner), fmtDate(i.dueAt)]), [48, 12, 14, 14, 12]);
      if (id === "board") b.callout("Board reporting is aggregate. Borrower-level information is intentionally excluded.", "info");
      break;
    }
    case "fair_lending": {
      b.callout("Descriptive statistics and stratified comparisons only. Disparities are review signals requiring qualified human review; they do not show why a difference exists or whether it is lawful. After-controls figures compare applications with the same product, score band and DTI band. p-values are not adjusted for multiple comparisons. Monitoring data is synthetic and restricted.", "warn");
      for (const product of f.product ? [f.product] : ["auto", "personal", "card", "heloc", "mortgage"]) {
        const pl = loans.filter((l) => l.product === product);
        b.h1(productLabel(product));
        const issue = selectionIssue(s, f, product, role); if (issue) { b.para(`Not shown: ${issue}`); continue; }
        if (tooSmall(pl, role)) { b.para(`Not shown: this selection has a group of fewer than ${MIN_REPORT_GROUP} applications, which could reveal an individual's monitoring data. Widen the filters.`); continue; }
        for (const stage of ["ai", "final"] as const) {
          const fr = fairness(s, { loans: pl, attr: "cohort", metric: "approval", stage, control: "product_score_dti", th });
          b.h2(`${stage === "ai" ? "AI recommendation" : "Final decision"} approval rate by cohort (reference ${fr.ref})`);
          b.table(["Group", "n", "Approval", "Diff (pp)", "Ratio", "p-value", "After controls (pp, 95% CI)", "p", "Classification"], fr.groups.map((g) => [g.group, g.n, fmtPct(g.value), g.group === fr.ref ? "—" : (g.diff * 100).toFixed(1), g.ratio?.toFixed(2) ?? "—", g.p == null ? "—" : g.p < 0.001 ? "<0.001" : g.p.toFixed(3), ...ctl(fr.controlled.find((c) => c.group === g.group)), g.classification === "reference" ? "Reference" : g.classification === "none" ? "No signal" : FINDING_LABEL[g.classification]]), [12, 7, 9, 9, 7, 8, 19, 7, 22], { highlight: (row) => (String(row[8]).startsWith("Potential") ? "warn" : null) });
          b.para(`Monitoring info not provided: ${fmtPct(fr.missingPct)} of ${fr.total} decided applications. Small-sample threshold: n < ${th.minSample}.`, { size: 8 });
        }
      }
      break;
    }
    case "overrides": {
      const oa = overrideAnalytics(s, loans, th);
      const second = approvalCounts(s, Date.now());
      b.h1("Second approvals"); b.table(["Status", "Proposals"], [["Waiting for the second approver (still pending)", second.open], ["Confirmed", second.confirmed], ["Confirmed, both steps in the same demo visit", second.sameVisit], ["Declined", second.declined], ["Withdrawn", second.withdrawn], ["Expired", second.expired]]);
      b.h1("Override volume by type"); b.table(["Type", "Count", "Insufficient documentation", "Beyond authority"], Object.entries(oa.kinds).map(([kk, v]) => [kk.replace(/_/g, " "), v.length, v.filter((o) => o.documentation !== "sufficient").length, v.filter((o) => !o.withinAuthority).length]));
      b.h1("Reviewer comparison"); b.table(["Reviewer", "Branch", "Queue", "AI approvals", "Approve→decline", "Rate", "Decline→approve", "Flag"], oa.rows.map((x) => [x.emp.name, branchName(x.emp.branch), x.queue, x.aiApprovals, x.a2d, fmtPct(x.a2dRate), x.d2a, x.flagged ? x.reason : ""]), [14, 10, 7, 9, 10, 8, 10, 32], { highlight: (row) => (row[7] ? "warn" : null) });
      b.para(`Peer median approve→decline rate ${fmtPct(oa.medA2d)}. An unusual override rate is a reason to review documentation; it is not by itself evidence of discrimination.`);
      b.h1("Overrides requiring attention"); b.table(["Override", "Application", "By", "Direction", "Justification", "Issue"], oa.ovs.filter((o) => o.documentation !== "sufficient" || !o.withinAuthority).slice(0, 60).map((o) => [o.id, o.loanId, empName(o.by), `${o.from} → ${o.to}`, o.justification, [o.documentation !== "sufficient" ? "documentation" : "", !o.withinAuthority ? "authority" : ""].filter(Boolean).join(", ")]), [10, 15, 13, 14, 34, 14]);
      break;
    }
    case "inventory": {
      b.h1("Registered AI systems"); b.table(["ID", "System", "Vendor", "Department", "Risk", "Status", "Oversight"], s.aiSystems.map((x) => [x.id, x.name, vendorName(x.vendorId), x.department, x.risk, x.status.replace(/_/g, " "), x.oversight]), [8, 20, 15, 12, 8, 10, 27]);
      b.h1("Model versions & validation"); b.table(["System", "Version", "Deployed", "Retired", "Validation"], MODEL_VERSIONS.map((m) => [systemName(m.systemId), m.version, fmtDate(m.deployedAt), fmtDate(m.retiredAt), m.validation.replace(/_/g, " ")]));
      break;
    }
    case "model": {
      for (const sys of ["AIS-001", "AIS-002"]) {
        const mr = modelRisk(s, sys, th); b.h1(systemName(sys));
        b.table(["Version", "n", "AI approve", "Override", "PSI (credit)", "PSI (score)", "AUC*", "12m default*"], mr.rows.map((x) => [x.mv.version, x.n, fmtPct(x.approve), fmtPct(x.override), x.psiCredit?.toFixed(3) ?? "—", x.psiScore?.toFixed(3) ?? "—", x.auc?.toFixed(3) ?? "insufficient outcomes", x.outcomes ? fmtPct(x.defaultRate) : "—"]));
        b.bullets(mr.indicators.map((i) => `${i.label}: ${i.value} — ${i.status === "review" ? "REVIEW" : "within threshold"}. ${i.note}`));
      }
      b.para("*Performance metrics use simulated 12-month repayment outcomes for approved loans only and are distinct from approval rates. Versions deployed within the last 12 months have insufficient outcome history. Changes in approval or override rates are indicators for review, not proof of model drift.", { size: 8 });
      break;
    }
    case "exceptions": {
      const ex = loans.filter((l) => l.exception);
      b.h1("Summary"); b.kv([["Approved exceptions", ex.length], ["Share of approvals", fmtPct(ex.length / Math.max(1, loans.filter((l) => l.final === "approved").length))]]);
      b.callout("Internal policy exceptions are deviations from institutional standards approved under documented authority. They are distinct from potential regulatory violations.", "info");
      b.table(["Application", "Date", "Product", "Policy", "Rule", "Approver", "Note"], ex.slice(0, 120).map((l) => [l.id, fmtDate(l.appAt), productLabel(l.product), l.policyVersionId, l.exception!.rule, empName(l.exception!.approvedBy), l.exception!.note]), [15, 11, 12, 11, 8, 13, 30]);
      break;
    }
    case "complaints": {
      b.h1("Pipeline"); b.table(["Stage", "Open complaints"], STAGES.map((st2, i) => [`${i + 1}. ${st2}`, s.complaints.filter((c) => c.stage === i + 1 && c.status === "open").length]));
      b.h1("Complaints"); b.table(["ID", "Source", "Type", "Received", "Due", "Stage", "Findings"], s.complaints.map((c) => [c.id, c.source, c.type, fmtDate(c.receivedAt), fmtDate(c.dueAt), `${c.stage}/9`, c.findings.map((x) => FINDING_LABEL[x.classification]).join("; ")]), [13, 14, 20, 11, 11, 7, 24], { highlight: (row) => (String(row[6]).includes("Substantiated") ? "warn" : null) });
      break;
    }
    case "incidents": {
      b.table(["ID", "Type", "Title", "Severity", "Status", "Owner", "Due"], s.incidents.map((i) => [i.id, i.type, i.title, i.severity, i.status, empName(i.owner), fmtDate(i.dueAt)]), [9, 16, 33, 9, 11, 12, 10], { highlight: (row) => (row[3] === "critical" ? "danger" : null) });
      for (const i of s.incidents.filter((x) => x.history.length).slice(0, 10)) { b.h2(`${i.id} — ${i.title}`); b.table(["Date", "By", "Change", "Note"], i.history.map((h) => [fmtDate(h.at), empName(h.by), `${h.from} → ${h.to}`, h.note]), [14, 18, 22, 46]); }
      break;
    }
    case "vendors": {
      b.callout("Document statuses reflect records on file in this demo. LendTrace does not verify or certify vendor attestations; fictional vendors hold no real certifications.", "info");
      b.table(["Vendor", "Criticality", "Due diligence", "Controls report", "Security assessment", "Renewal"], s.vendors.map((v) => [v.name, v.criticality, v.dueDiligence.replace(/_/g, " "), v.socReport.replace(/_/g, " ") + (v.socReportExpires ? ` (exp. ${fmtDate(v.socReportExpires)})` : ""), v.securityAssessment.replace(/_/g, " "), fmtDate(v.contractRenewal)]), [20, 10, 12, 24, 16, 14], { highlight: (row) => (/expired|overdue|not provided/.test(String(row[2]) + row[3] + row[4]) ? "warn" : null) });
      break;
    }
    case "integrity": {
      const cov = coverageSummary(s, loans); const v = s.lastVerification;
      b.h1("Audit coverage"); b.kv([["Expected decision events", cov.expected], ["Captured", cov.captured], ["Missing", cov.missing], ["Late (>24h ingestion lag)", cov.late], ["Manually attested", cov.attested], ["Coverage", fmtPct(cov.pct, 2)]]);
      b.h2("Missing expected events (first 60)"); b.table(["Application", "Missing event"], cov.gaps.slice(0, 60).map((g) => [g.loanId, g.type.replace(/_/g, " ")]));
      b.h1("Hash-chain verification"); b.kv(v ? [["Last run", fmtDateTime(v.at)], ["Run by", empName(v.by)], ["Demo history records checked", v.checked], ["Failures", v.failures.length], ["Demo history head hash", v.headHash], ...(v.database ? [["Database ledger records checked", v.database.checked], ["Database ledger chain", v.database.ok ? "Intact" : "BROKEN"], ["Database ledger head hash", v.database.headHash]] as [string, unknown][] : [])] : [["Status", "Verification has not been run in this workspace yet. Run it from the AI Activity Ledger."]]);
      if (v?.failures.length) b.table(["Event", "Seq", "Failure", "Application"], v.failures.map((x) => [x.id, x.seq, x.kind.replace(/_/g, " "), x.loanId ?? "—"]));
      b.callout("Prototype integrity is application-level (tamper-evident hash chain). It is not immutable storage. Production would add write-once storage, external hash anchoring and independent key management.", "warn");
      break;
    }
    case "exam": {
      b.h1("Readiness criteria"); b.table(["Criterion", "Weight", "Result", "Points"], r.crit.map((c) => [c.label, c.weight, c.value, (c.weight * c.score).toFixed(1)]), [55, 10, 22, 13]);
      b.para(`Internal readiness score ${r.total.toFixed(0)} / ${r.max}. Not a regulatory rating or certification.`);
      b.h1("Evidence inventory"); b.kv(kpiRows.slice(0, 8));
      b.h1("Open items"); b.bullets(r.crit.filter((c) => c.score < 1).map((c) => `${c.label}: ${c.value}`));
      b.h1("Policies in effect"); b.table(["Policy", "Version", "Effective", "Approved by"], s.policyVersions.filter((p) => p.status === "effective").map((p) => [POLICIES.find((x) => x.id === p.policyId)?.name, p.version, fmtDate(p.effectiveFrom), p.approvedBy]));
      break;
    }
  }
  return b.doc();
}

/** Compute and draw in one step (domain tests). */
export const evidencePackage = (st: Store, c: Complaint, user: string, role: RoleId) => renderDoc(evidencePackageDoc(st.s, c, user, role));
export const buildReport = async (st: Store, id: ReportId, f: Filters, user: string, role: RoleId) => renderDoc(buildReportDoc(st.s, id, f, user, role));

// ---------------- CSV ----------------
const afterControls = (c?: ControlledStat) => { const f = (v?: number) => (v != null && isFinite(v) ? (v * 100).toFixed(2) : ""); return { controlled_diff_pp: f(c?.diff), controlled_lo_pp: f(c?.lo), controlled_hi_pp: f(c?.hi), controlled_p_value: c?.p?.toFixed(4) ?? "" }; };
export function reportCsv(s: State, id: ReportId, f: Filters, role: RoleId) {
  const loans = filterLoans(s.loans, f); const th = s.thresholds;
  switch (id) {
    case "fair_lending": {
      const rows: Record<string, unknown>[] = [];
      for (const product of ["auto", "personal", "card", "heloc", "mortgage"]) for (const stage of ["ai", "final"] as const) {
        const issue = selectionIssue(s, f, product, role) ?? (tooSmall(loans.filter((l) => l.product === product), role) ? "Too few applications in a group" : null);
        // Say that figures are missing: an empty file would read as "nothing to report".
        if (issue) { rows.push({ product, stage, group: "not shown", n: "", approval_rate: "", diff_pp: "", ratio: "", p_value: "", ...afterControls(undefined), small_sample: "", classification: issue }); continue; }
        const fr = fairness(s, { loans: loans.filter((l) => l.product === product), attr: "cohort", metric: "approval", stage, control: "product_score_dti", th });
        for (const g of fr.groups) rows.push({ product, stage, group: g.group, n: g.n, approval_rate: g.value.toFixed(4), diff_pp: (g.diff * 100).toFixed(2), ratio: g.ratio?.toFixed(3) ?? "", p_value: g.p?.toFixed(4) ?? "", ...afterControls(fr.controlled.find((c) => c.group === g.group)), small_sample: g.small, classification: g.classification });
      }
      return toCsv(rows);
    }
    case "overrides": return toCsv(s.overrides.filter((o) => loans.some((l) => l.id === o.loanId)).map((o) => ({ id: o.id, loan: o.loanId, at: new Date(o.at).toISOString(), by: empName(o.by), kind: o.kind, from: o.from, to: o.to, justification: o.justification, documentation: o.documentation, within_authority: o.withinAuthority, second_approver: empName(o.secondApprover) })));
    case "inventory": return toCsv(s.aiSystems.map((x) => ({ id: x.id, name: x.name, vendor: vendorName(x.vendorId), department: x.department, risk: x.risk, status: x.status, purpose: x.purpose })));
    case "exceptions": return toCsv(loans.filter((l) => l.exception).map((l) => ({ loan: l.id, date: fmtDate(l.appAt), product: l.product, policy: l.policyVersionId, rule: l.exception!.rule, approver: empName(l.exception!.approvedBy), note: l.exception!.note })));
    case "complaints": return toCsv(s.complaints.map((c) => ({ id: c.id, source: c.source, type: c.type, loan: c.loanId ?? "", received: fmtDate(c.receivedAt), due: fmtDate(c.dueAt), stage: c.stage, status: c.status, findings: c.findings.map((x) => x.classification).join(";") })));
    case "incidents": return toCsv(s.incidents.map((i) => ({ id: i.id, type: i.type, title: i.title, severity: i.severity, status: i.status, owner: empName(i.owner), discovered: fmtDate(i.discoveredAt), due: fmtDate(i.dueAt) })));
    case "vendors": return toCsv(s.vendors.map((v) => ({ id: v.id, name: v.name, criticality: v.criticality, due_diligence: v.dueDiligence, controls_report: v.socReport, report_expires: fmtDate(v.socReportExpires), security: v.securityAssessment, renewal: fmtDate(v.contractRenewal) })));
    case "integrity": return toCsv(coverageSummary(s, loans).gaps.map((g) => ({ loan: g.loanId, missing_event: g.type })));
    case "model": return toCsv(["AIS-001", "AIS-002"].flatMap((sys) => modelRisk(s, sys, th).rows.map((x) => ({ system: sys, version: x.mv.version, n: x.n, ai_approve: x.approve.toFixed(4), override: isFinite(x.override) ? x.override.toFixed(4) : "", psi_credit: x.psiCredit?.toFixed(4) ?? "", auc: x.auc?.toFixed(4) ?? "" }))));
    // Loan rows without monitoring data, for every role.
    default: return loansCsv(loans.map((l) => scopeLoan(l, role)), false);
  }
}

export function loansCsv(loans: import("./types").Loan[], canProtected: boolean) {
  return toCsv(loans.map((l) => ({ id: l.id, application_date: new Date(l.appAt).toISOString().slice(0, 10), product: l.product, branch: l.branch, amount: l.amount, score: l.score, dti: l.dti, ltv: l.ltv ?? "", ai_system: l.aiSystemId, model_version: mvById(l.modelVersionId)?.version, ai_recommendation: l.aiRec, ai_reason_codes: l.aiReasonCodes.map((c) => c.code).join(";"), policy_version: l.policyVersionId, human_review: l.reviewStatus, final_decision: l.final, final_reasons: l.finalReasons.map((r) => r.code).join(";"), apr: l.apr ?? "", ...(canProtected ? { monitoring_cohort: l.mon?.cohort ?? "", monitoring_age_band: l.mon?.ageBand ?? "" } : {}) })));
}

export { draftResponse };
export const _unused = { DEMO_NOW, DAY, mean, GROUPS, REASON_CODES, aaAnalysis, AA_LABEL, decided };
