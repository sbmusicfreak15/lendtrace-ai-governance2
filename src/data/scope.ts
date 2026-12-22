// What each role may receive of the records behind the views (/api/data). Applied once, to the whole state, before any view
// or report is computed (scopeState), so a view cannot forget it.
// The rule: a record a role may not see in full is replaced by a stub that keeps its id, dates and status, so counts and
// links still line up, but not its content. External examiners are different: they get only the items of the packages
// shared with them (examScope), checked item by item, and nothing else, not even as a stub.
import { can } from "./permissions";
import type { AIEvent, Alert, Complaint, ExamPackage, Incident, Loan, Override, RoleId } from "./types";
import type { State } from "./store";
import { verifyOne } from "./verify";

const RESTRICTED = "Restricted";
const FAIR_LENDING_INCIDENT = "Potential fair lending disparity";

// ---- monitoring groups in text about one application
// An application's cohort, age band and sex may be seen only with view_protected. Text can give them away: an alert, a
// finding or a note that somebody wrote names a group next to the application it is about. So for every other role a
// record never carries both: the group is replaced. The pattern is also used in SQL (server/dataset.js), where it works
// alike. It knows the group names of this system; a group described in other words is not recognised.
export const GROUP_NAME = "(?<!\\w)(?:cohort [a-z]|age(?:d|s| band| group)?:? *(?:under 40|40[–-]61|62\\+)|female|male)(?!\\w)";
const GROUP_RE = new RegExp(GROUP_NAME, "gi");
const LOAN_RE = /\b(?:LN|HB)-[A-Z0-9]+-[A-Z0-9]+\b/i;
export const GROUP_MASK = "one monitored group";
const anyText = (v: unknown, test: (s: string) => boolean): boolean => typeof v === "string" ? test(v) : !!v && typeof v === "object" && Object.values(v).some((x) => anyText(x, test));
const namesGroup = (v: unknown) => anyText(v, (s) => s.search(GROUP_RE) >= 0);
const namesLoan = (v: unknown) => anyText(v, (s) => LOAN_RE.test(s));
export function maskGroups<T>(v: T): T {
  if (typeof v === "string") return v.replace(GROUP_RE, GROUP_MASK) as T;
  if (Array.isArray(v)) return v.map(maskGroups) as T;
  return v && typeof v === "object" ? (Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskGroups(x)])) as T) : v;
}
/** A record as a role may read it. linked: the record belongs to an application or a case, whatever its text says. */
function withoutGroups<T>(v: T, role: RoleId, linked = false): T {
  return can(role, "view_protected") || !namesGroup(v) || !(linked || namesLoan(v)) ? v : maskGroups(v);
}
const APPLICANT_KINDS = new Set(["loan", "complaint"]);

/**
 * Fair lending alerts describe cohort results, so roles without fair lending access see only that a signal exists.
 * An alert that names a group and lists example applications gives away those applicants' group, so roles that see
 * aggregates but not loan-level monitoring data get it without the applications.
 */
export function scopeAlert(a: Alert, role: RoleId): Alert {
  if (can(role, "view_protected")) return a;
  if (a.category !== "fair_lending") return withoutGroups(a, role, a.loanIds.length > 0);
  if (can(role, "view_fairness_aggregate")) { const { related: _r, ...rest } = a; return withoutGroups(a.loanIds.length ? { ...rest, loanIds: [], loanIdsWithheld: true } : rest, role); }
  return { id: a.id, inst: a.inst, at: a.at, category: a.category, severity: a.severity, classification: a.classification, status: a.status,
    title: "Fair lending review signal", detail: "The details are limited to roles with fair lending access.", loanIds: [] };
}

export function scopeComplaint(c: Complaint, role: RoleId): Complaint {
  if (can(role, "view_complaints")) return withoutGroups(c, role, true);
  return { id: c.id, inst: c.inst, source: "Internal member complaint", type: RESTRICTED, allegation: "Complaint details are limited to compliance, risk, audit and executive roles.",
    receivedAt: c.receivedAt, priority: c.priority, dueAt: c.dueAt, stage: c.stage, status: c.status, legalHold: c.legalHold, closedAt: c.closedAt, stages: [], findings: [], actions: [], notes: [], evidence: [] };
}

/** Borrower-level credit characteristics and free text are blanked for roles without borrower detail. */
export function scopeLoan(l: Loan, role: RoleId): Loan {
  const { mon: _mon, ...rest } = l; // monitoring data never travels with the loan
  if (can(role, "view_borrower_detail")) return rest as Loan;
  const blank = null as unknown as number;
  return {
    ...rest, borrowerRef: RESTRICTED, score: blank, dti: blank, ltv: undefined, income: blank, employmentYears: blank, delinq24: blank, utilization: blank, thinFile: false,
    collateralValue: undefined, residenceYears: blank, aiScore: undefined, checks: l.checks.map((c) => ({ ...c, value: RESTRICTED })),
    docAnalysis: l.docAnalysis && { ...l.docAnalysis, extractedIncome: blank, mismatchPct: blank }, exception: l.exception && { ...l.exception, note: RESTRICTED },
  } as Loan;
}

export function scopeOverride(o: Override, role: RoleId): Override {
  return can(role, "view_borrower_detail") ? withoutGroups(o, role, true) : { ...o, justification: RESTRICTED, evidence: [] };
}

