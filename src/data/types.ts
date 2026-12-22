// LendTrace logical data model (prototype). All records are synthetic.

export type RoleId =
  | "system_admin" | "executive" | "compliance_officer" | "risk_manager"
  | "lending_manager" | "underwriter" | "internal_auditor" | "external_examiner";

export type Product = "auto" | "personal" | "card" | "heloc" | "mortgage";
export type Outcome = "approve" | "decline" | "refer";
export type FinalOutcome = "approved" | "declined" | "counteroffer" | "withdrawn" | "pending";
export type RiskTier = "low" | "moderate" | "high" | "critical";
export type Provenance = "source_system" | "imported" | "manually_attested" | "simulated" | "lendtrace_generated";

export interface Institution { id: string; name: string; short: string; type: string; charter: string; regulator: string; size: string }

export interface Employee {
  id: string; name: string; role: RoleId; title: string; branch: string; department: string;
  approvalLimit: number; // max loan amount they may approve via override/exception
  active: boolean;
}

export interface Branch { id: string; name: string; region: string }

export interface Vendor {
  id: string; name: string; category: string; criticality: RiskTier;
  dueDiligence: "complete" | "in_progress" | "overdue" | "not_started";
  socReport: "vendor_report_on_file" | "requested" | "expired" | "not_provided" | "not_applicable";
  socReportDate?: number; socReportExpires?: number;
  securityAssessment: "current" | "due_soon" | "expired" | "not_started";
  securityAssessedAt?: number;
  contractRenewal: number; bcpStatus: "tested" | "documented" | "missing";
  owner: string; documents: VendorDoc[]; notes: string;
}
export interface VendorDoc { id: string; name: string; type: string; received?: number; expires?: number; status: "current" | "expiring" | "expired" | "missing" }

export interface ModelVersion {
  id: string; systemId: string; version: string; deployedAt: number; retiredAt?: number;
  validation: "validated" | "validation_pending" | "validation_expired" | "conditional";
  validatedAt?: number; validator?: string; changeSummary: string; outputSemantics: string;
}

export interface AISystem {
  id: string; name: string; vendorId: string; department: string; businessOwner: string; technicalOwner: string;
  purpose: string; approvedUses: string[]; prohibitedUses: string[]; modelType: string;
  implementedAt: number; risk: RiskTier; status: "approved" | "restricted" | "pending_review" | "draft" | "suspended" | "retired";
  oversight: string; dataAccess: string[]; retention: string; integration: "connected_simulated" | "import_only" | "not_connected";
  explainability: string; products?: Product[];
  history: { at: number; by: string; action: string; note: string }[];
}

export interface PolicyRules {
  maxDti?: number; minScore?: number; maxLtv?: number; maxLtvWithPmi?: number; maxAmount?: number;
  exceptionMaxDtiOverage?: number; exceptionApprover?: string; aaNoticeDays?: number;
  overrideSecondApprovalOver?: number; reviewRequiredWhen?: string; retentionMonths?: number;
  [k: string]: number | string | undefined;
}
export interface PolicyVersion {
  id: string; policyId: string; version: string; status: "effective" | "superseded" | "draft" | "pending_approval" | "rejected";
  effectiveFrom?: number; effectiveTo?: number; owner: string; approvalAuthority: string; approvedBy?: string; approvedAt?: number;
  changeSummary: string; rules: PolicyRules; docs: string[]; createdBy?: string; createdAt?: number; text: string;
}
export interface Policy { id: string; name: string; category: string; appliesTo?: Product[]; owner: string; approvalAuthority: string }

export interface MonitoringInfo { cohort: "Cohort A" | "Cohort B" | "Cohort C" | "Not provided"; ageBand: "Under 40" | "40–61" | "62+" | "Not provided"; sex: "Female" | "Male" | "Not provided" }

export interface PolicyCheck { rule: string; label: string; value: number | string; limit: number | string; pass: boolean }

