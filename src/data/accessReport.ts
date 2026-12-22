// Access review exports for examiners: CSV and PDF, both built from the review record the server returns.
import { csvEscape } from "../lib/core";
import { PdfBuilder } from "./pdf";
import { roleLabel } from "./reference";
import type { RoleId } from "./types";

/** What a person who signs in with a passkey holds. Absent for people who use their organization's account. */
export interface Holds { passkeys: { label: string; synced: boolean; createdAt: string; lastUsedAt: string | null }[]; invitation: { kind: string; createdAt: string; expiresAt: string; waiting: boolean } | null }
/** Why an entry was added after the review started. */
export type Change = "new_person" | "role_changed" | "passkeys_changed" | "access_restored" | "access_ended";
interface By { user: string; name: string; role: string }
export interface AccessReview {
  id: string; tenant: string; isDemo: boolean; period: string; startedAt: string; dueAt: string; startedBy: By; roleSources: { group: string; role: string }[];
  entries: { entryId: number; user: string; name: string; role: string; firstSeenAt: string | null; lastSignInAt: string | null; passkeys?: Holds; change?: Change; revision?: number; addedAt?: string; wasRole?: string;
    /** False for an entry a later one replaced. */ current: boolean; decision: { decision: "confirmed" | "removed"; note: string; by: By; at: string } | null }[];
  completed: { at: string; by: By; contentSha256: string; matches: boolean; compared: boolean } | null;
  /** Open reviews: differences from the present that are not in the list yet. */
  pending?: { user: string; name: string; role: string; change: Change; wasRole?: string }[];
}
export const SCOPE_NOTE = "Covers people LendTrace knows: those who have signed in with the organization's account, and those invited to use a passkey. Someone in an access group who has never signed in is not listed, and API keys are not covered. The identity provider remains the source of truth for group membership: a removal here blocks LendTrace only, passkeys included, and the person must also be taken out of the group there.";
const DEMO_NOTE = "Demo review of a synthetic staff list. It applies only to the visit it was made in.";
export const holdsText = (h?: Holds) => (!h ? "Organization account" : [
  h.passkeys.length ? h.passkeys.map((k) => `${k.label}${k.synced ? " (synced)" : ""}`).join(", ") : "No passkey",
  ...(h.invitation ? [`${h.invitation.kind === "recovery" ? "open invitation to replace all passkeys" : "open invitation"}${h.invitation.waiting ? ", waiting for a second person" : ""}`] : [])].join("; "));
const role = (r: string) => roleLabel(r as RoleId);
type Entry = AccessReview["entries"][number];
export const changeText = (e: { change?: Change; wasRole?: string }) => (!e.change ? "" : {
  new_person: "First seen after the review started", role_changed: `Role changed${e.wasRole ? `, was ${role(e.wasRole).toLowerCase()}` : ""}`, passkeys_changed: "Passkeys or invitation changed",
  access_restored: "Access restored after it had ended", access_ended: "Can no longer get in: removed outside this review, or an invitation ended unused",
}[e.change]);
/** An entry waits for a decision unless it was replaced or the person can no longer get in. */
export const waiting = (e: Entry) => e.current && !e.decision && e.change !== "access_ended";
export const COMPARED_NOTE = "Before completion, the list was compared with who had access at that moment: people, roles, passkeys and invitations. Every difference was added as a new entry, and everyone who could still get in was decided on again. A role is the one from the person's latest sign-in.";
const NOT_COMPARED_NOTE = "This review was completed before LendTrace compared reviews with current access. Roles and people are as they were when it started, and later changes are not shown.";
const outcome = (e: Entry) => (e.change === "access_ended" ? "No decision needed" : e.decision ? (e.decision.decision === "removed" ? "Removed" : "Confirmed") : e.current ? "Not decided" : "Replaced before a decision");

// Names and notes are typed by people. A cell that starts like a formula would run in a spreadsheet, so it is quoted as text.
const cell = (v: unknown) => { const s = v == null ? "" : String(v); return csvEscape(/^[=+\-@\t\r]/.test(s) ? "'" + s : s); };

