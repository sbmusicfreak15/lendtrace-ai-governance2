// Which reports a role may generate. Used by the server for the decision and by the UI to disable buttons.
import { can, type Perm } from "./permissions";
import { REPORTS, type ReportId } from "./reportList";
import { examScope } from "./scope";
import type { ExamPackage, RoleId } from "./types";

export const EXAMINER_REASON = "External examiners can access only evidence explicitly shared in the Examination Evidence Room.";

const REPORT_PERMS: Partial<Record<ReportId, Perm>> = { fair_lending: "view_fairness_aggregate", complaints: "view_complaints", integrity: "view_ledger" };
/** Null when the role may generate the report. Examiners: only reports in a package shared with them, and only as PDF. */
export function reportAccess(role: RoleId, id: string, packages: ExamPackage[], format = "pdf"): string | null {
  if (!REPORTS.some((r) => r.id === id)) return "Unknown report";
  if (can(role, "view_exam_room") && !can(role, "view_app")) return format === "pdf" && examScope(packages).reports.has(id) ? null : EXAMINER_REASON;
  if (!can(role, "export_reports")) return "This role cannot export.";
  const p = REPORT_PERMS[id as ReportId];
  return p && !can(role, p) ? "This report covers information that is restricted for this role." : null;
}
