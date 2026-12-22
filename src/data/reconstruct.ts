// Decision reconstruction and evidence-grounded drafting.
// Uses ONLY preserved records. Never re-runs a model and never invents rationale.

import { fmtDateTime, fmtDate, fmtMoney, DAY, DEMO_NOW } from "../lib/core";
import { empName, productLabel, branchName, mvById, systemName, REASON_CODES, POLICIES, INSTITUTIONS } from "./reference";
import { aaAnalysis, comparables, loanCoverage, AA_LABEL } from "./analytics";
import { proposalSentences } from "./approvals";
import type { State } from "./store";
import { FINDING_LABEL, STAGES } from "./store";
import type { AIEvent, Complaint, Loan } from "./types";

export type Basis = "fact" | "rationale" | "attested" | "missing" | "integrity";
export interface ReconItem { basis: Basis; text: string; ref?: string }
export interface Reconstruction { loanId: string; generatedAt: number; sections: { title: string; items: ReconItem[] }[]; summary: string; integrity: { checked: number; failed: string[] }; missing: string[] }

export const BASIS_LABEL: Record<Basis, string> = { fact: "Known fact (source record)", rationale: "Documented rationale", attested: "Manually attested", missing: "Missing evidence", integrity: "Integrity concern" };

export function reconstruct(s: State, l: Loan, verifyOne: (e: AIEvent) => boolean): Reconstruction {
  const evs = (s.eventsByLoan.get(l.id) || []).slice().sort((a, b) => a.at - b.at);
  const failed = evs.filter((e) => !verifyOne(e)).map((e) => e.id);
  const cov = loanCoverage(l, evs, s.thresholds.aaNoticeDays);
  const missing = cov.filter((c) => c.status === "missing").map((c) => c.label);
  const mv = mvById(l.modelVersionId);
  const pv = s.policyVersions.find((p) => p.id === l.policyVersionId);
  const ov = l.overrideId ? s.overrides.find((o) => o.id === l.overrideId) : undefined;
  const termOvs = s.overrides.filter((o) => o.loanId === l.id && !["approve_to_decline", "decline_to_approve", "refer_to_approve", "refer_to_decline"].includes(o.kind));
  const aa = aaAnalysis(s, l, s.thresholds);
  const evOf = (t: string) => evs.find((e) => e.type === t);
  const basisOf = (e?: AIEvent): Basis => (!e ? "missing" : failed.includes(e.id) ? "integrity" : e.provenance === "manually_attested" ? "attested" : "fact");
  const sections: Reconstruction["sections"] = [];

  const app = evOf("application_received");
  sections.push({ title: "Application", items: [
    { basis: basisOf(app), text: app ? `${productLabel(l.product)} application ${l.id} for ${fmtMoney(l.amount)} (${l.purpose}) received ${fmtDateTime(l.appAt)} at ${branchName(l.branch)} via ${l.channel}.` : "Application receipt event not found in ledger.", ref: app?.id },
    { basis: "fact", text: `Recorded underwriting inputs: credit score ${l.score}, DTI ${l.dti}%${l.ltv != null ? `, LTV ${l.ltv}%` : ""}, verified income ${fmtMoney(l.income)}, ${l.delinq24} delinquency(ies) in 24 months, revolving utilization ${(l.utilization * 100).toFixed(0)}%, employment ${l.employmentYears} yrs.`, ref: app ? `${app.inputRef}` : undefined },
  ] });

  const ex = evOf("ai_model_execution");
  const aiItems: ReconItem[] = [];
  if (ex) {
    aiItems.push({ basis: basisOf(ex), text: `${systemName(l.aiSystemId)} v${mv?.version} executed ${fmtDateTime(ex.at)} and recommended ${String(ex.recommendation).toUpperCase()}.`, ref: ex.id });
    aiItems.push(ex.reasonCodes?.length ? { basis: basisOf(ex), text: `Source-provided reason codes: ${ex.reasonCodes.map((c) => `${c} (${REASON_CODES[c] ?? c})`).join("; ")}.`, ref: ex.id } : { basis: "missing", text: "No reason codes were provided by the source system." });
    aiItems.push(ex.confidence != null ? { basis: "fact", text: `Model output value ${ex.confidence} — ${ex.confidenceDefinition}.`, ref: ex.id } : { basis: "missing", text: `No numeric score/confidence provided by source (${ex.confidenceDefinition ?? "not defined"}). LendTrace does not infer one.` });
    aiItems.push({ basis: "missing", text: "Feature-level explanation beyond vendor reason codes is not available in preserved evidence (vendor documentation limits explanations to top reason codes)." });
  } else {
    aiItems.push({ basis: "missing", text: `Expected AI model execution record is missing. The loan record references ${systemName(l.aiSystemId)} v${mv?.version}, but the original recommendation, inputs and reason codes cannot be confirmed from the ledger. LendTrace will not re-run a current model to substitute for the historical output.` });
  }
  if (mv) aiItems.push({ basis: "fact", text: `Model version ${mv.version} deployed ${fmtDate(mv.deployedAt)}${mv.retiredAt ? `, retired ${fmtDate(mv.retiredAt)}` : " (current)"}; validation status: ${mv.validation.replace(/_/g, " ")}.` });
  sections.push({ title: "AI recommendation (historical)", items: aiItems });

  const pe = evOf("policy_evaluation");
  sections.push({ title: "Policy in effect", items: [
    { basis: "fact", text: `Decision is linked to ${pv?.id} (${POLICIES.find((p) => p.id === pv?.policyId)?.name} v${pv?.version}), effective ${fmtDate(pv?.effectiveFrom)}${pv?.effectiveTo ? ` to ${fmtDate(pv.effectiveTo)}` : ""}${pv?.status === "superseded" ? " — since superseded; the historical association is preserved" : ""}.` },
    ...(pe ? l.checks.map((c): ReconItem => ({ basis: basisOf(pe), text: `${c.label}: ${c.value} vs limit ${c.limit} — ${c.pass ? "PASS" : "FAIL"}.`, ref: pe.id })) : [{ basis: "missing" as Basis, text: "Policy evaluation record is missing from the ledger." }]),
    ...(l.exception ? [{ basis: basisOf(evOf("exception_approval")), text: `Policy exception (${l.exception.rule}) approved by ${empName(l.exception.approvedBy)} on ${fmtDateTime(l.exception.at)}: “${l.exception.note}”.` } as ReconItem] : []),
  ] });

  const hr = evOf("human_review"); const ho = evOf("human_override");
  const humanItems: ReconItem[] = [];
  if (l.reviewStatus === "not_reviewed") humanItems.push({ basis: l.reviewRequired ? "missing" : "fact", text: l.final === "pending" ? "Awaiting human review." : l.reviewRequired ? "Human review was required by the oversight standard but no review is recorded." : "No human review was required; decision was automated within policy." });
  else if (ov) {
    humanItems.push({ basis: basisOf(ho), text: `${empName(ov.by)} overrode the AI recommendation (${ov.from} → ${ov.to}) on ${fmtDateTime(ov.at)}.`, ref: ho?.id });
    humanItems.push({ basis: ov.documentation === "sufficient" ? "rationale" : "missing", text: ov.documentation === "sufficient" ? `Documented justification: “${ov.justification}”.` : `Recorded justification (“${ov.justification}”) does not reference verifiable facts; supporting evidence ${ov.evidence.length ? "is limited" : "is absent"}.` });
    humanItems.push({ basis: ov.withinAuthority ? "fact" : "integrity", text: `${ov.authority}.${ov.secondApprover ? ` Secondary approval: ${empName(ov.secondApprover)}.` : ""}` });
  } else humanItems.push({ basis: hr ? basisOf(hr) : "missing", text: hr ? `${empName(l.reviewer)} completed human review on ${fmtDateTime(l.reviewAt)} and upheld the AI recommendation.` : `Loan record shows review by ${empName(l.reviewer)}, but the human review event is missing from the ledger.`, ref: hr?.id });
  for (const o of termOvs) humanItems.push({ basis: o.documentation === "sufficient" ? "rationale" : "missing", text: `Terms changed by ${empName(o.by)}: ${o.from} → ${o.to}. Justification: “${o.justification}”.` });
  for (const x of proposalSentences(s, l.id, Date.now())) humanItems.push({ basis: "attested", text: x.text, ref: x.ref });
  sections.push({ title: "Human intervention", items: humanItems });

  const fd = evOf("final_decision");
  sections.push({ title: "Final decision", items: l.final === "pending" ? [{ basis: "fact", text: "No final decision yet." }] : [
    { basis: basisOf(fd), text: fd ? `Final decision ${String(fd.finalDecision).toUpperCase()} recorded ${fmtDateTime(fd.at)} by ${l.decidedBy.startsWith("EMP") ? empName(l.decidedBy) : l.decidedBy}.` : "Final decision event missing from ledger.", ref: fd?.id },
    ...(failed.includes(fd?.id ?? "") ? [{ basis: "integrity" as Basis, text: `The stored final decision record (${fd!.id}) fails integrity verification: its content does not match the hash recorded at ingestion. Value currently stored: ${fd!.finalDecision}; loan system of record: ${l.final}. Treat as unreliable pending investigation.` }] : []),
    { basis: l.finalReasons.length ? "fact" : "missing", text: l.finalReasons.length ? `Recorded principal reasons: ${l.finalReasons.map((r) => r.text).join("; ")}.` : l.final === "declined" ? "No principal reasons recorded for this decline." : "Approved — no adverse reasons." },
    ...(l.apr != null ? [{ basis: "fact" as Basis, text: `Approved terms: ${fmtMoney(l.approvedAmount)} at ${l.apr}% APR${l.recApr != null && l.recApr !== l.apr ? ` (model-recommended ${l.recApr}%)` : ""}.` }] : []),
  ] });

  if (aa) {
    const n = aa.notice;
    sections.push({ title: "Adverse action notice", items: [
      n ? { basis: basisOf(evOf("adverse_action_notice")), text: `Notice ${n.id} issued ${fmtDateTime(n.issuedAt)} via ${n.method}, citing: ${n.reasons.join("; ")}.`, ref: evOf("adverse_action_notice")?.id } : { basis: "missing", text: "No adverse action notice recorded." },
      ...(n ? [{ basis: (n.delivered ? "fact" : "missing") as Basis, text: n.delivered ? `Delivery evidence: ${n.deliveryEvidence}.` : "No delivery documentation recorded." }] : []),
      ...aa.issues.filter((i) => i.issue !== "pending_notice").map((i): ReconItem => ({ basis: i.issue === "ai_final_differ" ? "fact" : "integrity", text: `${AA_LABEL[i.issue]}: ${i.detail}` })),
    ] });
  }
  const comps = comparables(s, l, { limit: 15 });
  sections.push({ title: "Comparable applications (descriptive)", items: [{ basis: "fact", text: comps.matches.length ? `${comps.matches.length} applications with similar product, score (±20), DTI (±3 pts), income (±25%) and delinquency history within 240 days: ${comps.approved} approved, ${comps.declined} declined. Descriptive comparison only; not a causal or legal finding.` : "No sufficiently similar applications found with current tolerances." }] });

  const reasons = l.finalReasons.map((r) => r.text.toLowerCase()).join("; ");
  const summary = [
    `${l.id} (${productLabel(l.product)}, ${fmtMoney(l.amount)}) was received ${fmtDate(l.appAt)}.`,
    ex ? `${systemName(l.aiSystemId)} v${mv?.version} recommended ${l.aiRec}.` : `The AI recommendation cannot be confirmed because its execution record is missing.`,
    `The application was evaluated under ${pv?.id}${pv?.status === "superseded" ? " (since superseded)" : ""}${l.checks.some((c) => !c.pass) ? `, failing: ${l.checks.filter((c) => !c.pass).map((c) => c.label.toLowerCase()).join(", ")}` : ", passing all configured checks"}.`,
    l.reviewStatus === "overridden" && ov ? `${empName(ov.by)} overrode the recommendation (${ov.from} → ${ov.to})${ov.documentation !== "sufficient" ? " without sufficient documented rationale" : " with documented rationale"}.` : l.reviewStatus === "upheld" ? (missing.some((m) => m.startsWith("Human review")) ? `The loan record indicates a human review upheld the recommendation, but no review event was captured to corroborate it.` : `A human reviewer upheld the recommendation.`) : l.reviewRequired && l.final !== "pending" ? `No required human review is recorded.` : "",
    l.final !== "pending" ? `Final decision: ${l.final}${reasons ? ` (${reasons})` : ""}.` : "Final decision pending.",
    aa?.issues.filter((i) => !["pending_notice", "ai_final_differ"].includes(i.issue)).length ? `Notice review flags: ${aa.issues.filter((i) => !["pending_notice", "ai_final_differ"].includes(i.issue)).map((i) => AA_LABEL[i.issue].toLowerCase()).join(", ")}.` : "",
    missing.length ? `Missing evidence: ${missing.join(", ")}.` : "All expected decision events were captured.",
    failed.length ? `${failed.length} ledger record(s) failed integrity verification.` : "All ledger records for this application passed integrity verification.",
  ].filter(Boolean).join(" ");
  return { loanId: l.id, generatedAt: Date.now(), sections, summary, integrity: { checked: evs.length, failed }, missing };
}