export interface Override {
  id: string; loanId: string; at: number; by: string; byRole: RoleId; from: string; to: string;
  kind: "approve_to_decline" | "decline_to_approve" | "refer_to_approve" | "refer_to_decline" | "amount_change" | "rate_change" | "term_change" | "condition_change";
  justification: string; authority: string; withinAuthority: boolean; secondApprover?: string; evidence: string[];
  documentation: "sufficient" | "insufficient" | "missing"; source: Provenance;
}

export interface AANotice {
  id: string; loanId: string; issuedAt?: number; reasons: string[]; method: "mail" | "email" | "portal";
  delivered: boolean; deliveryEvidence?: string; template: string; source: Provenance;
}

export interface Loan {
  id: string; inst: string; product: Product; branch: string; channel: "branch" | "online" | "dealer" | "broker";
  borrowerRef: string; appAt: number; amount: number; termMonths: number; purpose: string;
  score: number; dti: number; ltv?: number; income: number; employmentYears: number; delinq24: number; utilization: number;
  thinFile: boolean; collateralValue?: number; residenceYears: number;
  mon: MonitoringInfo; // RESTRICTED: compliance monitoring only — never an input to decisions
  aiSystemId: string; modelVersionId: string; aiAt: number;
  aiRec: Outcome; aiReasonCodes: { code: string; text: string }[]; aiScore?: number; aiScoreDefined: boolean;
  policyVersionId: string; checks: PolicyCheck[]; policyPass: boolean; exceptionRequested: boolean;
  exception?: { approvedBy: string; at: number; note: string; rule: string };
  reviewRequired: boolean; queue?: string; reviewer?: string; reviewAt?: number; reviewStatus: "upheld" | "overridden" | "not_reviewed";
  overrideId?: string;
  final: FinalOutcome; finalAt: number; finalReasons: { code: string; text: string }[]; decidedBy: string;
  apr?: number; approvedAmount?: number; approvedTerm?: number; recApr?: number; pricingVersionId?: string;
  docAnalysis?: { systemId: string; versionId: string; at: number; extractedIncome: number; confidence: number; mismatchPct: number };
  noticeId?: string; processingHours: number; docsRequested: number;
  defaulted12m?: boolean; // simulated repayment outcome (approved loans aged >12 months)
  flags: string[]; demo?: string; scenario?: string;
  missing: string[]; // expected evidence intentionally absent (coverage gaps)
}

export type EventType =
  | "application_received" | "ai_model_execution" | "document_analysis" | "automated_recommendation"
  | "human_review" | "human_override" | "policy_evaluation" | "exception_approval" | "final_decision"
  | "adverse_action_notice" | "compliance_ai_interaction" | "model_update" | "vendor_approval" | "risk_alert"
  | "investigation_finding" | "corrective_action" | "record_correction" | "user_action" | "unauthorized_ai_alert";

export interface AIEvent {
  id: string; inst: string; seq: number; type: EventType; at: number; ingestedAt: number;
  loanId?: string; caseId?: string; department: string; branch?: string;
  actor: string; actorRole: string; provider?: string; systemId?: string; modelVersion?: string; purpose?: string;
  sourceSystem: string; sourceRecordId: string;
  inputRef?: string; outputRef?: string; prompt?: string | null; documents?: string[];
  recommendation?: string; reasonCodes?: string[]; confidence?: number | null; confidenceDefinition?: string;
  policyVersion?: string; humanStatus?: string; finalDecision?: string; riskFlags?: string[];
  evidence?: string[]; reviewStatus: "unreviewed" | "reviewed" | "flagged"; provenance: Provenance;
  hash: string; prevHash: string; related?: string[]; coverage: "captured" | "late" | "manually_attested";
  summary: string; simulated?: boolean; corrects?: string;
  /** Set by the server when it left something out for this role: the hash cannot be recomputed here, so its result is given. */
  withheld?: { ok: boolean };
  /** "database": a user action in lt.ledger_events (chain computed by Postgres). Absent: seeded demo history. */
  chain?: "database"; ledgerSeq?: number; /** Integrity result supplied by the server. */ ok?: boolean;
}

