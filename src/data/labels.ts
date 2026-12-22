// Fixed lists and labels used by the engine, the server and the UI. No logic, so the browser can import them alone.
import type { FindingClass, Thresholds } from "./types";

export const STAGES = ["Complaint received", "Investigator assigned", "Evidence preserved", "Preliminary review", "Comparative analysis", "Findings documented", "Corrective action initiated", "Independent review", "Investigation closed"];
export const FINDING_CLASSES: FindingClass[] = ["potential_disparity", "statistical_anomaly", "requires_investigation", "insufficient_evidence", "suspected_policy_inconsistency", "substantiated", "dismissed", "remediation_required"];
export const FINDING_LABEL: Record<FindingClass, string> = { potential_disparity: "Potential disparity", statistical_anomaly: "Statistical anomaly", requires_investigation: "Requires investigation", insufficient_evidence: "Insufficient evidence", suspected_policy_inconsistency: "Suspected policy inconsistency", substantiated: "Substantiated finding following human review", dismissed: "Dismissed following review", remediation_required: "Remediation required" };
export const INCIDENT_TYPES = ["Potential fair lending disparity", "Unauthorized AI usage", "Sensitive data exposure", "Missing human review", "Invalid model output", "Policy inconsistency", "Missing decision records", "Adverse action mismatch", "Model performance anomaly", "Vendor security concern", "Audit integrity failure"];

export const DEFAULT_THRESHOLDS: Thresholds = { airReview: 0.8, ppReview: 0.05, minSample: 30, pValue: 0.05, overrideRateMultiple: 2.5, psiAlert: 0.2, approvalShiftPp: 0.05, overrideRateAlert: 0.15, aaNoticeDays: 30 };
