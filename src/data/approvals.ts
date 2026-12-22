// Second approvals. A decision that needs a second approver is stored as a proposal: the application stays pending
// until the named approver confirms it from their own session. The rules that change records are in store.ts
// (decision.review, proposal.*); this file holds what a proposal is, how it is described, and what the pages show.
// The database checks the same facts again when a step is recorded (migration 018).
import { empById, empName } from "./reference";
import type { Loan, RoleId } from "./types";
import type { State } from "./store";

/** The same number is in lt.second_approval_window() (migration 018); tests/approvals.test.mjs compares them. */
export const APPROVAL_HOURS = 48;

/**
 * Where the two steps came from, worked out by the server from the stored sessions, never by the browser.
 * In the demo anyone can pick any persona, so a demo confirmation does not show that a second person took part.
 */
export type ApprovalOrigin = "signed_in" | "demo_same_visit" | "demo_separate_visits";
export type ProposalStatus = "open" | "confirmed" | "declined" | "withdrawn" | "expired";

export interface DecisionProposal {
  id: string; loanId: string; at: number; by: string; byRole: RoleId; approver: string; why: string;
  decision: "approve" | "decline"; reasons: string[]; justification: string; evidence: string[];
  expiresAt: number; /** What was recorded. An open proposal past expiresAt has expired: see proposalStatus. */
  recorded: Exclude<ProposalStatus, "expired">; closedAt?: number; closedBy?: string; note?: string; origin?: ApprovalOrigin;
}

export const proposalIdFor = (actionId: string) => actionId.replace(/^JA-/, "PRP-");
export const actionIdFor = (proposalId: string) => proposalId.replace(/^PRP-/, "JA-");

export function proposalStatus(p: DecisionProposal, now: number): ProposalStatus {
  return p.recorded === "open" && now > p.expiresAt ? "expired" : p.recorded;
}
/** The proposal an application is waiting on, if any. */
export function openProposal(s: State, loanId: string, now: number): DecisionProposal | undefined {
  return s.proposals.find((p) => p.loanId === loanId && proposalStatus(p, now) === "open");
}

export const ORIGIN_TEXT: Record<ApprovalOrigin, string> = {
  signed_in: "Each step was recorded from that person's own signed-in session.",
  demo_same_visit: "Both steps were recorded in the same demo visit, so this does not show that two people took part.",
  demo_separate_visits: "The steps were recorded in separate demo visits. Demo personas are not verified people, so this does not show who took part.",
};
export const originText = (o?: ApprovalOrigin) => (o ? ORIGIN_TEXT[o] : "Where the two steps were recorded from is not known.");

/** Why this person may not act as the second approver of this application now, or null. Used when naming and again when confirming. */
export function approverProblem(loan: Loan, approver: string, proposer: string): string | null {
  const e = empById(approver);
  if (approver === proposer) return "The second approver must be someone other than the person who proposed the decision.";
  if (!e) return "Your account has no approval limit on record, so it cannot confirm decisions.";
  if (e.role !== "lending_manager") return "The second approver must be a lending manager.";
  if (loan.amount > e.approvalLimit) return `The amount exceeds the second approver's authority ($${e.approvalLimit.toLocaleString("en-US")}).`;
  return null;
}

/** Everything recorded about second approvals on one application, oldest first. */
export const loanProposals = (s: State, loanId: string, now: number) =>
  s.proposals.filter((p) => p.loanId === loanId).map((p) => ({ ...p, status: proposalStatus(p, now) }));

export interface ApprovalRow extends DecisionProposal { status: ProposalStatus; product: string; amount: number; aiRec: string; policyPass: boolean; earlierDeclined: number }

export function approvalCounts(s: State, now: number) {
  const n = { open: 0, confirmed: 0, declined: 0, withdrawn: 0, expired: 0, sameVisit: 0 };
  for (const p of s.proposals) { n[proposalStatus(p, now)]++; if (p.recorded === "confirmed" && p.origin === "demo_same_visit") n.sameVisit++; }
  return n;
}

/** The queue. It names people, not the viewer: the page sorts out which rows are waiting for the person looking at it. */
export function approvalsView(s: State, now: number) {
  const rows = s.proposals.map((p): ApprovalRow => {
    const l = s.loanById.get(p.loanId)!;
    return { ...p, status: proposalStatus(p, now), product: l.product, amount: l.amount, aiRec: l.aiRec, policyPass: l.policyPass,
      earlierDeclined: s.proposals.filter((x) => x.loanId === p.loanId && x.at < p.at && x.recorded === "declined").length };
  });
  const open = rows.filter((r) => r.status === "open").sort((a, b) => a.expiresAt - b.expiresAt);
  const closed = rows.filter((r) => r.status !== "open").sort((a, b) => (b.closedAt ?? b.expiresAt) - (a.closedAt ?? a.expiresAt));
  return { open: open.slice(0, 200), closed: closed.slice(0, 100), counts: approvalCounts(s, now) };
}

/** Open proposals per named approver, for the number in the navigation. */
export function waitingByApprover(s: State, now: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of s.proposals) if (proposalStatus(p, now) === "open") out[p.approver] = (out[p.approver] ?? 0) + 1;
  return out;
}

/** One wording for times in stored text and in the reconstruction. */
export const utcTime = (t: number) => new Date(t).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** Sentences for the reconstruction of an application, so reports and evidence packages say the same as the page. */
export function proposalSentences(s: State, loanId: string, now: number): { text: string; ref: string }[] {
  const when = utcTime;
  return loanProposals(s, loanId, now).map((p) => {
    const start = `${empName(p.by)} proposed to ${p.decision} on ${when(p.at)} and named ${empName(p.approver)} as second approver.`;
    const end = p.status === "open" ? `Waiting for ${empName(p.approver)} until ${when(p.expiresAt)}. A proposal is not a decision.`
      : p.status === "expired" ? `It expired on ${when(p.expiresAt)} without an answer.`
      : p.status === "withdrawn" ? `${empName(p.closedBy)} withdrew it on ${when(p.closedAt!)}.`
      : p.status === "declined" ? `${empName(p.closedBy)} declined it on ${when(p.closedAt!)}: “${p.note}”.`
      : `${empName(p.closedBy)} confirmed it on ${when(p.closedAt!)}. ${originText(p.origin)}`;
    return { text: `${start} ${end}`, ref: p.id };
  });
}
