// Report catalogue (shared by the UI, the server and the action schema).
export const REPORTS = [
  { id: "executive", title: "Executive AI Governance Report", desc: "KPIs, AI exposure, oversight and open risks for management." },
  { id: "board", title: "Board of Directors AI Risk Report", desc: "Aggregate posture, top risks and remediation status (no borrower-level detail)." },
  { id: "fair_lending", title: "Fair Lending Monitoring Report", desc: "Cohort comparisons at AI and final stages with controls and sample-size warnings." },
  { id: "overrides", title: "Human Override Report", desc: "Override volumes, directions, documentation and reviewer outliers." },
  { id: "inventory", title: "AI Inventory Report", desc: "Registered AI systems, risk tiers, approval status and validation." },
  { id: "model", title: "Model Performance Report", desc: "Version comparison, stability indicators and simulated outcome metrics." },
  { id: "exceptions", title: "Policy Exception Report", desc: "Approved exceptions by policy version, approver and product." },
  { id: "complaints", title: "Complaint Investigation Report", desc: "Complaint pipeline, aging, findings and corrective actions." },
  { id: "incidents", title: "Incident & Remediation Report", desc: "Incidents by severity, status and remediation history." },
  { id: "vendors", title: "Vendor Due Diligence Report", desc: "Vendor documentation status, expirations and renewals." },
  { id: "integrity", title: "Audit Coverage & Integrity Report", desc: "Coverage of expected events and hash-chain verification results." },
  { id: "exam", title: "Examination Evidence Package", desc: "Readiness criteria, evidence inventory and open items for examiners." },
] as const;
export type ReportId = (typeof REPORTS)[number]["id"];
