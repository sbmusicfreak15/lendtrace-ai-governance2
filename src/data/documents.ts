// Files prepared on the server (server/documents): complaint evidence packages and reports as PDF. The one way to get a
// PDF of either, so every download is checked, built from the server's records and recorded.
import { can, type Perm } from "./permissions";
import { buildReportDoc, evidencePackageDoc } from "./reports";
import { renderDoc } from "./reportDoc";
import type { ReportId } from "./reportList";
import { rangeFrom, withLoanEvents } from "./views";
import type { State } from "./store";
import type { AIEvent, RoleId } from "./types";

const EVIDENCE_PERMS: Perm[] = ["view_complaints", "view_borrower_detail", "export_reports"];
/** Null when the role may generate a complaint's evidence package. */
export const evidenceAccess = (role: RoleId) => (EVIDENCE_PERMS.every((p) => can(role, p)) ? null : "Evidence packages contain complaint and borrower detail that is restricted for this role.");

export interface Requester { name: string; role: RoleId }
/** s: the state cut down to the role, as for the pages (server/roleState.js). events: the application's records as that role may read them. */
export function evidenceDoc(s: State, complaintId: string, events: AIEvent[], who: Requester) {
  const c = s.complaints.find((x) => x.id === complaintId);
  return c ? evidencePackageDoc(c.loanId ? withLoanEvents(s, c.loanId, events) : s, c, who.name, who.role) : null;
}
/** An examiner gets the shared report as it is, without filters of their own. */
export const reportDoc = (s: State, id: string, params: Record<string, string>, who: Requester) =>
  buildReportDoc(s, id as ReportId, can(who.role, "view_app") ? rangeFrom(params) : {}, who.name, who.role);
export { renderDoc };