/** Incidents opened from a fair lending signal or a complaint repeat its content in their title and notes. */
function incidentRestricted(i: Incident, s: State, role: RoleId) {
  const fair = !can(role, "view_fairness_aggregate") && (i.type === FAIR_LENDING_INCIDENT || s.alerts.some((a) => a.category === "fair_lending" && (a.id === i.fromAlert || i.related.some((r) => r.id === a.id))));
  const complaint = !can(role, "view_complaints") && i.related.some((r) => r.kind === "complaint");
  return fair || complaint;
}
function scopeIncident(i: Incident, s: State, role: RoleId): Incident {
  if (!incidentRestricted(i, s, role)) return withoutGroups(i, role, i.related.some((r) => APPLICANT_KINDS.has(r.kind)));
  return { id: i.id, inst: i.inst, type: i.type, title: "Restricted incident", severity: i.severity, owner: i.owner, discoveredAt: i.discoveredAt, dueAt: i.dueAt, status: i.status, related: [], notes: [], remediation: [], history: [] };
}

/** The state as a role may see it. The original is never changed; the result is kept while the state is in use. */
const scoped = new WeakMap<State, Map<RoleId, State>>();
export function scopeState(s: State, role: RoleId): State {
  let byRole = scoped.get(s); if (!byRole) scoped.set(s, (byRole = new Map()));
  const hit = byRole.get(role); if (hit) return hit;
  const detail = can(role, "view_borrower_detail");
  // Views that show loan fields mask them themselves and analytics need the numbers; only the approver's free text is dropped here.
  const plain = can(role, "view_protected");
  const loans = detail && plain ? s.loans : s.loans.map((l) => (l.exception ? { ...l, exception: { ...l.exception, note: detail ? withoutGroups(l.exception.note, role, true) : RESTRICTED } } : l));
  const out: State = {
    ...s, alerts: s.alerts.map((a) => scopeAlert(a, role)), complaints: s.complaints.map((c) => scopeComplaint(c, role)), incidents: s.incidents.map((i) => scopeIncident(i, s, role)),
    overrides: detail && plain ? s.overrides : s.overrides.map((o) => scopeOverride(o, role)), activity: can(role, "view_admin") ? s.activity.map((x) => withoutGroups(x, role)) : [],
    aaReviews: plain ? s.aaReviews : s.aaReviews.map((x) => withoutGroups(x, role, true)), examPackages: plain ? s.examPackages : s.examPackages.map((x) => withoutGroups(x, role, x.items.some((i) => APPLICANT_KINDS.has(i.kind)))),
    proposals: detail ? (plain ? s.proposals : s.proposals.map((x) => withoutGroups(x, role, true))) : s.proposals.map((x) => ({ ...x, justification: RESTRICTED, evidence: [], note: x.note && RESTRICTED })),
    loans, loanById: loans === s.loans ? s.loanById : new Map(loans.map((l) => [l.id, l])),
  };
  byRole.set(role, out);
  return out;
}

// ---------------------------------------------------------------- ledger events

/** Case ids whose ledger events a role may not read: complaints, fair lending alerts, and incidents about either. */
export function restrictedCases(s: State, role: RoleId): string[] {
  return [
    ...(can(role, "view_complaints") ? [] : s.complaints.map((c) => c.id)),
    ...(can(role, "view_fairness_aggregate") ? [] : s.alerts.filter((a) => a.category === "fair_lending").map((a) => a.id)),
    ...s.incidents.filter((i) => incidentRestricted(i, s, role)).map((i) => i.id),
  ];
}
export function eventRestricted(e: AIEvent, cases: Set<string>, role: RoleId): boolean {
  return (!!e.caseId && cases.has(e.caseId)) || (!can(role, "view_fairness_aggregate") && !!e.riskFlags?.includes("fair_lending"));
}
/** Its stored hash covers the original text, so the check is made here and its result sent along. */
function eventWithoutGroups(e: AIEvent, role: RoleId): AIEvent {
  const out = withoutGroups(e, role, !!(e.loanId || e.caseId));
  return out === e ? e : { ...out, withheld: { ok: verifyOne(e) } };
}
/** The events of one application or case as a role may read them: restricted ones are left out. */
export const scopeEvents = (list: AIEvent[], cases: Set<string>, role: RoleId) => list.filter((e) => !eventRestricted(e, cases, role)).map((e) => eventWithoutGroups(e, role));
/** In the ledger a restricted event stays listed (the chain has no hidden records) without its content or links. */
export function scopeEvent(e: AIEvent, cases: Set<string>, role: RoleId): AIEvent {
  if (!eventRestricted(e, cases, role)) return eventWithoutGroups(e, role);
  return { id: e.id, inst: e.inst, seq: e.seq, type: e.type, at: e.at, ingestedAt: e.ingestedAt, department: e.department, actor: RESTRICTED, actorRole: RESTRICTED, sourceSystem: e.sourceSystem, sourceRecordId: RESTRICTED,
    reviewStatus: e.reviewStatus, provenance: e.provenance, coverage: e.coverage, hash: e.hash, prevHash: e.prevHash, chain: e.chain, ledgerSeq: e.ledgerSeq, ok: e.ok, summary: "The content of this record is limited to roles with access to the case." };
}

// ---------------------------------------------------------------- external examiner

export interface ExamScope { packages: ExamPackage[]; loans: Set<string>; complaints: Set<string>; policies: Set<string>; systems: Set<string>; reports: Set<string> }
export function examScope(packages: ExamPackage[]): ExamScope {
  const shared = packages.filter((p) => p.sharedWithExaminer);
  const of = (kind: string) => new Set(shared.flatMap((p) => p.items.filter((i) => i.kind === kind).map((i) => i.id)));
  return { packages: shared, loans: of("loan"), complaints: of("complaint"), policies: of("policy"), systems: of("system"), reports: of("report") };
}
