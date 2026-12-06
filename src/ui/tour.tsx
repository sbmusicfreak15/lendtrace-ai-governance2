import { useEffect } from "react";
import { useApp, navigate, useRoute } from "./ctx";
import { Btn, Icon } from "./components";

export function Tour() {
  const app = useApp(); const { s } = app; const route = useRoute();
  const c1005 = s.complaints.find((c) => c.loanId === "LN-DEMO-1005")?.id ?? s.complaints[0]?.id;
  const steps: { title: string; body: string; path: string; q?: Record<string, string>; role?: string }[] = [
    { title: "1. The executive dashboard", body: "Every tile is computed from the underlying records. Note the AI-assisted share, the directional override rate, audit coverage and the open fair lending review signals.", path: "/app" },
    { title: "2. Spot a review signal", body: "Scroll to “Alerts & review signals”. The high-severity alert says the AI decline rate for personal and auto loans changed for Cohort B after UnderwriteIQ v2.5. It is classified “Requires investigation” — not a conclusion.", path: "/app", q: { tab: "alerts" } },
    { title: "3. Open the analytics", body: "AI-recommendation vs. final-decision approval rates by cohort since the v2.5 deployment, with n, ratios, p-values and small-sample flags. Compare how the ratio changes after human review.", path: "/app/fairness", q: { product: "personal", stage: "compare", from: "2026-04-01", attr: "cohort" } },
    { title: "4. Investigate an affected application", body: "LN-DEMO-1005 was declined after v2.5. The decision strip separates the AI recommendation, policy evaluation, human action, final decision and notice.", path: "/app/loans/LN-DEMO-1005" },
    { title: "5. Inspect the historical AI recommendation", body: "Expand the “AI model executed” event: model version, secure input/output references, source-provided reason codes (R10 — limited time at residence) and the vendor score with its definition. Nothing is re-run.", path: "/app/loans/LN-DEMO-1005", q: { tab: "timeline" } },
    { title: "6. Examine human review and overrides", body: "LN-DEMO-1002: an AI approval was overridden to a decline with “does not seem like a good fit” — insufficient documentation, no evidence, and a notice reason the file doesn't support. Open the Reconstruction tab to see facts vs. missing evidence.", path: "/app/loans/LN-DEMO-1002", q: { tab: "reconstruct" } },
    { title: "7. Review the policy in effect at the time", body: "LN-DEMO-1007 was declined at 47% DTI under Consumer Lending Policy v3.2 (max 45%). v4.0 later raised the limit to 50%, but the historical decision stays linked to v3.2.", path: "/app/loans/LN-DEMO-1007", q: { tab: "policy" } },
    { title: "8. Compare similarly situated applications", body: "Back on LN-DEMO-1005: LN-DEMO-1005B has nearly identical score, DTI and income but was approved. The side-by-side view highlights the difference — residence tenure and the v2.5 reason code.", path: "/app/loans/LN-DEMO-1005", q: { tab: "compare" } },
    { title: "9. Open the complaint investigation", body: "A simulated CFPB complaint alleges the denial was based on where the applicant lives. The case workspace links the decision record, comparables, alerts and integrity results.", path: `/app/complaints/${c1005}` },
    { title: "10. Document findings", body: "Open the Findings tab and record a finding — e.g. “Potential disparity” or “Remediation required” with the evidence basis. Statistical thresholds alone never establish unlawful discrimination.", path: `/app/complaints/${c1005}`, q: { tab: "findings" } },
    { title: "11. Initiate corrective action", body: "On the Corrective actions tab, initiate remediation — e.g. suspend the residence-stability feature pending fairness re-testing and re-review affected declines. Advance the lifecycle; independent review must be done by someone else.", path: `/app/complaints/${c1005}`, q: { tab: "actions" } },
    { title: "12. Download the evidence package", body: "Click “Evidence package (PDF)” at the top right. It contains the case summary, allegation, chronology, AI outputs, human actions, policy versions, notice, comparables, missing information, integrity verification, findings and corrective actions.", path: `/app/complaints/${c1005}` },
  ];
  const i = Math.min(app.tourStep, steps.length - 1); const st = steps[i];
  useEffect(() => { if (app.role !== "compliance_officer") app.setRole("compliance_officer"); }, []);
  useEffect(() => { const want = st.path; if (route.path !== want || (st.q && Object.entries(st.q).some(([k, v]) => route.query[k] !== v))) navigate(st.path, st.q); }, [i]);
  return (
    <div className="tour" role="dialog" aria-label="Guided demonstration">
      <div className="tour-h"><span className="row gap-xs"><Icon name="compass" size={15} />Guided demo • {i + 1} / {steps.length}</span><button className="icon-btn" onClick={() => app.setTour(false)} aria-label="Close guided demo"><Icon name="close" size={14} /></button></div>
      <div className="tour-bar"><div style={{ width: `${((i + 1) / steps.length) * 100}%` }} /></div>
      <strong>{st.title}</strong>
      <p>{st.body}</p>
      <div className="row gap-s"><Btn size="sm" disabled={i === 0} onClick={() => app.setTourStep(i - 1)}>Back</Btn>{i < steps.length - 1 ? <Btn size="sm" kind="primary" onClick={() => app.setTourStep(i + 1)}>Next</Btn> : <Btn size="sm" kind="primary" onClick={() => { app.setTour(false); app.toast("Tour complete — explore freely or switch roles from the profile menu", "info"); }}>Finish</Btn>}<Btn size="sm" kind="ghost" onClick={() => navigate(st.path, st.q)}>Go to step</Btn></div>
    </div>
  );
}
