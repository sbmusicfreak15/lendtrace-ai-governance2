// Strict validation of action payloads sent by clients, one schema per action type.
// Nothing reaches apply() without passing here: unknown action types and unknown keys are refused, every string has a
// length limit, enums and ids are checked, lists are capped. Free text stays plain text (the UI never renders it as HTML).
// Business rules (does the record exist, segregation of duties, required order) live in store.ts.

import { BRANCHES, DEPARTMENTS, EMPLOYEES, POLICY_VERSIONS_SEED, PRODUCTS, REASON_CODES } from "./reference";
import { DEFAULT_THRESHOLDS, INCIDENT_TYPES } from "./labels";
import { REPORTS } from "./reportList";
import type { FindingClass } from "./types";

export interface Issue { path: string; message: string }
type Check = (v: unknown, path: string, issues: Issue[]) => unknown;

const fail = (issues: Issue[], path: string, message: string) => { issues.push({ path, message }); return undefined; };

/** C0/C1 controls (except tab and newline), bidirectional overrides, zero-width characters and lone surrogates. */
const HIDDEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/;
function luhn(d: string) {
  let sum = 0;
  for (let i = 0; i < d.length; i++) { let n = +d[d.length - 1 - i]; if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; }
  return sum % 10 === 0;
}
/** A card number anywhere in the text: every run of neighbouring digit groups of 13 to 19 digits is checked, not only the first. */
function hasCardNumber(s: string): boolean {
  let groups: string[] = []; let end = -1;
  for (const m of s.matchAll(/\d+/g)) {
    const gap = s.slice(end, m.index);
    if (end < 0 || (gap !== " " && gap !== "-")) groups = [];
    groups.push(m[0]); end = m.index + m[0].length;
    let d = "";
    for (let i = groups.length - 1; i >= 0 && d.length + groups[i].length <= 19; i--) { d = groups[i] + d; if (d.length >= 13 && luhn(d)) return true; }
  }
  return false;
}
/** Problem with a piece of free text, or null. Recorded actions cannot be deleted, so obvious identifiers are refused. */
export function textProblem(s: string): string | null {
  if (HIDDEN.test(s)) return "contains control or hidden characters";
  if (SSN.test(s) || hasCardNumber(s)) return "looks like it contains a Social Security or card number; this workspace is for synthetic data only";
  return null;
}

const text = (max: number, opts: { min?: number; lines?: boolean } = {}): Check => (v, path, issues) => {
  if (typeof v !== "string") return fail(issues, path, "must be text");
  const s = v.replace(/\r\n?/g, "\n").trim();
  if (s.length > max) return fail(issues, path, `must be at most ${max.toLocaleString("en-US")} characters`);
  if (s.length < (opts.min ?? 0)) return fail(issues, path, `must be at least ${opts.min} characters`);
  if (!opts.lines && s.includes("\n")) return fail(issues, path, "must be a single line");
  const p = textProblem(s); if (p) return fail(issues, path, p);
  return s;
};
const line = (max: number, min = 0) => text(max, { min });
const prose = (max: number, min = 0) => text(max, { min, lines: true });
const matches = (re: RegExp, what: string): Check => (v, path, issues) => (typeof v === "string" && re.test(v) ? v : fail(issues, path, `must be ${what}`));
const id = matches(/^[A-Za-z][A-Za-z0-9._-]{1,39}$/, "a record id");
const oneOf = (values: readonly string[]): Check => { const set = new Set(values); return (v, path, issues) => (typeof v === "string" && set.has(v) ? v : fail(issues, path, "is not an allowed value")); };
const bool: Check = (v, path, issues) => (typeof v === "boolean" ? v : fail(issues, path, "must be true or false"));
const number = (min: number, max: number, integer = false): Check => (v, path, issues) => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max && (!integer || Number.isInteger(v)) ? v : fail(issues, path, `must be a ${integer ? "whole " : ""}number between ${min} and ${max}`));
const day = (from: string, to: string): Check => (v, path, issues) => {
  const ok = typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v && v >= from && v <= to;
  return ok ? v : fail(issues, path, `must be a date (YYYY-MM-DD) between ${from} and ${to}`);
};
const list = (item: Check, max: number, unique = false): Check => (v, path, issues) => {
  if (!Array.isArray(v)) return fail(issues, path, "must be a list");
  if (v.length > max) return fail(issues, path, `must have at most ${max} entries`);
  if (unique && new Set(v).size !== v.length) return fail(issues, path, "must not repeat an entry");
  return v.map((x, i) => item(x, `${path}[${i}]`, issues));
};
const opt = (c: Check): Check => Object.assign(((v, path, issues) => (v === undefined || v === null || v === "" ? undefined : c(v, path, issues))) as Check, { optional: true });
const object = (shape: Record<string, Check>, needOne = false): Check => (v, path, issues) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return fail(issues, path, "must be an object");
  const at = (k: string) => (path ? path + "." + k : k);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) if (!Object.hasOwn(shape, k)) fail(issues, at(k.slice(0, 40)), "is not a recognized field");
  for (const [k, c] of Object.entries(shape)) {
    const x = Object.hasOwn(v, k) ? (v as Record<string, unknown>)[k] : undefined;
    if (x === undefined && !(c as any).optional) { fail(issues, at(k), "is required"); continue; }
    const r = c(x, at(k), issues); if (r !== undefined) out[k] = r;
  }
  if (needOne && !Object.keys(v).length) fail(issues, path, "must have at least one field");
  return out;
};

