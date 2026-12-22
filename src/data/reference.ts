import type { AISystem, Branch, Employee, Institution, IntegrationSource, ModelVersion, Policy, PolicyVersion, Product, RoleId, Vendor } from "./types";

const D = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 16);

export const INSTITUTIONS: Institution[] = [
  { id: "crfcu", name: "Cascade Ridge Federal Credit Union", short: "Cascade Ridge FCU", type: "Federal credit union (synthetic)", charter: "Synthetic demo charter", regulator: "NCUA (illustrative)", size: "$2.4B assets (synthetic)" },
  { id: "hcb", name: "Harborline Community Bank", short: "Harborline CB", type: "Community bank (synthetic)", charter: "Synthetic demo charter", regulator: "FDIC / State (illustrative)", size: "$1.1B assets (synthetic)" },
];

export const PRODUCTS: { id: Product; label: string; dept: string }[] = [
  { id: "auto", label: "Auto loan", dept: "Consumer Lending" },
  { id: "personal", label: "Personal loan", dept: "Consumer Lending" },
  { id: "card", label: "Credit card", dept: "Card Services" },
  { id: "heloc", label: "HELOC", dept: "Mortgage Lending" },
  { id: "mortgage", label: "Residential mortgage", dept: "Mortgage Lending" },
];
export const productLabel = (p: string) => PRODUCTS.find((x) => x.id === p)?.label ?? p;
export const productDept = (p: string) => PRODUCTS.find((x) => x.id === p)?.dept ?? "Lending";

export const BRANCHES: Branch[] = [
  { id: "downtown", name: "Downtown", region: "Metro" },
  { id: "northgate", name: "Northgate", region: "North" },
  { id: "riverside", name: "Riverside", region: "East" },
  { id: "lakeview", name: "Lakeview", region: "West" },
  { id: "digital", name: "Digital Branch", region: "Online" },
];
export const branchName = (b?: string) => BRANCHES.find((x) => x.id === b)?.name ?? b ?? "—";

export const DEPARTMENTS = ["Consumer Lending", "Mortgage Lending", "Card Services", "Collections", "Compliance", "Member Services", "Fraud & Risk", "Information Technology"];

export const ROLES: { id: RoleId; label: string; blurb: string }[] = [
  { id: "compliance_officer", label: "Compliance officer", blurb: "Investigates disparities, complaints and notices; sees restricted monitoring data." },
  { id: "executive", label: "Executive", blurb: "Aggregate governance posture and board reporting; borrower-level detail masked." },
  { id: "risk_manager", label: "Risk manager", blurb: "Model risk, AI inventory approvals, incidents." },
  { id: "lending_manager", label: "Lending manager", blurb: "Approves exceptions and overrides within authority. No monitoring data." },
  { id: "underwriter", label: "Underwriter", blurb: "Records documented overrides; cannot alter AI records. No monitoring data." },
  { id: "internal_auditor", label: "Internal auditor", blurb: "Read-only access to historical records and integrity checks." },
  { id: "system_admin", label: "System administrator", blurb: "Integrations, imports, users and demo controls." },
  { id: "external_examiner", label: "External examiner", blurb: "Only evidence packages explicitly shared for examination." },
];
export const roleLabel = (r: string) => ROLES.find((x) => x.id === r)?.label ?? r;

type E = [string, string, RoleId, string, string, string, number];
const EMP: E[] = [
  ["EMP-101", "Maya Okafor", "underwriter", "Senior Underwriter", "downtown", "Consumer Lending", 50000],
  ["EMP-102", "Daniel Harlow", "underwriter", "Underwriter II", "northgate", "Consumer Lending", 35000],
  ["EMP-103", "Priya Raman", "underwriter", "Underwriter II", "riverside", "Consumer Lending", 35000],
  ["EMP-104", "Luis Montoya", "underwriter", "Underwriter I", "riverside", "Consumer Lending", 25000],
  ["EMP-105", "Hannah Weiss", "underwriter", "Senior Mortgage Underwriter", "lakeview", "Mortgage Lending", 650000],
  ["EMP-106", "Tomás Ibarra", "underwriter", "Underwriter II", "digital", "Consumer Lending", 35000],
  ["EMP-107", "Grace Lindqvist", "underwriter", "Underwriter II", "downtown", "Card Services", 25000],
  ["EMP-108", "Kevin Osei", "underwriter", "Underwriter I", "northgate", "Consumer Lending", 25000],
  ["EMP-109", "Aisha Rahman", "underwriter", "Underwriter II", "lakeview", "Consumer Lending", 35000],
  ["EMP-110", "Ben Castillo", "underwriter", "Mortgage Underwriter", "digital", "Mortgage Lending", 450000],
  ["EMP-201", "Rachel Moreno", "lending_manager", "Consumer Lending Manager", "downtown", "Consumer Lending", 150000],
  ["EMP-202", "Victor Chen", "lending_manager", "Mortgage Lending Manager", "lakeview", "Mortgage Lending", 1200000],
  ["EMP-203", "Sofia Delgado", "lending_manager", "Card Services Manager", "digital", "Card Services", 75000],
  ["EMP-204", "Marcus Bell", "lending_manager", "Branch Lending Manager", "northgate", "Consumer Lending", 100000],
  ["EMP-301", "Jordan Ellis", "compliance_officer", "Chief Compliance Officer", "downtown", "Compliance", 0],
  ["EMP-302", "Nadia Farouk", "compliance_officer", "Fair Lending Officer", "downtown", "Compliance", 0],
  ["EMP-303", "Owen Pryce", "compliance_officer", "Compliance Analyst", "downtown", "Compliance", 0],
  ["EMP-401", "Elena Vasquez", "risk_manager", "Chief Risk Officer", "downtown", "Fraud & Risk", 0],
  ["EMP-402", "Samir Patel", "risk_manager", "Model Risk Manager", "downtown", "Fraud & Risk", 0],
  ["EMP-501", "Claire Donovan", "internal_auditor", "Director of Internal Audit", "downtown", "Internal Audit", 0],
  ["EMP-502", "Felix Wong", "internal_auditor", "Internal Auditor", "downtown", "Internal Audit", 0],
  ["EMP-601", "Catherine Hale", "executive", "President & CEO", "downtown", "Executive", 0],
  ["EMP-602", "Robert Kim", "executive", "Chief Lending Officer", "downtown", "Executive", 0],
  ["EMP-701", "Ivan Petrov", "system_admin", "Director of IT", "downtown", "Information Technology", 0],
  ["EXT-801", "Dana Brooks", "external_examiner", "Examiner (synthetic agency)", "downtown", "External", 0],
];
export const EMPLOYEES: Employee[] = EMP.map(([id, name, role, title, branch, department, approvalLimit]) => ({ id, name, role, title, branch, department, approvalLimit, active: true }));
export const empById = (id?: string) => EMPLOYEES.find((e) => e.id === id);
export const empName = (id?: string) => (id ? empById(id)?.name ?? id : "—");
export const DEMO_USER_FOR_ROLE: Record<RoleId, string> = {
  compliance_officer: "EMP-302", executive: "EMP-601", risk_manager: "EMP-402", lending_manager: "EMP-201",
  underwriter: "EMP-101", internal_auditor: "EMP-501", system_admin: "EMP-701", external_examiner: "EXT-801",
};