export type FindingClass =
  | "potential_disparity" | "statistical_anomaly" | "requires_investigation" | "insufficient_evidence"
  | "suspected_policy_inconsistency" | "substantiated" | "dismissed" | "remediation_required";

export interface Alert {
  id: string; inst: string; at: number; category: "fair_lending" | "override" | "adverse_action" | "model_risk" | "audit_coverage" | "vendor" | "unauthorized_ai" | "policy" | "privacy" | "integrity";
  severity: "low" | "medium" | "high" | "critical"; title: string; detail: string; classification: FindingClass;
  status: "open" | "under_review" | "escalated" | "closed"; loanIds: string[]; /** Applications exist but the role may not see them. */ loanIdsWithheld?: boolean; related?: { kind: string; id: string }[];
  route?: string; owner?: string; disposition?: string; simulated?: boolean;
}

export interface StageEntry { stage: number; at: number; by: string; note: string }
export interface Finding { id: string; at: number; by: string; classification: FindingClass; summary: string; evidence: string[] }
export interface CorrectiveAction { id: string; at: number; by: string; action: string; owner: string; due: number; status: "planned" | "in_progress" | "completed" | "verified" }

export interface Complaint {
  id: string; inst: string; loanId?: string; source: "CFPB" | "NCUA" | "State regulator" | "Internal member complaint" | "Internal audit" | "Attorney letter";
  type: string; allegation: string; receivedAt: number; investigator?: string; priority: "low" | "medium" | "high" | "urgent";
  dueAt: number; stage: number; status: "open" | "closed"; legalHold: boolean;
  stages: StageEntry[]; findings: Finding[]; actions: CorrectiveAction[]; notes: { at: number; by: string; text: string }[];
  outcome?: string; closedAt?: number; responseDraft?: { text: string; at: number; by: string; approvedBy?: string; approvedAt?: number };
  evidence: string[];
}

export interface Incident {
  id: string; inst: string; type: string; title: string; severity: "low" | "medium" | "high" | "critical";
  owner: string; discoveredAt: number; dueAt: number; status: "detected" | "investigating" | "remediating" | "verification" | "closed";
  related: { kind: string; id: string }[]; rootCause?: string; notes: { at: number; by: string; text: string }[];
  remediation: { at: number; by: string; action: string; status: "planned" | "done" }[];
  verification?: { at: number; by: string; result: string };
  history: { at: number; by: string; from: string; to: string; note: string }[]; fromAlert?: string;
}

export interface AAReview { loanId: string; at: number; by: string; result: "confirmed_mismatch" | "no_issue" | "needs_correction"; note: string; evidence: string[]; correctiveAction?: string }

export interface IntegrationSource {
  id: string; name: string; kind: string; status: "healthy" | "degraded" | "failing" | "not_connected"; mode: "simulated" | "import" | "planned";
  lastEventAt?: number; eventsToday: number; latencyP95s: number; errors24h: number; coverage: number; description: string;
}

export interface ImportBatch { id: string; at: number; by: string; format: "csv" | "json" | "api" | "simulator"; fileName: string; received: number; accepted: number; rejected: number; duplicates: number; errors: { row: number; field: string; message: string }[] }

export interface ActivityLog { id: string; at: number; user: string; role: RoleId; action: string; target: string; detail?: string }

export interface ExamPackage { id: string; name: string; createdAt: number; createdBy: string; items: { kind: string; id: string }[]; sharedWithExaminer: boolean; note: string }

export interface Thresholds {
  airReview: number; // group rate / reference rate below which review is prompted; a screening convention, not a legal test for lending
  ppReview: number; // absolute pp difference trigger
  minSample: number; // small-sample warning
  pValue: number;
  overrideRateMultiple: number; // reviewer override rate vs peer median
  psiAlert: number; approvalShiftPp: number; overrideRateAlert: number;
  aaNoticeDays: number;
}