const employee = oneOf(EMPLOYEES.filter((e) => e.role !== "external_examiner").map((e) => e.id));
const byRole = (r: string) => oneOf(EMPLOYEES.filter((e) => e.role === r).map((e) => e.id));
const evidence = opt(list(line(300, 1), 20));
const SEVERITY = ["low", "medium", "high", "critical"];
const FINDINGS: FindingClass[] = ["potential_disparity", "statistical_anomaly", "requires_investigation", "insufficient_evidence", "suspected_policy_inconsistency", "substantiated", "dismissed", "remediation_required"];
export const COMPLAINT_SOURCES = ["CFPB", "NCUA", "State regulator", "Internal member complaint", "Internal audit", "Attorney letter"];
export const SCENARIOS = ["ai_approve", "ai_decline", "human_override", "policy_exception", "missing_info", "aa_mismatch", "model_version", "fairness_disparity", "missing_event", "unauthorized_ai"];
export const CORRECTABLE_FIELDS = ["reasonCodes", "finalDecision", "recommendation", "policyVersion", "evidence", "summary"];
const RULE_KEYS = Array.from(new Set(POLICY_VERSIONS_SEED.flatMap((v) => Object.keys(v.rules))));
/** Per minute, enforced by the shared rate limiter. Visitors share the synthetic workspaces. */
export const WRITE_RATES = { perIp: 60, perSession: 30, perTenant: 240 };
/** Per day for each address in the shared demo, so one visitor cannot use up the workspace for everyone. */
export const DEMO_DAY_LIMITS = { actions: 400, imports: 15 };
/** Per workspace epoch (until the nightly reset). The database enforces the same numbers (lt.action_limits()). */
export const WORKSPACE_LIMITS = { actions: 2000, perSession: 200, events: 10000 };
export const LIMITS = { importRows: 200, exportRows: 5000, bodyBytes: 32 * 1024, importBodyBytes: 256 * 1024 };

/** Rows are checked one by one against shared/eventSchema.js on the server; here only their shape and size. */
const importRow: Check = (v, path, issues) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return fail(issues, path, "must be an object");
  if (Object.keys(v).length > 40) return fail(issues, path, "has too many fields");
  return v;
};

const THRESHOLD_RANGE: Record<string, [number, number, boolean?]> = {
  airReview: [0.5, 1], ppReview: [0, 1], minSample: [1, 1000, true], pValue: [0.0001, 0.5], overrideRateMultiple: [1, 100], psiAlert: [0, 5],
  approvalShiftPp: [0, 1], overrideRateAlert: [0, 1], aaNoticeDays: [1, 365, true],
};