export const VENDORS: Vendor[] = [
  { id: "VEN-01", name: "Meridian Credit Analytics", category: "Credit decisioning models", criticality: "critical", dueDiligence: "complete", socReport: "vendor_report_on_file", socReportDate: D(2026, 2, 14), socReportExpires: D(2027, 2, 14), securityAssessment: "current", securityAssessedAt: D(2026, 3, 2), contractRenewal: D(2027, 3, 31), bcpStatus: "tested", owner: "EMP-402", notes: "Provides UnderwriteIQ. Model documentation provided under NDA; feature-level explanations limited to top-4 reason codes per decision.", documents: [] },
  { id: "VEN-02", name: "Keystone Decision Systems", category: "Mortgage AUS connector", criticality: "high", dueDiligence: "complete", socReport: "vendor_report_on_file", socReportDate: D(2025, 11, 1), socReportExpires: D(2026, 11, 1), securityAssessment: "due_soon", securityAssessedAt: D(2025, 12, 10), contractRenewal: D(2027, 1, 15), bcpStatus: "documented", owner: "EMP-202", notes: "Vendor-provided SOC report expired Nov 1, 2026; bridge letter requested.", documents: [] },
  { id: "VEN-03", name: "Northwind DocAI", category: "Document analysis / income verification", criticality: "high", dueDiligence: "in_progress", socReport: "requested", securityAssessment: "due_soon", securityAssessedAt: D(2025, 12, 20), contractRenewal: D(2026, 12, 20), bcpStatus: "documented", owner: "EMP-201", notes: "Renewal in under 30 days; updated assessment outstanding.", documents: [] },
  { id: "VEN-04", name: "Sablewood Security Labs", category: "Fraud detection & DLP", criticality: "high", dueDiligence: "complete", socReport: "vendor_report_on_file", socReportDate: D(2026, 5, 30), socReportExpires: D(2027, 5, 30), securityAssessment: "current", securityAssessedAt: D(2026, 6, 15), contractRenewal: D(2027, 6, 30), bcpStatus: "tested", owner: "EMP-401", notes: "Supplies the simulated DLP feed used for unauthorized-AI alerts.", documents: [] },
  { id: "VEN-05", name: "Lumen Language Labs", category: "Large language model platform", criticality: "high", dueDiligence: "overdue", socReport: "expired", socReportDate: D(2025, 4, 1), socReportExpires: D(2026, 4, 1), securityAssessment: "expired", securityAssessedAt: D(2025, 5, 1), contractRenewal: D(2027, 2, 28), bcpStatus: "missing", owner: "EMP-701", notes: "Annual due diligence overdue; contingency plan not documented.", documents: [] },
  { id: "VEN-06", name: "Parcelview Valuation", category: "Automated valuation model", criticality: "moderate", dueDiligence: "complete", socReport: "vendor_report_on_file", socReportDate: D(2026, 1, 20), socReportExpires: D(2027, 1, 20), securityAssessment: "current", securityAssessedAt: D(2026, 2, 1), contractRenewal: D(2026, 12, 31), bcpStatus: "documented", owner: "EMP-202", notes: "", documents: [] },
  { id: "VEN-07", name: "Clearpath Identity", category: "Identity verification / KYC", criticality: "moderate", dueDiligence: "complete", socReport: "vendor_report_on_file", socReportDate: D(2026, 7, 1), socReportExpires: D(2027, 7, 1), securityAssessment: "current", securityAssessedAt: D(2026, 7, 10), contractRenewal: D(2027, 8, 1), bcpStatus: "tested", owner: "EMP-401", notes: "", documents: [] },
  { id: "VEN-08", name: "Tidewater Collections Tech", category: "Collections prioritization", criticality: "moderate", dueDiligence: "in_progress", socReport: "not_provided", securityAssessment: "not_started", contractRenewal: D(2027, 4, 1), bcpStatus: "missing", owner: "EMP-201", notes: "SOC report not provided; vendor states one is in progress (unverified).", documents: [] },
  { id: "VEN-09", name: "Brightline CX", category: "Member service assistant", criticality: "moderate", dueDiligence: "complete", socReport: "vendor_report_on_file", socReportDate: D(2026, 3, 1), socReportExpires: D(2027, 3, 1), securityAssessment: "current", securityAssessedAt: D(2026, 3, 15), contractRenewal: D(2027, 3, 1), bcpStatus: "documented", owner: "EMP-201", notes: "", documents: [] },
  { id: "VEN-10", name: "Internal Data Science (in-house)", category: "Internally developed models", criticality: "high", dueDiligence: "complete", socReport: "not_applicable", securityAssessment: "current", securityAssessedAt: D(2026, 1, 5), contractRenewal: D(2099, 1, 1), bcpStatus: "documented", owner: "EMP-402", notes: "In-house models follow model risk policy rather than third-party due diligence.", documents: [] },
];
for (const v of VENDORS) {
  const now = D(2026, 12, 1);
  const st = (exp?: number) => (!exp ? "missing" : exp < now ? "expired" : exp - now < 60 * 86400000 ? "expiring" : "current") as "missing" | "expired" | "expiring" | "current";
  v.documents = [
    { id: v.id + "-D1", name: v.socReport === "not_applicable" ? "Internal control attestation" : "Independent controls report (vendor-provided)", type: "Assurance", received: v.socReportDate, expires: v.socReportExpires, status: v.socReport === "not_applicable" ? "current" : st(v.socReportExpires) },
    { id: v.id + "-D2", name: "Information security questionnaire", type: "Security", received: v.securityAssessedAt, expires: v.securityAssessedAt ? v.securityAssessedAt + 365 * 86400000 : undefined, status: st(v.securityAssessedAt ? v.securityAssessedAt + 365 * 86400000 : undefined) },
    { id: v.id + "-D3", name: "Business continuity / contingency plan", type: "Resilience", received: v.bcpStatus === "missing" ? undefined : D(2026, 1, 10), expires: v.bcpStatus === "missing" ? undefined : D(2027, 1, 10), status: v.bcpStatus === "missing" ? "missing" : "current" },
    { id: v.id + "-D4", name: "Master services agreement", type: "Contract", received: D(2024, 3, 1), expires: v.contractRenewal, status: st(v.contractRenewal) },
  ];
}
export const vendorName = (id?: string) => VENDORS.find((v) => v.id === id)?.name ?? "—";

