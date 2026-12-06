import type { RoleId } from "./types";

export type Perm =
  | "view_app" | "view_protected" | "view_fairness_aggregate" | "view_borrower_detail"
  | "create_override" | "review_decision" | "approve_exception" | "record_correction"
  | "view_complaints" | "manage_complaints" | "manage_fairness" | "aa_review"
  | "manage_incidents" | "register_ai_system" | "approve_ai_system"
  | "draft_policy" | "approve_policy" | "manage_vendors"
  | "import_data" | "run_simulator" | "manage_settings" | "reset_demo" | "tamper_demo"
  | "export_reports" | "verify_integrity" | "share_exam" | "view_exam_room" | "view_ledger" | "view_admin";

const M: Record<RoleId, Perm[]> = {
  system_admin: ["view_app", "view_borrower_detail", "register_ai_system", "import_data", "run_simulator", "manage_settings", "reset_demo", "tamper_demo", "export_reports", "verify_integrity", "view_ledger", "manage_vendors", "view_admin"],
  executive: ["view_app", "view_fairness_aggregate", "approve_policy", "approve_ai_system", "export_reports", "view_complaints"],
  compliance_officer: ["view_app", "view_protected", "view_fairness_aggregate", "view_borrower_detail", "record_correction", "view_complaints", "manage_complaints", "manage_fairness", "aa_review", "manage_incidents", "draft_policy", "approve_policy", "export_reports", "verify_integrity", "share_exam", "view_ledger", "run_simulator", "view_admin"],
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
    ["/app/admin", ["view_admin"], "Administration is limited to administrators, compliance and audit."],
    ["/app/integrations", ["view_ledger"], "Integration center requires ledger access."],
  ];
  for (const [prefix, perms, reason] of rules) if (route.startsWith(prefix) && !perms.some((p) => can(role, p))) return reason;
  return null;
}

export const PERM_LABELS: Record<Perm, string> = {
  view_app: "Use the application", view_protected: "View loan-level monitoring (protected) data", view_fairness_aggregate: "View aggregate fair lending analytics",
  view_borrower_detail: "View borrower-level application detail", create_override: "Record documented human overrides", review_decision: "Complete human review",
  approve_exception: "Approve policy exceptions", record_correction: "Append record corrections", view_complaints: "View complaints", manage_complaints: "Manage complaint investigations",
  manage_fairness: "Classify fairness findings", aa_review: "Review adverse action notices", manage_incidents: "Manage incidents", register_ai_system: "Register AI systems",
  approve_ai_system: "Approve / restrict AI systems", draft_policy: "Draft policy versions", approve_policy: "Approve & publish policies", manage_vendors: "Manage vendor records",
  import_data: "Import events", run_simulator: "Run AI activity simulator", manage_settings: "Change monitoring thresholds", reset_demo: "Reset demo workspace",
  tamper_demo: "Run integrity tamper simulation", export_reports: "Export reports", verify_integrity: "Run integrity verification", share_exam: "Share examination evidence",
  view_exam_room: "Examination evidence room", view_ledger: "View AI activity ledger", view_admin: "View administration",
};
