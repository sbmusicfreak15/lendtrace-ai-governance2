// An application's cohort, age band or sex must not be readable by roles without view_protected, also not indirectly:
// no record they receive may name a group next to the applications it is about. This scans every view, CSV report and
// background document for every such role, over the seeded records and over text people type in recorded actions.
// Needs a local or preview database with the dataset seeded; the recorded actions end with a workspace reset.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
if (!process.env.DATABASE_URL) { console.log("SKIP  group privacy scan (no DATABASE_URL)"); process.exit(0); }
process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
const { createHandler } = await import("../api/data.js"); const D = await import("../server/generated/domain.mjs");
const { makeDataset } = await import("../server/dataset.js"); const { makeActions, resetDemoWorkspaces } = await import("../server/actions.js"); const { compose } = await import("../server/documents/queue.js"); const { ownerClient } = await import("../server/db.js");
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message.slice(0, 1500)]); } }

const dataset = makeDataset({ domain: D });
const GROUP = /\bCohort [ABC]\b|\b(?:Female|Male)\b/; const LOAN = /\b(?:LN|HB)-[A-Z0-9]+-[A-Z0-9]+\b/;
const caller = (tenant, role) => { const h = createHandler({ dataset: () => dataset, limiter: async () => true, session: async () => ({ tenant, role, user: "EMP-X", userName: "Test" }) });
  return async (query) => { let b = ""; const res = { setHeader() {}, end(x) { b = x; } }; await h({ method: "GET", query, headers: {} }, res); return { status: res.statusCode, body: JSON.parse(b) }; }; };
/** The smallest objects that hold both a group name and an application id. Text cells of a CSV row count as one object. */
function pairs(v, path = "") {
  if (typeof v === "string") return v.includes("\n") ? v.split("\n").flatMap((line, i) => (GROUP.test(line) && LOAN.test(line) ? [`${path} line ${i}: ${line.slice(0, 160)}`] : [])) : [];
  if (!v || typeof v !== "object") return [];
  const inner = Object.entries(v).flatMap(([k, x]) => pairs(x, `${path}.${Array.isArray(v) ? "" : k}`));
  if (inner.length || Array.isArray(v)) return inner;
  const text = JSON.stringify(v); return GROUP.test(text) && LOAN.test(text) ? [`${path}: ${text.match(GROUP)[0]} with ${text.match(LOAN)[0]}`] : [];
}
const LOANS = { crfcu: ["LN-DEMO-1005"], hcb: ["HB-2024-100022"] };
async function everything(tenant, role) {
  const call = caller(tenant, role); const { state } = await dataset.state(tenant); const found = []; const read = [];
  // Whole answers and page-wide lists hold unrelated records side by side, so each top-level value is looked at on its own.
  const look = (name, r) => { if (r.status === 200) { read.push(name); for (const [k, v] of Object.entries(r.body)) found.push(...pairs(v, `${name}.${k}`)); } };
  const loans = [...new Set([...LOANS[tenant], ...state.complaints.map((c) => c.loanId), ...state.alerts.filter((a) => a.category === "fair_lending").flatMap((a) => a.loanIds.slice(0, 2))])].filter(Boolean).slice(0, 14);
  const cases = state.complaints.map((c) => c.id); const about = { loan: loans, loanCompare: loans, adverseDetail: loans, complaint: cases, ledgerEvent: ["EV-0000100"] };
  for (const name of Object.keys(D.VIEW_ROUTES).filter((n) => !["report", "examItem"].includes(n))) for (const id of about[name] ?? [""]) look(`${name} ${id}`, await call({ op: "view", name, id }));
  for (const [kind, ids] of [["loan", loans], ["complaint", cases]]) for (const id of ids) look(`examItem ${id}`, await call({ op: "view", name: "examItem", kind, id }));
  for (const q of ["cohort", "finding", "typed"]) for (const name of ["ledgerEvents", "ledgerExport", "search"]) for (const pg of ["0", "1"]) look(`${name} ${q}`, await call({ op: "view", name, q, pg }));
  for (const id of D.REPORTS.map((r) => r.id)) look("report " + id, await call({ op: "view", name: "report", id, format: "csv" }));
  for (const [kind, ids] of [["report", D.REPORTS.map((r) => r.id)], ["evidence_package", cases]]) for (const subject of ids) {
    const { doc } = await compose(dataset, { tenant, role, name: "Test", kind, subject }); if (!doc) continue;
    // A package is about one application, so no line of it may name a group; a report is looked at row by row.
    read.push(`${kind} ${subject}`); found.push(...(kind === "evidence_package" && !D.can(role, "view_protected") ? (GROUP.test(JSON.stringify(doc)) ? [`${kind} ${subject}: ${JSON.stringify(doc).match(GROUP)[0]}`] : []) : pairs(doc.steps, `${kind} ${subject}`)));
  }
  return Object.assign([...new Set(found)], { read });
}
const LIMITED = D.ROLES.map((r) => r.id).filter((r) => !D.can(r, "view_protected"));
const view = async (role, name, q = {}, tenant = "crfcu") => { const r = await caller(tenant, role)({ op: "view", name, ...q }); assert.equal(r.status, 200, `${role} ${name}`); return r.body; };