export function accessReviewCsv(r: AccessReview): string {
  const cols = ["review_id", "institution", "period", "review_started_utc", "review_completed_utc", "person_id", "person_name", "role", "first_seen_utc", "last_sign_in_utc", "passkeys_and_invitation", "entry_status", "added_during_review", "added_at_utc", "decision", "note", "decided_by_id", "decided_by_name", "decided_by_role", "decided_at_utc", "compared_with_current_access", "record_sha256"];
  const rows = r.entries.map((e) => [r.id, r.tenant, r.period, r.startedAt, r.completed?.at, e.user, e.name, role(e.role), e.firstSeenAt, e.lastSignInAt, r.isDemo ? null : holdsText(e.passkeys), e.current ? "Current" : "Replaced by a later entry", changeText(e), e.change ? e.addedAt : null, outcome(e), e.decision?.note, e.decision?.by.user, e.decision?.by.name, e.decision ? role(e.decision.by.role) : null, e.decision?.at, r.completed ? (r.completed.compared ? "Yes" : "No") : "Not completed", r.completed?.contentSha256]);
  return [cols.join(","), ...rows.map((x) => x.map(cell).join(","))].join("\r\n") + "\r\n";
}

export async function accessReviewPdf(r: AccessReview, institution: string, requestedBy: string): Promise<Uint8Array> {
  const at = (s: string | null | undefined) => (s ? s.slice(0, 16).replace("T", " ") + " UTC" : "—");
  const now = r.entries.filter((e) => e.current); const replaced = r.entries.filter((e) => !e.current); const added = r.entries.filter((e) => e.change); const waits = now.filter(waiting).length + (r.pending?.length ?? 0);
  const n = (d: string) => now.filter((e) => e.change !== "access_ended" && e.decision?.decision === d).length;
  const p = await new PdfBuilder(`Access review ${r.period}`, r.completed ? "Completed review of who can use LendTrace, and in which role" : "Review in progress: not a final record",
    { generatedAt: at(new Date().toISOString()), generatedBy: requestedBy, institution, classification: "Confidential" }).init();
  p.h1("Summary");
  if (!r.completed) p.callout("This review is not complete. Entries without a decision are marked.", "warn");
  if (r.pending?.length) p.callout(`Access has changed since this list was last updated: ${r.pending.map((x) => `${x.name} (${changeText(x).toLowerCase()})`).join("; ")}. These changes must be added and decided on before the review can be completed.`, "danger");
  p.kv([["Review", r.id], ["Started", `${at(r.startedAt)} by ${r.startedBy.name} (${role(r.startedBy.role)})`], ["Completed", r.completed ? `${at(r.completed.at)} by ${r.completed.by.name} (${role(r.completed.by.role)})` : "Not completed"],
    ["People reviewed", now.length], ["Confirmed", n("confirmed")], ["Removed", n("removed")], ["No longer had a way in", now.filter((e) => e.change === "access_ended").length], ["Not decided", waits], ["Added while open", added.length],
    ["Record SHA-256", r.completed ? `${r.completed.contentSha256} (${r.completed.matches ? "matches the stored record" : "DOES NOT match the stored record"})` : "Set on completion"]]);
  if (r.completed) p.callout(r.completed.compared ? COMPARED_NOTE : NOT_COMPARED_NOTE, r.completed.compared ? "info" : "warn");
  p.callout(r.isDemo ? `${DEMO_NOTE} ${SCOPE_NOTE}` : SCOPE_NOTE);
  if (r.roleSources.length) { p.h1("Groups that grant a role"); p.table(["Identity provider group", "Role in LendTrace"], r.roleSources.map((g) => [g.group, role(g.role)]), [3, 2]); }
  p.h1("Decisions");
  p.table(["Person", "Role", "Last sign-in", "Decision", "Note", "Decided by"], now.map((e) => [`${e.name}\n${e.user}${e.passkeys ? "\n" + holdsText(e.passkeys) : ""}${e.change ? `\nAdded ${at(e.addedAt)}: ${changeText(e)}` : ""}`, role(e.role), e.lastSignInAt ? at(e.lastSignInAt) : "No sign-in recorded", outcome(e), e.decision?.note ?? "", e.decision ? `${e.decision.by.name}\n${at(e.decision.at)}` : ""]),
    [2.2, 1.6, 1.6, 1.1, 2.6, 2], { size: 7.5, highlight: (x) => (x[3] === "Removed" ? "warn" : x[3] === "Not decided" ? "danger" : null) });
  if (replaced.length) {
    p.h1("Entries replaced during the review");
    p.para("These described a person's access earlier in the review. A later entry above replaced each of them, and any decision here no longer applies.");
    p.table(["Person", "Role then", "Decision then", "Note", "Decided by"], replaced.map((e) => [`${e.name}\n${e.user}${e.passkeys ? "\n" + holdsText(e.passkeys) : ""}`, role(e.role), outcome(e), e.decision?.note ?? "", e.decision ? `${e.decision.by.name}\n${at(e.decision.at)}` : ""]), [2.4, 1.8, 1.4, 2.8, 2], { size: 7.5 });
  }
  return (await p.save()).bytes;
}