const H = (at: number, by: string, action: string, note: string) => ({ at, by, action, note });
export const AI_SYSTEMS: AISystem[] = [
  { id: "AIS-001", name: "UnderwriteIQ Consumer Credit", vendorId: "VEN-01", department: "Consumer Lending", businessOwner: "EMP-201", technicalOwner: "EMP-402", purpose: "Recommend approve/decline/refer for auto, personal and card applications", approvedUses: ["Credit recommendation for auto, personal and card applications", "Reason-code generation for underwriter review"], prohibitedUses: ["Final decision without human review when policy requires it", "Use of monitoring (protected) data", "Pricing"], modelType: "Gradient-boosted ensemble (vendor-hosted)", implementedAt: D(2024, 6, 1), risk: "high", status: "approved", oversight: "Human review required for all declines/refers; overrides require documented justification", dataAccess: ["Credit bureau attributes", "Application data", "Verified income"], retention: "Inputs/outputs retained 25 months minimum; extended under legal hold", integration: "connected_simulated", explainability: "Top-4 vendor reason codes per decision; vendor risk score 0–1000 (higher = lower risk), defined in model documentation", products: ["auto", "personal", "card"], history: [H(D(2024, 5, 20), "EMP-401", "Approved", "Initial approval after validation"), H(D(2025, 8, 12), "EMP-402", "Version approved", "v2.4 approved"), H(D(2026, 3, 28), "EMP-402", "Conditional approval", "v2.5 approved conditionally pending fairness re-test")] },
  { id: "AIS-002", name: "MortgageAssist AUS Connector", vendorId: "VEN-02", department: "Mortgage Lending", businessOwner: "EMP-202", technicalOwner: "EMP-701", purpose: "Automated underwriting findings for mortgage and HELOC", approvedUses: ["AUS findings for mortgage & HELOC", "Condition lists"], prohibitedUses: ["Pricing", "Use of monitoring (protected) data"], modelType: "Rules + statistical scorecard (vendor)", implementedAt: D(2023, 9, 1), risk: "high", status: "approved", oversight: "Underwriter review required on every file", dataAccess: ["Application", "Credit", "Collateral/AVM"], retention: "Per record retention policy", integration: "connected_simulated", explainability: "Findings messages and condition codes; no numeric score provided", products: ["mortgage", "heloc"], history: [H(D(2023, 8, 20), "EMP-401", "Approved", "")] },
  { id: "AIS-003", name: "DocuLens Income Verification", vendorId: "VEN-03", department: "Consumer Lending", businessOwner: "EMP-201", technicalOwner: "EMP-701", purpose: "Extract and verify income from pay stubs and statements", approvedUses: ["Document field extraction", "Income calculation support"], prohibitedUses: ["Credit decisions", "Identity decisions"], modelType: "Document AI (OCR + extraction)", implementedAt: D(2024, 2, 1), risk: "moderate", status: "approved", oversight: "Underwriter confirms extracted income", dataAccess: ["Uploaded income documents"], retention: "Images retained per policy", integration: "connected_simulated", explainability: "Field-level extraction confidence (vendor-defined)", history: [H(D(2024, 1, 15), "EMP-402", "Approved", "")] },
  { id: "AIS-004", name: "PriceOptima Loan Pricing", vendorId: "VEN-10", department: "Consumer Lending", businessOwner: "EMP-602", technicalOwner: "EMP-402", purpose: "Risk-based APR recommendation within rate sheet bounds", approvedUses: ["APR recommendation within approved rate sheet"], prohibitedUses: ["Pricing outside rate sheet", "Use of monitoring (protected) data"], modelType: "GLM (in-house)", implementedAt: D(2024, 1, 10), risk: "high", status: "approved", oversight: "Rate exceptions require manager approval", dataAccess: ["Score", "Term", "LTV"], retention: "Per policy", integration: "connected_simulated", explainability: "Coefficient-level contributions", history: [H(D(2024, 1, 2), "EMP-401", "Approved", "")] },
  { id: "AIS-005", name: "FraudSentinel", vendorId: "VEN-04", department: "Fraud & Risk", businessOwner: "EMP-401", technicalOwner: "EMP-701", purpose: "Application fraud scoring", approvedUses: ["Fraud hold recommendations"], prohibitedUses: ["Credit decisions"], modelType: "Anomaly detection (vendor)", implementedAt: D(2023, 5, 1), risk: "high", status: "approved", oversight: "Fraud analyst reviews holds", dataAccess: ["Device", "Application"], retention: "Per policy", integration: "connected_simulated", explainability: "Rule hits + score", history: [H(D(2023, 4, 10), "EMP-401", "Approved", "")] },
  { id: "AIS-006", name: "CollectAI Prioritizer", vendorId: "VEN-08", department: "Collections", businessOwner: "EMP-201", technicalOwner: "EMP-701", purpose: "Prioritize collections outreach", approvedUses: ["Queue prioritization"], prohibitedUses: ["Determining hardship eligibility"], modelType: "Propensity model (vendor)", implementedAt: D(2025, 2, 1), risk: "moderate", status: "restricted", oversight: "Collectors may reorder queue", dataAccess: ["Payment history"], retention: "Per policy", integration: "import_only", explainability: "Priority tier only", history: [H(D(2025, 1, 20), "EMP-401", "Approved", ""), H(D(2026, 9, 3), "EMP-401", "Restricted", "Restricted pending vendor SOC documentation")] },
  { id: "AIS-007", name: "RegScout Compliance Research Assistant", vendorId: "VEN-05", department: "Compliance", businessOwner: "EMP-301", technicalOwner: "EMP-701", purpose: "Regulatory research summaries for staff", approvedUses: ["Research summaries with citations", "Drafting internal memos for review"], prohibitedUses: ["Entering member PII", "Final legal conclusions"], modelType: "Large language model (hosted)", implementedAt: D(2025, 5, 1), risk: "moderate", status: "approved", oversight: "Outputs reviewed by compliance staff", dataAccess: ["Public regulations", "Internal policies"], retention: "Prompts/outputs retained 12 months", integration: "connected_simulated", explainability: "Citations to sources; no score", history: [H(D(2025, 4, 20), "EMP-301", "Approved", "")] },
  { id: "AIS-008", name: "MemberChat Service Assistant", vendorId: "VEN-09", department: "Member Services", businessOwner: "EMP-201", technicalOwner: "EMP-701", purpose: "Answer member FAQs and route requests", approvedUses: ["FAQ answers", "Routing"], prohibitedUses: ["Credit decisions", "Account changes"], modelType: "Large language model with retrieval", implementedAt: D(2025, 9, 1), risk: "moderate", status: "approved", oversight: "Escalation to staff", dataAccess: ["Knowledge base"], retention: "Transcripts 24 months", integration: "connected_simulated", explainability: "Retrieved source articles", history: [H(D(2025, 8, 20), "EMP-401", "Approved", "")] },
  { id: "AIS-009", name: "WorkMate Enterprise Assistant", vendorId: "VEN-05", department: "Information Technology", businessOwner: "EMP-701", technicalOwner: "EMP-701", purpose: "General productivity assistant for staff", approvedUses: ["Drafting non-member communications", "Summarizing internal documents"], prohibitedUses: ["Member PII", "Credit decisions", "Underwriting notes"], modelType: "Large language model (hosted)", implementedAt: D(2026, 1, 15), risk: "moderate", status: "approved", oversight: "DLP monitoring (simulated feed)", dataAccess: ["Internal documents"], retention: "Prompts retained 90 days", integration: "connected_simulated", explainability: "N/A", history: [H(D(2026, 1, 10), "EMP-401", "Approved", "")] },
  { id: "AIS-010", name: "ReasonCode Mapper", vendorId: "VEN-10", department: "Compliance", businessOwner: "EMP-301", technicalOwner: "EMP-402", purpose: "Map model reason codes to adverse action notice reasons", approvedUses: ["Suggest principal reasons for notices"], prohibitedUses: ["Issuing notices without review"], modelType: "Rules + lookup (in-house)", implementedAt: D(2024, 6, 1), risk: "high", status: "approved", oversight: "Compliance reviews mapping table quarterly", dataAccess: ["Reason codes"], retention: "Per policy", integration: "connected_simulated", explainability: "Deterministic mapping table", history: [H(D(2024, 5, 25), "EMP-301", "Approved", "")] },
  { id: "AIS-011", name: "Parcelview AVM", vendorId: "VEN-06", department: "Mortgage Lending", businessOwner: "EMP-202", technicalOwner: "EMP-402", purpose: "Automated collateral valuation for HELOC", approvedUses: ["HELOC valuations under $250k line"], prohibitedUses: ["First-lien purchase mortgages"], modelType: "AVM (vendor)", implementedAt: D(2024, 4, 1), risk: "high", status: "approved", oversight: "Valuation review on low-confidence values", dataAccess: ["Property data"], retention: "Per policy", integration: "connected_simulated", explainability: "Comparable sales + confidence band (vendor-defined)", history: [H(D(2024, 3, 20), "EMP-401", "Approved", "")] },
  { id: "AIS-012", name: "Clearpath ID Verify", vendorId: "VEN-07", department: "Fraud & Risk", businessOwner: "EMP-401", technicalOwner: "EMP-701", purpose: "Identity verification", approvedUses: ["Identity verification at onboarding"], prohibitedUses: ["Credit decisions"], modelType: "Document + biometric verification (vendor)", implementedAt: D(2024, 8, 1), risk: "moderate", status: "approved", oversight: "Manual review of failed checks", dataAccess: ["ID documents"], retention: "Per policy", integration: "connected_simulated", explainability: "Check results", history: [H(D(2024, 7, 20), "EMP-401", "Approved", "")] },
  { id: "AIS-013", name: "Marketing Propensity Model", vendorId: "VEN-10", department: "Member Services", businessOwner: "EMP-602", technicalOwner: "EMP-402", purpose: "Prioritize marketing offers", approvedUses: ["Marketing prioritization"], prohibitedUses: ["Credit eligibility, pricing or terms", "Prescreen without FCRA review"], modelType: "Logistic regression (in-house)", implementedAt: D(2025, 3, 1), risk: "low", status: "approved", oversight: "Marketing compliance review", dataAccess: ["Product holdings"], retention: "Per policy", integration: "import_only", explainability: "Coefficients", history: [H(D(2025, 2, 20), "EMP-301", "Approved", "")] },
  { id: "AIS-014", name: "CallNotes Summarizer", vendorId: "VEN-09", department: "Member Services", businessOwner: "EMP-201", technicalOwner: "EMP-701", purpose: "Summarize service calls", approvedUses: ["Call summaries for staff"], prohibitedUses: ["Credit decisions"], modelType: "Large language model", implementedAt: D(2026, 4, 1), risk: "low", status: "approved", oversight: "Agent confirms summary", dataAccess: ["Call transcripts"], retention: "Per policy", integration: "not_connected", explainability: "N/A", history: [H(D(2026, 3, 25), "EMP-401", "Approved", "")] },
  { id: "AIS-015", name: "Browser AI writing extension (unregistered)", vendorId: "VEN-05", department: "Consumer Lending", businessOwner: "—", technicalOwner: "EMP-701", purpose: "Detected via simulated DLP feed: staff using a consumer AI extension", approvedUses: [], prohibitedUses: ["All use pending review"], modelType: "Unknown", implementedAt: D(2026, 10, 2), risk: "critical", status: "pending_review", oversight: "Not approved", dataAccess: ["Unknown"], retention: "Unknown", integration: "not_connected", explainability: "Unknown", history: [H(D(2026, 10, 2), "EMP-701", "Registered from alert", "Created from unauthorized AI usage alert")] },
];
export const systemName = (id?: string) => AI_SYSTEMS.find((s) => s.id === id)?.name ?? id ?? "—";