export const ACTION_SCHEMAS: Record<string, Check> = {
  "decision.review": object({ loanId: id, decision: oneOf(["approve", "decline"]), reasons: list(oneOf(Object.keys(REASON_CODES).filter((k) => k.startsWith("R"))), 5, true), justification: opt(prose(2000)), evidence, secondApprover: opt(byRole("lending_manager")) }),
  "proposal.confirm": object({ id, note: opt(prose(1000)) }),
  "proposal.decline": object({ id, reason: prose(1000, 20) }),
  "proposal.withdraw": object({ id, reason: opt(prose(1000)) }),
  "record.correct": object({ eventId: id, field: oneOf(CORRECTABLE_FIELDS), newValue: line(500, 1), reason: prose(1000, 20) }),
  "complaint.create": object({ source: oneOf(COMPLAINT_SOURCES), type: line(120, 1), allegation: prose(4000, 15), loanId: opt(id), investigator: opt(byRole("compliance_officer")), priority: opt(oneOf(["low", "medium", "high", "urgent"])), fromAlert: opt(id) }),
  "complaint.advance": object({ id, investigator: opt(byRole("compliance_officer")), note: opt(prose(1000)), outcome: opt(prose(2000)) }),
  "complaint.finding": object({ id, classification: oneOf(FINDINGS), summary: prose(3000, 20), evidence }),
  "complaint.action": object({ id, action: prose(1000, 10), owner: opt(employee), due: opt(day("2024-01-01", "2035-12-31")) }),
  "complaint.actionStatus": object({ id, actionId: id, status: oneOf(["planned", "in_progress", "completed", "verified"]) }),
  "complaint.note": object({ id, text: prose(2000, 1) }),
  "complaint.draftResponse": object({ id }),
  "complaint.approveResponse": object({ id }),
  "alert.disposition": object({ id, classification: oneOf(FINDINGS), status: opt(oneOf(["open", "under_review", "escalated", "closed"])), note: prose(2000, 20) }),
  "incident.create": object({ type: oneOf(INCIDENT_TYPES), title: line(300, 8), severity: opt(oneOf(SEVERITY)), owner: opt(employee), note: opt(prose(2000)), fromAlert: opt(id), related: opt(list(object({ kind: oneOf(["alert", "loan", "complaint", "system", "vendor", "policy"]), id }), 20)) }),
  "incident.transition": object({ id, to: oneOf(["investigating", "remediating", "verification", "closed"]), note: opt(prose(1000)), rootCause: opt(prose(2000)) }),
  "incident.remediation": object({ id, action: prose(1000, 10), done: opt(bool) }),
  "incident.note": object({ id, text: prose(2000, 1) }),
  "ai.register": object({ name: line(120, 3), vendorId: id, department: oneOf(DEPARTMENTS), purpose: line(500, 3), risk: opt(oneOf(["low", "moderate", "high", "critical"])), modelType: opt(line(200)), approvedUses: opt(prose(2000)), prohibitedUses: opt(prose(2000)), oversight: opt(line(500)), dataAccess: opt(line(500)), explainability: opt(line(500)), retention: opt(line(300)), businessOwner: opt(employee), technicalOwner: opt(employee) }),
  "ai.transition": object({ id, to: oneOf(["draft", "pending_review", "approved", "restricted", "suspended", "retired"]), note: opt(prose(1000)) }),
  "policy.draft": object({ baseVersionId: id, changeSummary: line(500, 10), text: opt(prose(5000)), version: opt(matches(/^\d{1,2}\.\d{1,2}$/, "a version such as 4.1")), rules: opt(object(Object.fromEntries(RULE_KEYS.map((k) => [k, opt((v, path, issues) => (typeof v === "number" ? number(0, 10_000_000)(v, path, issues) : line(200)(v, path, issues)))])))) }),
  "policy.submit": object({ id }),
  "policy.approve": object({ id }),
  "policy.reject": object({ id, note: opt(prose(1000)) }),
  "aa.review": object({ loanId: id, result: oneOf(["confirmed_mismatch", "no_issue", "needs_correction"]), note: prose(2000, 15), evidence, correctiveAction: opt(prose(1000)) }),
  "import.batch": object({ format: oneOf(["csv", "json"]), fileName: opt(line(120)), rows: list(importRow, LIMITS.importRows) }),
  "simulator.run": object({ scenario: oneOf(SCENARIOS), product: opt(oneOf(PRODUCTS.map((p) => p.id))), branch: opt(oneOf(BRANCHES.map((b) => b.id))), weak: opt(bool) }),
  "settings.thresholds": object(Object.fromEntries(Object.keys(DEFAULT_THRESHOLDS).map((k) => [k, opt(number(...(THRESHOLD_RANGE[k] as [number, number, boolean?])))])), true),
  "exam.share": object({ id, shared: bool }),
  "exam.create": object({ name: line(160, 5), items: list(object({ kind: oneOf(["loan"]), id }), 50), note: opt(line(500)) }),
  "report.generated": object({ report: oneOf([...REPORTS.map((r) => r.id), "evidence_package", "reconstruction"]), format: oneOf(["pdf", "csv"]), subject: opt(id), contentHash: opt(matches(/^[0-9a-f]{12,64}$/, "a hash")), filters: opt(object({ product: opt(oneOf(PRODUCTS.map((p) => p.id))), branch: opt(oneOf(BRANCHES.map((b) => b.id))), range: opt(line(10)) })) }),
  "vendor.update": object({ id, docId: id, expires: day("2024-01-01", "2040-12-31") }),
  "integrity.verify": object({}),
};
export const ACTION_TYPES = Object.keys(ACTION_SCHEMAS);

/** Checks a client payload. value holds only recognized, trimmed fields. */
export function validateAction(type: unknown, payload: unknown): { ok: true; value: any } | { ok: false; issues: Issue[] } {
  if (typeof type !== "string" || !Object.hasOwn(ACTION_SCHEMAS, type)) return { ok: false, issues: [{ path: "type", message: "is not a supported action" }] };
  const issues: Issue[] = [];
  const value = ACTION_SCHEMAS[type](payload ?? {}, "", issues);
  return issues.length ? { ok: false, issues: issues.slice(0, 20) } : { ok: true, value };
}

