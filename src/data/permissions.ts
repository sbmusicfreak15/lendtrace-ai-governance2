import type { RoleId } from "./types";

export type Perm =
  | "view_app" | "view_protected" | "view_fairness_aggregate" | "view_borrower_detail"
  | "create_override" | "review_decision" | "approve_exception" | "record_correction"
  | "view_complaints" | "manage_complaints" | "manage_fairness" | "aa_review"
  | "manage_incidents" | "register_ai_system" | "approve_ai_system"
  | "draft_policy" | "approve_policy" | "manage_vendors"
  | "import_data" | "run_simulator" | "manage_settings" | "reset_demo" | "tamper_demo"
  | "export_reports" | "verify_integrity" | "share_exam" | "view_exam_room" | "view_ledger" | "view_admin"
  | "manage_sessions" | "manage_connector" | "manage_api_keys" | "review_access" | "manage_passkeys";

/** Administrative permissions: holding one is not enough, the session also needs active elevation (see server/session.js). */
export const ELEVATED_PERMS: Perm[] = ["manage_sessions", "manage_connector", "manage_api_keys", "manage_settings", "review_access", "manage_passkeys"];

/**
 * Roles that must sign in with phishing-resistant MFA, and why. This is the one list: the SSO check, the session check
 * and the pages use it, and lt.strong_mfa_roles() in 009_mfa.sql repeats it for the database (a test compares them).
 * Demo personas are exempt: they are synthetic and can only reach the two synthetic institutions.
 */
export const STRONG_MFA_ROLES: Partial<Record<RoleId, string>> = {
  system_admin: "Controls sign-in, sessions, the connector and settings.",
  executive: "Approves policies and AI systems.",
  compliance_officer: "Approves policies, classifies fairness findings, reads loan-level monitoring data and shares examination evidence.",
  risk_manager: "Approves AI systems and policies and changes monitoring thresholds.",
  lending_manager: "Approves policy exceptions on loans.",
  internal_auditor: "Reads loan-level monitoring data and the administrator audit trail.",
};

const M: Record<RoleId, Perm[]> = {
  system_admin: ["view_app", "view_borrower_detail", "register_ai_system", "import_data", "run_simulator", "manage_settings", "reset_demo", "tamper_demo", "export_reports", "verify_integrity", "view_ledger", "manage_vendors", "view_admin", "manage_sessions", "manage_connector", "manage_api_keys", "review_access", "manage_passkeys"],
  executive: ["view_app", "view_fairness_aggregate", "approve_policy", "approve_ai_system", "export_reports", "view_complaints"],
  compliance_officer: ["view_app", "view_protected", "view_fairness_aggregate", "view_borrower_detail", "record_correction", "view_complaints", "manage_complaints", "manage_fairness", "aa_review", "manage_incidents", "draft_policy", "approve_policy", "export_reports", "verify_integrity", "share_exam", "view_ledger", "run_simulator", "view_admin", "review_access"],
  risk_manager: ["view_app", "view_fairness_aggregate", "view_borrower_detail", "record_correction", "view_complaints", "manage_incidents", "register_ai_system", "approve_ai_system", "draft_policy", "approve_policy", "manage_vendors", "export_reports", "verify_integrity", "view_ledger", "run_simulator", "manage_settings"],
  lending_manager: ["view_app", "view_borrower_detail", "create_override", "review_decision", "approve_exception", "draft_policy", "export_reports", "view_ledger"],
  underwriter: ["view_app", "view_borrower_detail", "create_override", "review_decision", "view_ledger"],
  internal_auditor: ["view_app", "view_protected", "view_fairness_aggregate", "view_borrower_detail", "view_complaints", "export_reports", "verify_integrity", "view_ledger", "view_admin"],
  external_examiner: ["view_exam_room"],
};

export function can(role: RoleId, p: Perm) { return M[role]?.includes(p) ?? false; }
export function permsFor(role: RoleId) { return [...(M[role] || [])]; }
export const ALL_PERMS: Perm[] = Array.from(new Set(Object.values(M).flat()));

/** Route-level access. Returns null when allowed or a reason when restricted. */
export function routeAccess(role: RoleId, route: string): string | null {
  if (role === "external_examiner") return route.startsWith("/app/reports") || route === "/app" ? null : "External examiners can access only evidence explicitly shared in the Examination Evidence Room.";
  const rules: [string, Perm[], string][] = [
    ["/app/complaints", ["view_complaints"], "Complaint investigations are limited to compliance, risk, audit and executive roles."],
    ["/app/fairness", ["view_fairness_aggregate"], "Fair lending analytics use restricted monitoring information. Lending decision-makers do not have access."],
    ["/app/ledger", ["view_ledger"], "The AI activity ledger is limited to roles with ledger access."],
    ["/app/approvals", ["view_borrower_detail"], "Second approvals show borrower-level detail, which this role does not have."],
    ["/app/admin", ["view_admin"], "Administration is limited to administrators, compliance and audit."],
    ["/app/integrations", ["view_ledger"], "Integration center requires ledger access."],
  ];
  for (const [prefix, perms, reason] of rules) if (route.startsWith(prefix) && !perms.some((p) => can(role, p))) return reason;
  return null;
}

export const PERM_LABELS: Record<Perm, string> = {
  view_app: "Use the application", view_protected: "View loan-level monitoring (protected) data", view_fairness_aggregate: "View aggregate fair lending analytics",
  view_borrower_detail: "View borrower-level application detail", create_override: "Record documented human overrides", review_decision: "Complete human review",
  approve_exception: "Approve policy exceptions and second approvals", record_correction: "Append record corrections", view_complaints: "View complaints", manage_complaints: "Manage complaint investigations",
  manage_fairness: "Classify fairness findings", aa_review: "Review adverse action notices", manage_incidents: "Manage incidents", register_ai_system: "Register AI systems",
  approve_ai_system: "Approve / restrict AI systems", draft_policy: "Draft policy versions", approve_policy: "Approve & publish policies", manage_vendors: "Manage vendor records",
  import_data: "Import events", run_simulator: "Run AI activity simulator", manage_settings: "Change monitoring thresholds", reset_demo: "Reset demo workspace",
  tamper_demo: "Run integrity tamper simulation", export_reports: "Export reports", verify_integrity: "Run integrity verification", share_exam: "Share examination evidence",
  view_exam_room: "Examination evidence room", view_ledger: "View AI activity ledger", view_admin: "View administration",
  manage_sessions: "Sign other people out", manage_connector: "Pause or resume the connector", manage_api_keys: "Create, rotate and revoke API keys",
  review_access: "Review and remove people's access",
  manage_passkeys: "Invite people to sign in with a passkey",
};