await t("The scan works: compliance, who may see it, receives such records in pages, the ledger and documents", async () => { const n = await everything("crfcu", "compliance_officer"); for (const x of ["loan ", "ledgerEvents ", "evidence_package "]) assert.ok(n.some((y) => y.startsWith(x)), x); });
for (const tenant of D.DEMO_TENANTS) await t(`${tenant}: no role without loan-level access receives a group name with an application (${LIMITED.length} roles)`, async () => {
  for (const role of LIMITED) { const n = await everything(tenant, role); assert.deepEqual(n.slice(0, 6), [], role); assert.ok(n.read.length >= (role === "external_examiner" ? 2 : 15), role + ": " + n.read.length); }
});
const fair = (await dataset.state("crfcu")).state.alerts.filter((a) => a.category === "fair_lending" && a.loanIds.length);
await t("Fair lending alerts: aggregate roles read the result but not its applications, on the alert or on the application", async () => {
  assert.ok(fair.length >= 2);
  for (const role of ["risk_manager", "executive"]) { const { alerts } = await view(role, "overview"); for (const a of fair) { const x = alerts.find((y) => y.id === a.id); assert.equal(x.title, a.title); assert.deepEqual(x.loanIds, []); assert.equal(x.related, undefined); } }
  for (const role of ["risk_manager", "lending_manager", "underwriter", "system_admin"]) assert.ok(!(await view(role, "loan", { id: fair[0].loanIds[0] })).alerts.some((a) => fair.some((f) => f.id === a.id)), role);
  assert.ok((await view("compliance_officer", "loan", { id: fair[0].loanIds[0] })).alerts.some((a) => a.id === fair[0].id));
});
await t("Ledger search: looking for a group name does not show which applications it was written about", async () => {
  const hits = async (role, q) => (await view(role, "ledgerEvents", { q })).events.filter((e) => e.loanId || e.caseId).length;
  assert.ok((await hits("compliance_officer", "Cohort C")) > 0); for (const role of ["underwriter", "lending_manager", "risk_manager"]) for (const q of ["Cohort C", "cohort c exceeds", "for Coh"]) assert.equal(await hits(role, q), 0, role + q);
});
await t("A record with a masked group still reports its real integrity", async () => {
  const find = async (role) => (await view(role, "ledgerEvents", { q: "override rate for" })).events.find((e) => e.loanId);
  const full = await find("compliance_officer"); const limited = await find("risk_manager"); assert.match(full.summary, /Cohort C/); assert.match(limited.summary, /one monitored group/); assert.equal(limited.id, full.id); assert.equal(limited.ok, true); assert.equal(limited.hash, full.hash);
  assert.equal(D.scopeEvent({ ...full, summary: full.summary + " altered" }, new Set(), "risk_manager").withheld.ok, false, "an altered record is still reported as altered");
});
await t("Text typed in recorded actions is masked the same way, in pages, search, exports and documents", async () => {
  const owner = await ownerClient(); const reset = () => resetDemoWorkspaces({ tenants: ["crfcu"], actor: "test", reason: "group privacy test" });
  const actions = makeActions({ dataset, domain: D }); const session = randomUUID();
  const act = async (role, type, payload) => (await actions.record({ tenant: "crfcu", role, user: D.DEMO_USER_FOR_ROLE[role], userName: "Test", isDemo: true, sessionId: session, familyId: session, elevatedUntil: null }, { type, payload, key: randomUUID() })).body.result;
  await reset();
  try {
    const { state } = await dataset.state("crfcu"); const pending = state.loans.find((l) => l.final === "pending").id; const declined = state.loans.find((l) => l.final === "declined").id;
    const note = "Typed by hand: the applicant is in Cohort B, a female aged 62+, unlike the others.";
    await act("underwriter", "decision.review", { loanId: pending, decision: "decline", reasons: ["R01"], justification: note, evidence: [note] });
    const second = D.empById(D.DEMO_USER_FOR_ROLE.lending_manager); const waiting = state.loans.find((l) => l.final === "pending" && l.id !== pending && l.amount <= second.approvalLimit).id;
    await act("underwriter", "decision.review", { loanId: waiting, decision: "decline", reasons: ["R01"], justification: note, evidence: [note], secondApprover: second.id });
    const { id: complaint } = await act("compliance_officer", "complaint.create", { source: "Internal audit", type: "Typed", allegation: note, loanId: declined });
    await act("compliance_officer", "complaint.finding", { id: complaint, classification: "requires_investigation", summary: note, evidence: [note] }); await act("compliance_officer", "complaint.note", { id: complaint, text: note });
    await act("compliance_officer", "aa.review", { loanId: declined, result: "no_issue", note });
    await act("compliance_officer", "alert.disposition", { id: fair[0].id, classification: "requires_investigation", note: `Typed: ${declined} is the Cohort C example to look at first.` });
    const { id: incident } = await act("risk_manager", "incident.create", { type: "Missing human review", title: `Typed: Cohort C applicant ${declined} complained`, note, related: [{ kind: "loan", id: declined }] });
    await act("compliance_officer", "exam.create", { name: `Typed: Cohort C and ${declined}`, items: [{ kind: "loan", id: declined }], note });
    LOANS.crfcu.push(pending, declined, waiting);
    const co = await everything("crfcu", "compliance_officer"); assert.ok(co.filter((x) => /typed|loan |complaint /i.test(x)).length > 3, "compliance reads it"); assert.match(JSON.stringify(await view("compliance_officer", "complaint", { id: complaint })), /Cohort B/);
    for (const role of LIMITED) assert.deepEqual((await everything("crfcu", role)).slice(0, 6), [], role);
    const own = await view("underwriter", "loan", { id: pending }); assert.match(JSON.stringify(own), /one monitored group/); assert.doesNotMatch(JSON.stringify(own), /Cohort [ABC]|\bfemale\b|62\+/i); assert.ok(own.events.filter((e) => e.chain === "database").length >= 1 && own.events.every((e) => e.ok));
    const queue = async (role) => (await view(role, "approvals")).open.find((x) => x.loanId === waiting); assert.match((await queue("compliance_officer")).justification, /Cohort B/); assert.match((await queue("lending_manager")).justification, /one monitored group/);
    const inc = (await view("lending_manager", "incidents")).incidents.find((i) => i.id === incident); assert.match(inc.title, /one monitored group/);
    for (const role of ["risk_manager", "underwriter"]) assert.equal((await view(role, "ledgerEvents", { q: "Cohort B" })).total, 0, role);
  } finally { await reset(); await owner.end(); }
});
await t("Reports for aggregate-only roles leave out selections that could single out an applicant", async () => {
  const { state } = await dataset.state("crfcu"); const l = state.loans.find((x) => x.final === "declined"); const one = { product: l.product, branch: l.branch, from: String(l.appAt), to: String(l.appAt) };
  const report = async (role, params) => (await compose(dataset, { tenant: "crfcu", role, name: "Test", kind: "report", subject: "fair_lending", params })).doc.steps;
  assert.match(JSON.stringify(await report("risk_manager", one)), /Not shown:/); assert.equal((await report("risk_manager", one)).filter((s) => s.k === "table").length, 0);
  assert.ok((await report("risk_manager", {})).some((s) => s.k === "table")); assert.ok((await report("compliance_officer", one)).some((s) => s.k === "table"));
});
let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} group privacy tests passed`);
process.exit(fail ? 1 : 0);