/** Evidence-grounded DRAFT complaint response. Never asserts that the institution acted lawfully. */
export function draftResponse(s: State, c: Complaint, verifyOne: (e: AIEvent) => boolean) {
  const l = c.loanId ? s.loanById.get(c.loanId) : undefined;
  const rec = l ? reconstruct(s, l, verifyOne) : null;
  const subst = c.findings.filter((f) => f.classification === "substantiated" || f.classification === "remediation_required");
  const dismissed = c.findings.filter((f) => f.classification === "dismissed");
  const open = c.findings.length === 0 || c.stage < 6;
  const gaps = (rec?.missing.length ?? 0) > 0 || (rec?.integrity.failed.length ?? 0) > 0;
  const lines: string[] = [];
  lines.push("DRAFT — FOR HUMAN REVIEW AND APPROVAL. NOT SENT. Generated from recorded evidence only.");
  lines.push("");
  lines.push(`Re: ${c.id}${c.loanId ? ` — application ${c.loanId}` : ""} (${c.source})`);
  lines.push("");
  lines.push(`Dear [Applicant name],`);
  lines.push("");
  lines.push(`Thank you for contacting us on ${fmtDate(c.receivedAt)} regarding ${c.type.toLowerCase()}. We take concerns about fair treatment seriously and have reviewed the records associated with your application.`);
  if (l && rec) {
    lines.push("");
    lines.push(`Our records show that your ${productLabel(l.product).toLowerCase()} application dated ${fmtDate(l.appAt)} was ${l.final === "counteroffer" ? "offered different terms" : l.final}.${l.finalReasons.length ? ` The principal reason(s) recorded for the decision were: ${l.finalReasons.map((r) => r.text.toLowerCase()).join("; ")}.` : ""}`);
    if (l.aiSystemId) lines.push(`An automated underwriting model provided a recommendation as part of this process${l.reviewStatus !== "not_reviewed" ? ", and an employee reviewed the application before the final decision" : ""}. The model is not provided with information about race, ethnicity, sex, age or other monitoring characteristics.`);
  }
  lines.push("");
  if (open && !subst.length) lines.push("Our review is ongoing. We will provide a further response by [date] once it is complete. [Reviewer: do not send a substantive conclusion until findings are documented.]");
  if (gaps) lines.push("[Reviewer note — not for external use: some records for this application are missing or failed integrity verification. Do not characterize the decision as fully supported until these gaps are resolved.]");
  if (subst.length) {
    lines.push(`Our review identified the following issue(s): ${subst.map((f) => f.summary).join(" ")}`);
    if (c.actions.length) lines.push(`We are taking the following corrective steps: ${c.actions.map((a) => a.action).join("; ")}.`);
    lines.push("[Reviewer: confirm remediation offer and timing with Compliance and counsel before sending.]");
  } else if (dismissed.length && !gaps) {
    lines.push(`Based on the records we reviewed, the decision was based on the factors listed above under the lending policy in effect at the time. ${dismissed.map((f) => f.summary).join(" ")}`);
    lines.push("If you believe any information we relied on was inaccurate, please contact us; you may also reapply or request reconsideration with updated information.");
  }
  lines.push("");
  lines.push("You may also have rights to obtain a copy of the credit report used and to dispute its accuracy with the consumer reporting agency. [Reviewer: insert required disclosures as applicable.]");
  lines.push("");
  lines.push(`Sincerely,\n[Name], [Title]\n${INSTITUTIONS.find((i) => i.id === s.inst)?.name ?? "[Institution]"} (synthetic)`);
  lines.push("");
  lines.push(`— Evidence basis: ${rec ? `${rec.integrity.checked} ledger records (${rec.integrity.failed.length} failed integrity); missing: ${rec.missing.join(", ") || "none"}` : "no linked application"}; findings: ${c.findings.map((f) => FINDING_LABEL[f.classification]).join(", ") || "none yet"}; stage: ${STAGES[c.stage - 1]}.`);
  return lines.join("\n");
}

export function daysOpen(c: Complaint) { return Math.max(0, Math.round(((c.closedAt ?? (c.receivedAt > DEMO_NOW ? Date.now() : DEMO_NOW)) - c.receivedAt) / DAY)); }