export const MODEL_VERSIONS: ModelVersion[] = [
  { id: "MV-001-23", systemId: "AIS-001", version: "2.3", deployedAt: D(2024, 6, 1), retiredAt: D(2025, 8, 15), validation: "validated", validatedAt: D(2024, 5, 10), validator: "Independent validator (synthetic)", changeSummary: "Baseline production model", outputSemantics: "Vendor risk score 0–1000; recommendation thresholds 640 approve / 560 decline" },
  { id: "MV-001-24", systemId: "AIS-001", version: "2.4", deployedAt: D(2025, 8, 15), retiredAt: D(2026, 4, 1), validation: "validated", validatedAt: D(2025, 7, 30), validator: "Independent validator (synthetic)", changeSummary: "Refit on 2024 data; minor feature updates", outputSemantics: "Vendor risk score 0–1000; thresholds 640 / 560" },
  { id: "MV-001-25", systemId: "AIS-001", version: "2.5", deployedAt: D(2026, 4, 1), validation: "conditional", validatedAt: D(2026, 3, 25), validator: "Independent validator (synthetic)", changeSummary: "Added 'residence stability index' feature; increased weight on thin-file indicators", outputSemantics: "Vendor risk score 0–1000; thresholds 650 / 575" },
  { id: "MV-002-51", systemId: "AIS-002", version: "5.1", deployedAt: D(2024, 1, 1), retiredAt: D(2025, 11, 1), validation: "validated", validatedAt: D(2023, 12, 1), validator: "Vendor + internal review", changeSummary: "Baseline", outputSemantics: "Findings: Approve/Eligible, Refer, Refer with caution; no numeric score" },
  { id: "MV-002-52", systemId: "AIS-002", version: "5.2", deployedAt: D(2025, 11, 1), validation: "validated", validatedAt: D(2025, 10, 15), validator: "Vendor + internal review", changeSummary: "Updated DTI and reserves logic", outputSemantics: "Findings: Approve/Eligible, Refer; no numeric score" },
  { id: "MV-004-18", systemId: "AIS-004", version: "1.8", deployedAt: D(2024, 1, 10), retiredAt: D(2026, 2, 1), validation: "validated", validatedAt: D(2024, 1, 2), validator: "Internal validation", changeSummary: "Baseline", outputSemantics: "APR within rate sheet" },
  { id: "MV-004-19", systemId: "AIS-004", version: "1.9", deployedAt: D(2026, 2, 1), validation: "validation_expired", validatedAt: D(2025, 1, 20), validator: "Internal validation", changeSummary: "Rate sheet refresh; annual validation not yet renewed", outputSemantics: "APR within rate sheet" },
  { id: "MV-003-30", systemId: "AIS-003", version: "3.0", deployedAt: D(2024, 2, 1), retiredAt: D(2025, 9, 1), validation: "validated", validatedAt: D(2024, 1, 20), validator: "Internal QA", changeSummary: "Baseline", outputSemantics: "Extracted fields + vendor confidence 0–1" },
  { id: "MV-003-31", systemId: "AIS-003", version: "3.1", deployedAt: D(2025, 9, 1), validation: "validated", validatedAt: D(2025, 8, 20), validator: "Internal QA", changeSummary: "Improved gig-income statements", outputSemantics: "Extracted fields + vendor confidence 0–1" },
  { id: "MV-007-10", systemId: "AIS-007", version: "2025.05", deployedAt: D(2025, 5, 1), validation: "validated", validatedAt: D(2025, 4, 20), validator: "Compliance QA", changeSummary: "Initial", outputSemantics: "Text with citations" },
  { id: "MV-011-40", systemId: "AIS-011", version: "4.0", deployedAt: D(2024, 4, 1), validation: "validated", validatedAt: D(2024, 3, 15), validator: "Independent validator (synthetic)", changeSummary: "Baseline", outputSemantics: "Value + confidence band" },
];
// The version the simulator reports without registration; kept out of MODEL_VERSIONS (the registry).
const UNREGISTERED: ModelVersion = { id: "MV-001-26", systemId: "AIS-001", version: "2.6", deployedAt: D(2026, 12, 1), validation: "validation_pending", changeSummary: "Reported by a simulated vendor webhook; not registered", outputSemantics: "Vendor risk score 0–1000 (not registered)" };
export const mvById = (id?: string) => MODEL_VERSIONS.find((m) => m.id === id) ?? (id === UNREGISTERED.id ? UNREGISTERED : undefined);

