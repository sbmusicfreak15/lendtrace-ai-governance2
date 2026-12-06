// Domain-layer acceptance tests. Run with `npm test` (bundles with esbuild, runs in Node).
import assert from "node:assert/strict";
import { Store, type JournalAction } from "../src/data/store";
import { dashboard, fairness, aaAnalysis, comparables, loanCoverage, coverageSummary, isApproved, decided } from "../src/data/analytics";
import { reconstruct, draftResponse } from "../src/data/reconstruct";
import { evidencePackage, buildReport, REPORTS } from "../src/data/reports";
import { can, routeAccess } from "../src/data/permissions";
import { validateEvent } from "../shared/eventSchema.js";
import { sha256 } from "../src/lib/core";

const results: [string, boolean, string][] = [];
async function t(name: string, fn: () => void | Promise<void>) {
  try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, (e as Error).message]); }
}
const CO = { user: "EMP-302", role: "compliance_officer" as const };
const UW = { user: "EMP-101", role: "underwriter" as const };

const st = new Store("crfcu", { persist: false });
const s = () => st.s;

await t("Dataset scale & determinism (§22)", () => {
  assert.ok(s().loans.length >= 5000, "≥5,000 applications"); assert.ok(s().events.length >= 20000, "≥20,000 events");
  assert.equal(s().aiSystems.length, 15); assert.equal(s().vendors.length, 10); assert.ok(s().overrides.length >= 300); assert.ok(s().complaints.length >= 20); assert.ok(s().alerts.length + s().incidents.length >= 30);
  const again = new Store("crfcu", { persist: false });
  assert.equal(again.s.events[again.s.events.length - 1].hash, s().events[s().events.length - 1].hash, "regeneration yields identical chain head");
});
await t("SHA-256 implementation matches known vector", () => { assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"); });
await t("AC1 dashboard metrics are computed from records", () => {
  const d = dashboard(s(), {});
  const dec = s().loans.filter(decided);
  assert.equal(d.kpi.final.declined, dec.filter((l) => l.final === "declined").length);
  assert.equal(d.kpi.aiRec.approve, dec.filter((l) => l.aiRec === "approve").length);
  assert.ok(Math.abs(d.kpi.approvalRate - dec.filter(isApproved).length / dec.length) < 1e-9);
  const d2 = dashboard(s(), { product: "card" }); assert.notEqual(d2.kpi.apps, d.kpi.apps, "filters change metrics");
});
await t("AC4 AI recommendation is stored separately from final decision", () => {
  const l = s().loanById.get("LN-DEMO-1002")!; assert.equal(l.aiRec, "approve"); assert.equal(l.final, "declined"); assert.equal(l.reviewStatus, "overridden");
});
await t("AC5 overrides require documented justification", () => {
  const p = s().loans.find((l) => l.final === "pending" && l.aiRec === "approve")!;
  assert.throws(() => st.dispatch("decision.review", { loanId: p.id, decision: "decline", reasons: ["R01"], justification: "no" }, UW), /justification/);
  st.dispatch("decision.review", { loanId: p.id, decision: "decline", reasons: ["R01"], justification: "Verified two undisclosed tradelines; recalculated DTI exceeds policy maximum." }, UW);
  assert.equal(s().loanById.get(p.id)!.final, "declined"); assert.equal(s().loanById.get(p.id)!.aiRec, "approve", "AI rec preserved");
});
await t("AC6 historical records cannot be modified through workflows; corrections append", () => {
  const hist = s().loans.find((l) => l.final === "declined" && !l.demo)!;
  assert.throws(() => st.dispatch("decision.review", { loanId: hist.id, decision: "approve", reasons: [], justification: "Trying to change a historical decision directly here." }, UW), /immutable|awaiting review/);
  const ev = (s().eventsByLoan.get(hist.id) || []).find((e) => e.type === "final_decision")!; const before = JSON.stringify(ev); const n = s().events.length;
  st.dispatch("record.correct", { eventId: ev.id, field: "reasonCodes", newValue: "R01", reason: "Reason code transcription error confirmed against LOS file." }, CO);
  assert.equal(JSON.stringify(ev), before, "original unchanged"); assert.equal(s().events.length, n + 1); assert.equal(s().events[n].corrects, ev.id);
});
await t("AC7 integrity verification detects altered records", () => {
  const v = st.verify("EMP-501"); assert.ok(v.failures.length >= 2, "seeded tampered records detected");
  assert.ok(v.failures.some((f) => f.loanId === "LN-DEMO-1006"));
  const sys = { user: "EMP-701", role: "system_admin" as const };
  const r = st.dispatch("admin.tamper", {}, sys); const v2 = st.verify("EMP-501");
  assert.ok(v2.failures.some((f) => f.id === r.eventId), "simulated out-of-band edit detected");
});
await t("AC8 historical decisions keep their policy version after a new version is published", () => {
  const l = s().loanById.get("LN-DEMO-1007")!; assert.equal(l.policyVersionId, "POL-CL-3.2");
  const d = st.dispatch("policy.draft", { baseVersionId: "POL-CL-4.0", rules: { maxDti: 52 }, changeSummary: "Test draft raising DTI to 52%" }, { user: "EMP-201", role: "lending_manager" });
  st.dispatch("policy.submit", { id: d.id }, { user: "EMP-201", role: "lending_manager" });
  assert.throws(() => st.dispatch("policy.approve", { id: d.id }, { user: "EMP-201", role: "lending_manager" }), /permission|Segregation/);
  st.dispatch("policy.approve", { id: d.id }, { user: "EMP-301", role: "compliance_officer" });
  assert.equal(s().loanById.get("LN-DEMO-1007")!.policyVersionId, "POL-CL-3.2");
  assert.equal(s().policyVersions.find((v) => v.id === "POL-CL-4.0")!.status, "superseded");
});
await t("AC9/10 fair lending analytics respond to filters and classify signals (not conclusions)", () => {
  const th = s().thresholds;
  const v25 = s().loans.filter((l) => l.product === "personal" && l.appAt >= Date.UTC(2026, 3, 1));
  const ai = fairness(s(), { loans: v25, attr: "cohort", metric: "approval", stage: "ai", control: "none", th });
  const fin = fairness(s(), { loans: v25, attr: "cohort", metric: "approval", stage: "final", control: "none", th });
  const bAi = ai.groups.find((g) => g.group === "Cohort B")!, bFin = fin.groups.find((g) => g.group === "Cohort B")!;
  assert.ok(bAi.ratio! < th.airReview, `S1 AI ratio < threshold (${bAi.ratio})`); assert.ok(bFin.ratio! > bAi.ratio!, "S3 human review reduces gap");
  assert.ok(["potential_disparity", "statistical_anomaly"].includes(bAi.classification));
  const all = fairness(s(), { loans: s().loans, attr: "cohort", metric: "approval", stage: "final", control: "none", th });
  assert.notEqual(all.groups[1].n, ai.groups[1].n);
  const heloc = fairness(s(), { loans: s().loans.filter((l) => l.product === "heloc"), attr: "ageBand", metric: "approval", stage: "final", control: "none", th });
  assert.ok(heloc.groups.find((g) => g.group === "62+")!.small, "S5 small-sample warning");
  const ctrl = fairness(s(), { loans: s().loans.filter((l) => l.appAt < Date.UTC(2026, 3, 1)), attr: "cohort", metric: "denial", stage: "final", control: "product", th });
  assert.ok(ctrl.controlled.length > 0 && isFinite(ctrl.controlled[0].diff), "controlled comparison computed");
});
await t("AC11 comparable applications", () => { const c = comparables(s(), s().loanById.get("LN-DEMO-1005")!); assert.ok(c.matches.some((m) => m.loan.id === "LN-DEMO-1005B")); });
await t("AC12 adverse action discrepancies identified and reviewable", () => {
  const a = aaAnalysis(s(), s().loanById.get("LN-DEMO-1004")!, s().thresholds)!; assert.ok(a.issues.some((i) => i.issue === "inconsistent_reason"));
  const b = aaAnalysis(s(), s().loanById.get("LN-DEMO-1002")!, s().thresholds)!; assert.ok(b.issues.some((i) => i.issue === "unsupported_reason"));
  st.dispatch("aa.review", { loanId: "LN-DEMO-1004", result: "needs_correction", note: "Notice cites R02 but decision reason was R01." }, CO);
  assert.equal(aaAnalysis(s(), s().loanById.get("LN-DEMO-1004")!, s().thresholds)!.review!.result, "needs_correction");
});
await t("AC13 complaint lifecycle with controls", () => {
  const r = st.dispatch("complaint.create", { source: "CFPB", type: "Alleged discrimination", allegation: "Applicant alleges unfair denial by automated system.", loanId: "LN-DEMO-1002", investigator: "EMP-302" }, CO);
  const c = () => s().complaints.find((x) => x.id === r.id)!;
  assert.equal(c().stage, 2);
  st.dispatch("complaint.advance", { id: r.id }, CO); st.dispatch("complaint.advance", { id: r.id }, CO); st.dispatch("complaint.advance", { id: r.id }, CO);
  assert.ok(c().legalHold);
  assert.throws(() => st.dispatch("complaint.advance", { id: r.id }, CO), /finding/);
  st.dispatch("complaint.finding", { id: r.id, classification: "substantiated", summary: "Override lacked verifiable rationale; notice reason unsupported by file." }, CO);
  st.dispatch("complaint.advance", { id: r.id }, CO); st.dispatch("complaint.action", { id: r.id, action: "Offer reconsideration under policy in effect", owner: "EMP-201" }, CO); st.dispatch("complaint.advance", { id: r.id }, CO);
  assert.throws(() => st.dispatch("complaint.advance", { id: r.id }, CO), /Independent review/);
  st.dispatch("complaint.advance", { id: r.id }, { user: "EMP-301", role: "compliance_officer" });
  st.dispatch("complaint.advance", { id: r.id, outcome: "Substantiated; reconsideration offered and reviewer retrained." }, { user: "EMP-301", role: "compliance_officer" });
  assert.equal(c().status, "closed");
  const draft = draftResponse(s(), c(), (e) => st.verifyOne(e));
  assert.ok(!/acted lawfully|in compliance with all|complied with (the )?law/i.test(draft), "draft never asserts lawfulness"); assert.ok(/DRAFT/.test(draft));
});
await t("AC14 evidence package PDF generated", async () => {
  const c = s().complaints.find((x) => x.loanId === "LN-DEMO-1001")!; const r = await evidencePackage(st, c, CO.user, CO.role);
  assert.ok(r.bytes.length > 5000); assert.equal(String.fromCharCode(...r.bytes.slice(0, 4)), "%PDF");
  for (const rep of REPORTS) { const o = await buildReport(st, rep.id, {}, CO.user, CO.role); assert.ok(o.bytes.length > 2000, rep.id); }
});
await t("AC15 incidents: create from alert and run lifecycle with independent verification", () => {
  const al = s().alerts.find((a) => a.status === "open")!;
  const r = st.dispatch("incident.create", { type: "Policy inconsistency", title: "Test incident from alert", severity: "high", fromAlert: al.id, owner: "EMP-302" }, CO);
  st.dispatch("incident.transition", { id: r.id, to: "investigating" }, CO);
  assert.throws(() => st.dispatch("incident.transition", { id: r.id, to: "remediating" }, CO), /root cause/);
  st.dispatch("incident.transition", { id: r.id, to: "remediating", rootCause: "Missing control" }, CO);
  st.dispatch("incident.remediation", { id: r.id, action: "Add second-approval control" }, CO);
  st.dispatch("incident.transition", { id: r.id, to: "verification" }, CO);
  assert.throws(() => st.dispatch("incident.transition", { id: r.id, to: "closed" }, CO), /Independent/);
  st.dispatch("incident.transition", { id: r.id, to: "closed", note: "Verified" }, { user: "EMP-301", role: "compliance_officer" });
});
await t("AC16 simulated events propagate to ledger, loans, alerts and metrics", () => {
  const n = s().events.length, a = s().alerts.length, before = dashboard(s(), {}).kpi.interactions;
  st.dispatch("simulator.run", { scenario: "aa_mismatch" }, CO); st.dispatch("simulator.run", { scenario: "missing_event" }, CO);
  assert.ok(s().events.length > n); assert.ok(s().alerts.length >= a + 2); assert.ok(dashboard(s(), {}).kpi.interactions > before);
  const sim = s().loans.filter((l) => l.flags.includes("simulated")); assert.ok(sim.length >= 2); assert.ok(s().events.slice(n).every((e) => e.provenance === "simulated" || e.type !== "ai_model_execution"));
});
await t("AC17 imports validate records and detect duplicates", () => {
  const bad = validateEvent({ eventType: "model_score", occurredAt: "yesterday" }); assert.equal(bad.ok, false);
  const noDef = validateEvent({ eventType: "ai_model_execution", occurredAt: "2026-11-30T10:00:00Z", sourceSystem: "x", sourceRecordId: "1", actor: "a", actorRole: "ai_system", department: "d", loanId: "L", systemId: "AIS-001", modelVersion: "2.5", confidence: 0.9 }); assert.equal(noDef.ok, false, "confidence without definition rejected");
  const good = validateEvent({ eventId: "IMP-T1", eventType: "human_review", occurredAt: "2026-11-30T10:00:00Z", sourceSystem: "LOS", sourceRecordId: "HR-T1", actor: "EMP-101", actorRole: "underwriter", department: "Consumer Lending", loanId: "LN-DEMO-1001" }); assert.equal(good.ok, true);
  const r1 = st.dispatch("import.batch", { format: "json", fileName: "t.json", received: 1, errors: [], events: [{ ...good.event, _row: 1 }] }, { user: "EMP-701", role: "system_admin" });
  const r2 = st.dispatch("import.batch", { format: "json", fileName: "t.json", received: 1, errors: [], events: [{ ...good.event, _row: 1 }] }, { user: "EMP-701", role: "system_admin" });
  assert.equal(r1.batch.accepted, 1); assert.equal(r2.batch.duplicates, 1);
});
await t("AC18 permissions restrict sensitive functionality", () => {
  assert.equal(can("underwriter", "view_protected"), false); assert.equal(can("lending_manager", "view_protected"), false); assert.equal(can("compliance_officer", "view_protected"), true);
  assert.ok(routeAccess("underwriter", "/app/fairness")); assert.ok(routeAccess("external_examiner", "/app/loans")); assert.equal(routeAccess("external_examiner", "/app/reports"), null);
  assert.throws(() => st.dispatch("complaint.create", { source: "CFPB", allegation: "x".repeat(20) }, UW), /permission/);
  assert.throws(() => st.dispatch("import.batch", { format: "json", events: [], errors: [] }, UW), /permission/);
  assert.equal(can("internal_auditor", "record_correction"), false, "auditor read-only");
});
await t("AC19 missing evidence identified explicitly", () => {
  const l = s().loanById.get("LN-DEMO-1006")!; const rec = reconstruct(s(), l, (e) => st.verifyOne(e));
  assert.ok(rec.missing.includes("AI model execution record")); assert.ok(rec.integrity.failed.length >= 1);
  assert.ok(rec.sections.some((x) => x.items.some((i) => i.basis === "missing")));
  assert.ok(coverageSummary(s(), s().loans).missing > 0); assert.ok(loanCoverage(l, s().eventsByLoan.get(l.id) || []).some((c) => c.status === "missing"));
});
await t("AC20 journal replay reproduces state (persistence model)", () => {
  const journal: JournalAction[] = JSON.parse(JSON.stringify(s().journal));
  const replay = new Store("crfcu", { persist: false, journal });
  assert.equal(replay.s.events.length, s().events.length); assert.equal(replay.s.complaints.length, s().complaints.length); assert.equal(replay.s.incidents.length, s().incidents.length);
});
await t("AC22 no real borrower identifiers in synthetic data", () => {
  const json = JSON.stringify(s().loans.slice(0, 500)); assert.ok(!/\b\d{3}-\d{2}-\d{4}\b/.test(json), "no SSN patterns"); assert.ok(s().loans.every((l) => /^BR-/.test(l.borrowerRef)));
});
await t("Tenant isolation: second institution has its own dataset", () => {
  const h = new Store("hcb", { persist: false }); assert.ok(h.s.loans.every((l) => l.inst === "hcb")); assert.ok(!h.s.loanById.has("LN-DEMO-1001"));
});

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} passed`);
if (fail) process.exit(1);