export const POLICIES: Policy[] = [
  { id: "POL-CL", name: "Consumer Lending Policy", category: "Consumer lending", appliesTo: ["auto", "personal", "card"], owner: "EMP-201", approvalAuthority: "Board Credit Committee" },
  { id: "POL-ML", name: "Mortgage & Home Equity Lending Policy", category: "Mortgage lending", appliesTo: ["mortgage", "heloc"], owner: "EMP-202", approvalAuthority: "Board Credit Committee" },
  { id: "POL-AI", name: "Artificial Intelligence Use Policy", category: "AI usage", owner: "EMP-401", approvalAuthority: "Board Risk Committee" },
  { id: "POL-FL", name: "Fair Lending Policy", category: "Fair lending", owner: "EMP-302", approvalAuthority: "Board" },
  { id: "POL-HO", name: "Human Oversight of Automated Decisions Standard", category: "Human oversight", owner: "EMP-301", approvalAuthority: "Chief Risk Officer" },
  { id: "POL-EX", name: "Lending Exceptions Standard", category: "Lending exceptions", owner: "EMP-602", approvalAuthority: "Chief Lending Officer" },
  { id: "POL-AA", name: "Adverse Action Notice Procedure", category: "Adverse action notices", owner: "EMP-301", approvalAuthority: "Chief Compliance Officer" },
  { id: "POL-DP", name: "Member Data Privacy Policy", category: "Data privacy", owner: "EMP-301", approvalAuthority: "Board" },
  { id: "POL-VM", name: "Third-Party & Vendor Management Policy", category: "Vendor management", owner: "EMP-401", approvalAuthority: "Board Risk Committee" },
  { id: "POL-RR", name: "Record Retention Schedule", category: "Record retention", owner: "EMP-301", approvalAuthority: "Chief Compliance Officer" },
];

const PV = (p: Partial<PolicyVersion> & Pick<PolicyVersion, "id" | "policyId" | "version" | "status" | "changeSummary" | "rules">): PolicyVersion => {
  const pol = POLICIES.find((x) => x.id === p.policyId)!;
  return { owner: pol.owner, approvalAuthority: pol.approvalAuthority, docs: [], text: "", ...p };
};
export const POLICY_VERSIONS_SEED: PolicyVersion[] = [
  PV({ id: "POL-CL-3.1", policyId: "POL-CL", version: "3.1", status: "superseded", effectiveFrom: D(2024, 7, 1), effectiveTo: D(2025, 7, 1), approvedBy: "Board Credit Committee", approvedAt: D(2024, 6, 18), changeSummary: "Annual review; unchanged credit thresholds.", rules: { maxDti: 43, minScore: 620, maxAmount: 75000, exceptionMaxDtiOverage: 3, overrideSecondApprovalOver: 25000 }, docs: ["CL-3.1.pdf (synthetic)"], text: "Standard maximum DTI 43%. Minimum score 620. Exceptions up to 3 pp DTI with lending manager approval." }),
  PV({ id: "POL-CL-3.2", policyId: "POL-CL", version: "3.2", status: "superseded", effectiveFrom: D(2025, 7, 1), effectiveTo: D(2026, 6, 1), approvedBy: "Board Credit Committee", approvedAt: D(2025, 6, 17), changeSummary: "Raised standard maximum DTI from 43% to 45%.", rules: { maxDti: 45, minScore: 620, maxAmount: 75000, exceptionMaxDtiOverage: 3, overrideSecondApprovalOver: 25000 }, docs: ["CL-3.2.pdf (synthetic)", "Credit committee minutes 2025-06 (synthetic)"], text: "Standard maximum DTI 45%. Minimum score 620. Exceptions up to 3 pp DTI with lending manager approval." }),
  PV({ id: "POL-CL-4.0", policyId: "POL-CL", version: "4.0", status: "effective", effectiveFrom: D(2026, 6, 1), approvedBy: "Board Credit Committee", approvedAt: D(2026, 5, 19), changeSummary: "Raised standard maximum DTI to 50%; minimum score 600 with verified income.", rules: { maxDti: 50, minScore: 600, maxAmount: 85000, exceptionMaxDtiOverage: 3, overrideSecondApprovalOver: 25000 }, docs: ["CL-4.0.pdf (synthetic)", "Fair lending impact memo (synthetic)"], text: "Standard maximum DTI 50%. Minimum score 600 with verified income. Exceptions up to 3 pp DTI with lending manager approval." }),
  PV({ id: "POL-ML-6.0", policyId: "POL-ML", version: "6.0", status: "superseded", effectiveFrom: D(2024, 1, 1), effectiveTo: D(2026, 1, 1), approvedBy: "Board Credit Committee", approvedAt: D(2023, 12, 12), changeSummary: "Baseline.", rules: { maxDti: 43, minScore: 640, maxLtv: 80, maxLtvWithPmi: 95, maxCltvHeloc: 85, exceptionMaxDtiOverage: 2, overrideSecondApprovalOver: 100000 }, docs: ["ML-6.0.pdf (synthetic)"], text: "Mortgage max DTI 43%; LTV 80% (95% with PMI); HELOC CLTV 85%." }),
  PV({ id: "POL-ML-6.1", policyId: "POL-ML", version: "6.1", status: "effective", effectiveFrom: D(2026, 1, 1), approvedBy: "Board Credit Committee", approvedAt: D(2025, 12, 9), changeSummary: "Mortgage DTI to 45% with reserves.", rules: { maxDti: 45, minScore: 640, maxLtv: 80, maxLtvWithPmi: 95, maxCltvHeloc: 85, exceptionMaxDtiOverage: 2, overrideSecondApprovalOver: 100000 }, docs: ["ML-6.1.pdf (synthetic)"], text: "Mortgage max DTI 45% with 2 months reserves; LTV 80% (95% with PMI); HELOC CLTV 85%." }),
  PV({ id: "POL-AI-1.0", policyId: "POL-AI", version: "1.0", status: "superseded", effectiveFrom: D(2024, 3, 1), effectiveTo: D(2025, 9, 1), approvedBy: "Board Risk Committee", approvedAt: D(2024, 2, 20), changeSummary: "Initial AI use policy.", rules: { inventoryRequired: "yes", riskTierReview: "annual" }, text: "All AI systems must be inventoried, risk-tiered and approved before use." }),
  PV({ id: "POL-AI-1.1", policyId: "POL-AI", version: "1.1", status: "effective", effectiveFrom: D(2025, 9, 1), approvedBy: "Board Risk Committee", approvedAt: D(2025, 8, 19), changeSummary: "Added generative AI rules: no member PII in unapproved tools; prompt retention.", rules: { inventoryRequired: "yes", riskTierReview: "annual", piiInGenAi: "prohibited_unless_approved" }, text: "Generative AI tools may not receive member PII unless approved for that use." }),
  PV({ id: "POL-AI-2.0", policyId: "POL-AI", version: "2.0", status: "pending_approval", owner: "EMP-401", createdBy: "EMP-402", createdAt: D(2026, 11, 10), changeSummary: "Draft: require pre-deployment fairness testing for all credit model version changes.", rules: { inventoryRequired: "yes", riskTierReview: "semiannual for high/critical", piiInGenAi: "prohibited_unless_approved", preDeploymentFairnessTest: "required" }, text: "Draft. Adds mandatory pre-deployment fairness testing for credit model updates." }),
  PV({ id: "POL-FL-2.1", policyId: "POL-FL", version: "2.1", status: "effective", effectiveFrom: D(2025, 1, 1), approvedBy: "Board", approvedAt: D(2024, 12, 10), changeSummary: "Added quarterly AI-assisted decision monitoring.", rules: { monitoringFrequency: "quarterly", airReview: 0.8 }, text: "Monitoring data is restricted to compliance. Disparities are review signals for qualified personnel." }),
  PV({ id: "POL-HO-1.1", policyId: "POL-HO", version: "1.1", status: "effective", effectiveFrom: D(2025, 3, 1), approvedBy: "Chief Risk Officer", approvedAt: D(2025, 2, 20), changeSummary: "Human review required for all AI decline/refer; overrides need documented rationale.", rules: { reviewRequiredWhen: "AI decline or refer; all mortgage/HELOC", overrideSecondApprovalOver: 25000 }, text: "Every AI decline or refer and every mortgage/HELOC file requires documented human review." }),
  PV({ id: "POL-EX-1.2", policyId: "POL-EX", version: "1.2", status: "effective", effectiveFrom: D(2024, 10, 1), approvedBy: "Chief Lending Officer", approvedAt: D(2024, 9, 20), changeSummary: "Exception approval authority clarified.", rules: { exceptionApprover: "Lending manager", exceptionMaxDtiOverage: 3 }, text: "Policy exceptions require lending manager approval and documented compensating factors." }),
  PV({ id: "POL-AA-2.0", policyId: "POL-AA", version: "2.0", status: "effective", effectiveFrom: D(2024, 7, 1), approvedBy: "Chief Compliance Officer", approvedAt: D(2024, 6, 25), changeSummary: "Notice timing rule configured at 30 days (institution-validated, illustrative).", rules: { aaNoticeDays: 30 }, text: "Configurable rule referencing Regulation B §1002.9 notification timing; institution must validate before relying on it." }),
  PV({ id: "POL-DP-3.0", policyId: "POL-DP", version: "3.0", status: "effective", effectiveFrom: D(2025, 1, 1), approvedBy: "Board", approvedAt: D(2024, 12, 10), changeSummary: "GLBA safeguards refresh.", rules: { minimization: "required" }, text: "Member data minimization and access controls." }),
  PV({ id: "POL-VM-2.2", policyId: "POL-VM", version: "2.2", status: "effective", effectiveFrom: D(2025, 4, 1), approvedBy: "Board Risk Committee", approvedAt: D(2025, 3, 18), changeSummary: "AI vendor due diligence addendum.", rules: { criticalReview: "annual" }, text: "Critical/high vendors reviewed annually including AI model documentation." }),
  PV({ id: "POL-RR-1.4", policyId: "POL-RR", version: "1.4", status: "effective", effectiveFrom: D(2024, 1, 1), approvedBy: "Chief Compliance Officer", approvedAt: D(2023, 12, 15), changeSummary: "Consumer credit records retained at least 25 months (illustrative reference to Reg B §1002.12); legal holds suspend deletion.", rules: { retentionMonths: 25 }, text: "Retention schedules configurable by record type; legal holds override deletion." }),
];

export const INTEGRATIONS_SEED: IntegrationSource[] = [
  { id: "INT-LOS", name: "Loan origination system (simulated)", kind: "Loan origination system", status: "healthy", mode: "simulated", eventsToday: 0, latencyP95s: 42, errors24h: 0, coverage: 0, description: "Application, decision and notice events via webhook (simulated)." },
  { id: "INT-AUS", name: "UnderwriteIQ decision API (simulated)", kind: "AI model provider", status: "healthy", mode: "simulated", eventsToday: 0, latencyP95s: 3, errors24h: 2, coverage: 0, description: "Model execution, version and reason codes." },
  { id: "INT-MTG", name: "MortgageAssist AUS (simulated)", kind: "Automated underwriting system", status: "degraded", mode: "simulated", eventsToday: 0, latencyP95s: 610, errors24h: 14, coverage: 0, description: "Findings and conditions; elevated latency." },
  { id: "INT-DOC", name: "DocuLens (simulated)", kind: "Document processing", status: "healthy", mode: "simulated", eventsToday: 0, latencyP95s: 11, errors24h: 0, coverage: 0, description: "Extraction results." },
  { id: "INT-CORE", name: "Core banking (planned)", kind: "Core banking system", status: "not_connected", mode: "planned", eventsToday: 0, latencyP95s: 0, errors24h: 0, coverage: 0, description: "Planned: account and repayment outcomes." },
  { id: "INT-IDP", name: "Employee identity provider (simulated)", kind: "Employee identity system", status: "healthy", mode: "simulated", eventsToday: 0, latencyP95s: 1, errors24h: 0, coverage: 0, description: "Actor identity and roles." },
  { id: "INT-DLP", name: "Sablewood DLP feed (simulated)", kind: "Data loss prevention", status: "healthy", mode: "simulated", eventsToday: 0, latencyP95s: 5, errors24h: 0, coverage: 0, description: "Unauthorized AI usage alerts." },
  { id: "INT-LLM", name: "Enterprise AI assistant logs (simulated)", kind: "Enterprise AI assistant", status: "healthy", mode: "simulated", eventsToday: 0, latencyP95s: 8, errors24h: 0, coverage: 0, description: "RegScout / WorkMate interaction metadata." },
  { id: "INT-CSV", name: "Batch file import", kind: "CSV / JSON import", status: "healthy", mode: "import", eventsToday: 0, latencyP95s: 0, errors24h: 0, coverage: 0, description: "Manual and scheduled file loads with schema validation." },
  { id: "INT-COMP", name: "Compliance case system (planned)", kind: "Compliance software", status: "not_connected", mode: "planned", eventsToday: 0, latencyP95s: 0, errors24h: 0, coverage: 0, description: "Planned: complaint intake sync." },
];

export const REASON_CODES: Record<string, string> = {
  R01: "Debt-to-income ratio too high",
  R02: "Insufficient credit history",
  R03: "Delinquent past or present credit obligations",
  R04: "Credit score below threshold",
  R05: "High revolving utilization",
  R06: "Insufficient income for amount requested",
  R07: "Length of employment",
  R08: "Collateral value insufficient / LTV too high",
  R09: "Unable to verify income",
  R10: "Limited time at current residence",
  P01: "Score above approval threshold",
  P02: "DTI within guideline",
  P03: "Verified stable income",
};
