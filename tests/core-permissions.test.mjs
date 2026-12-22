// Who may see and do what, checked for every role against every page, view, report, recorded action and other
// browser-facing operation. The expected answers below are written out by hand from the permission matrix, not computed from it, so a
// change to the matrix or to a check shows up here. The first part needs no database; the second repeats the table
// over HTTP with real sessions, and tries to change the role and institution from the browser.
import assert from "node:assert/strict";
import { Browser, startApp } from "./helpers/app.mjs";

process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789";
process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
const D = await import("../server/generated/domain.mjs");
const { createHandler } = await import("../api/data.js");
const { createHandler: createActions } = await import("../api/actions.js");
const { permissionProblem } = await import("../server/session.js");
const { compose, documentAccess } = await import("../server/documents/queue.js");

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.stack?.split("\n").slice(0, 3).join(" | ") ?? e.message]); } }

// ---------------------------------------------------------------- the expected table ("x" = allowed)
const ROLES = ["compliance_officer", "executive", "risk_manager", "lending_manager", "underwriter", "internal_auditor", "system_admin", "external_examiner"];
//                    comp exec risk lend undw audt admn exam
const VIEWS = {
  overview:          "x    x    x    x    x    x    x    -",
  loans:             "x    x    x    x    x    x    x    -",
  loansCsv:          "x    x    x    x    -    x    x    -",
  loan:              "x    -    x    x    x    x    x    -",
  loanCompare:       "x    -    x    x    x    x    x    -",
  ledgerEvents:      "x    -    x    x    x    x    x    -",
  ledgerEvent:       "x    -    x    x    x    x    x    -",
  ledgerExport:      "x    -    x    x    -    x    x    -",
  coverage:          "x    -    x    x    x    x    x    -",
  verify:            "x    -    x    -    -    x    x    -",
  approvals:         "x    -    x    x    x    x    x    -",
  oversight:         "x    x    x    x    x    x    x    -",
  fairness:          "x    x    x    -    -    x    -    -",
  adverse:           "x    x    x    x    x    x    x    -",
  modelRisk:         "x    x    x    x    x    x    x    -",
  sandbox:           "x    x    x    x    x    x    x    -",
  shell:             "x    x    x    x    x    x    x    x", // examiner: the empty page frame
  search:            "x    x    x    x    x    x    x    -",
  complaints:        "x    x    x    -    -    x    -    -",
  complaint:         "x    x    x    -    -    x    -    -",
  incidents:         "x    x    x    x    x    x    x    -",
  inventory:         "x    x    x    x    x    x    x    -",
  vendors:           "x    x    x    x    x    x    x    -",
  policies:          "x    x    x    x    x    x    x    -",
  adverseDetail:     "x    -    x    x    x    x    x    -",
  reportHistory:     "x    x    x    x    x    x    x    -",
  readiness:         "x    x    x    x    x    x    x    -",
  examRoom:          "x    x    x    x    x    x    x    x", // examiner: shared packages only
  examItem:          "x    -    x    x    x    x    x    x", // a shared application
  integrations:      "x    -    x    x    x    x    x    -",
  integrity:         "x    -    x    x    x    x    x    -",
  admin:             "x    -    -    -    -    x    x    -",
  tamperDemo:        "-    -    -    -    -    -    x    -",
};
// Recording an action (POST /api/actions). Refused here means refused for the role, before anything else is looked at.
const ACTIONS = {
  "decision.review":            "-    -    -    x    x    -    -    -",
  "proposal.confirm":           "-    -    -    x    -    -    -    -", // and only the approver named in the proposal
  "proposal.decline":           "-    -    -    x    -    -    -    -",
  "proposal.withdraw":          "-    -    -    x    x    -    -    -", // and only the person who proposed it
  "record.correct":             "x    -    x    -    -    -    -    -",
  "complaint.create":           "x    -    -    -    -    -    -    -",
  "complaint.advance":          "x    -    -    -    -    -    -    -",
  "complaint.finding":          "x    -    -    -    -    -    -    -",
  "complaint.action":           "x    -    -    -    -    -    -    -",
  "complaint.actionStatus":     "x    -    -    -    -    -    -    -",
  "complaint.note":             "x    -    -    -    -    -    -    -",
  "complaint.draftResponse":    "x    -    -    -    -    -    -    -",
  "complaint.approveResponse":  "x    -    -    -    -    -    -    -",
  "alert.disposition":          "x    -    x    -    -    -    -    -",
  "incident.create":            "x    -    x    -    -    -    -    -",
  "incident.transition":        "x    -    x    -    -    -    -    -",
  "incident.remediation":       "x    -    x    -    -    -    -    -",
  "incident.note":              "x    -    x    -    -    -    -    -",
  "ai.register":                "-    -    x    -    -    -    x    -",
  "ai.transition":              "-    x    x    -    -    -    x    -", // to "pending_review"; approving is checked below
  "policy.draft":               "x    -    x    x    -    -    -    -",
  "policy.submit":              "x    -    x    x    -    -    -    -",
  "policy.approve":             "x    x    x    -    -    -    -    -",
  "policy.reject":              "x    x    x    -    -    -    -    -",
  "aa.review":                  "x    -    -    -    -    -    -    -",
  "import.batch":               "-    -    -    -    -    -    x    -",
  "simulator.run":              "x    -    x    -    -    -    x    -",
  "settings.thresholds":        "-    -    x    -    -    -    x    -", // and only with administrator access, checked below
  "exam.share":                 "x    -    -    -    -    -    -    -",
  "exam.create":                "x    -    -    -    -    -    -    -",
  "report.generated":           "x    x    x    x    -    x    x    -",
  "vendor.update":              "-    -    x    -    -    -    x    -",
  "integrity.verify":           "x    -    x    -    -    x    x    -",
};
const APPROVE_SYSTEM =         "-    x    x    -    -    -    -    -";
const REPORTS = {
  executive:         "x    x    x    x    -    x    x    -",
  board:             "x    x    x    x    -    x    x    -",
  fair_lending:      "x    x    x    -    -    x    -    x", // examiner: in the package shared with them
  overrides:         "x    x    x    x    -    x    x    -",
  inventory:         "x    x    x    x    -    x    x    -",
  model:             "x    x    x    x    -    x    x    -",
  exceptions:        "x    x    x    x    -    x    x    -",
  complaints:        "x    x    x    -    -    x    -    -",
  incidents:         "x    x    x    x    -    x    x    -",
  vendors:           "x    x    x    x    -    x    x    -",
  integrity:         "x    -    x    x    -    x    x    x", // examiner: in the package shared with them
  exam:              "x    x    x    x    -    x    x    -",
};
const PAGES = {
  "/app/loans":          "x    x    x    x    x    x    x    -",
  "/app/ledger":         "x    -    x    x    x    x    x    -",
  "/app/approvals":      "x    -    x    x    x    x    x    -",
  "/app/oversight":      "x    x    x    x    x    x    x    -",
  "/app/adverse-action": "x    x    x    x    x    x    x    -",
  "/app/fairness":       "x    x    x    -    -    x    -    -",
  "/app/model-risk":     "x    x    x    x    x    x    x    -",
  "/app/incidents":      "x    x    x    x    x    x    x    -",
  "/app/complaints":     "x    x    x    -    -    x    -    -",
  "/app/inventory":      "x    x    x    x    x    x    x    -",
  "/app/policies":       "x    x    x    x    x    x    x    -",
  "/app/vendors":        "x    x    x    x    x    x    x    -",
  "/app/reports":        "x    x    x    x    x    x    x    x",
  "/app/integrations":   "x    -    x    x    x    x    x    -",
  "/app/admin":          "x    -    -    -    -    x    x    -",
};
// Browser-facing operations outside /api/data, called without administrator access.
const OPERATIONS = {
  "GET sessions (own)":         "x    x    x    x    x    x    x    x",
  "GET sessions (institution)": "x    -    -    -    -    x    x    -",
  "GET audit":                  "x    -    -    -    -    x    x    -",
  "GET ops overview":           "x    -    -    -    -    x    x    -",
  "GET signin-activity":        "x    -    -    -    -    x    x    -",
  "GET access (reviews)":       "x    -    -    -    -    x    x    -",
  "POST document (evidence)":   "x    -    x    -    -    x    -    -",
  "POST elevate":               "x    -    x    -    -    -    x    -",
  "GET connector":              "x    -    x    x    x    x    x    -",
  "POST mock-send":             "x    -    x    -    -    -    x    -",
  "GET evidence package":       "x    -    -    -    -    x    -    -", // the raw ledger with recorded actions: only who may read all of it
  "POST ingest (sample)":       "-    -    -    -    -    -    x    -",
};
// Access administration, by roles that have asked for administrator access where they can. Without it, all are refused.
const ELEVATED_OPERATIONS = {
  "access-review-start":        "x    -    -    -    -    -    x    -",
  "access-review-decide":       "x    -    -    -    -    -    x    -",
  "access-change":              "x    -    -    -    -    -    x    -",
  "GET api-keys":               "-    -    -    -    -    -    x    -", // demo sessions get an empty list
};
// API keys give real access, so even an elevated demo administrator cannot change them: tests/key-admin-sessions.test.mjs
// covers real sessions. Every other role is refused for lack of the permission.
const KEY_CHANGES = { "api-key-create": { role: "reader", label: "x" }, "api-key-rotate": { keyId: "00000000-0000-0000-0000-000000000000" }, "api-key-revoke": { keyId: "00000000-0000-0000-0000-000000000000" } };
// Passkey people, by real (not demo) people with administrator access where they can have it. Demo people get none of these.
const PASSKEY_OPERATIONS = {
  "GET passkeys (own)":         "x    x    x    x    x    x    x    x",
  "GET passkey-people":         "x    -    -    -    -    x    x    -",
  "passkey-invite":             "-    -    -    -    -    -    x    -",
  "passkey-confirm":            "x    -    -    -    -    -    x    -",
  "passkey-invite-cancel":      "x    -    -    -    -    -    x    -", // the second person can decline
};
const cells = (table) => Object.entries(table).flatMap(([name, line]) => line.trim().split(/\s+/).map((c, i) => ({ name, role: ROLES[i], ok: c === "x" })));
const same = (table, actual) => { const wrong = cells(table).filter((c) => actual(c) !== c.ok).map((c) => `${c.name} as ${c.role}: expected ${c.ok ? "allowed" : "refused"}`); assert.deepEqual(wrong, []); };

// ================================================================ part 1: no database
const base = D.buildBase("crfcu");
const noMon = base.loans.map(({ mon: _m, ...l }) => l);
const state = D.stateFromBase({ ...base, loans: noMon }); D.refreshIntegrations(state);
const mon = new Map(base.loans.map((l) => [l.id, l.mon]));
const fake = {
  state: async () => ({ state, base: state, meta: {}, epoch: 1, seq: 0, startedAt: null }), monitoring: async () => mon,
  eventsForLoan: async (_t, id) => base.events.filter((e) => e.loanId === id), eventsForCase: async (_t, id) => base.events.filter((e) => e.caseId === id),
  event: async (_t, id) => { const e = base.events.find((x) => x.id === id); return e && { event: e, related: base.events.filter((x) => e.loanId && x.loanId === e.loanId && x.id !== id).slice(0, 20) }; },
  ledgerQuery: async () => ({ total: base.events.length, events: base.events.filter((e) => e.caseId || e.riskFlags?.length).slice(-400) }), ledgerHead: async () => ({ count: 1, headHash: "0", actions: { count: 0, headSeq: 0, headHash: "0" } }),
  verification: async () => ({ checked: 1, failures: [] }), databaseVerification: async () => ({ checked: 0, ok: true }),
};
async function call(role, query) {
  const h = createHandler({ dataset: () => fake, limiter: async () => true, session: async () => ({ tenant: "crfcu", role, user: "EMP-X", userName: "Test" }) });
  let status = 0; let raw = "";
  await h({ method: "GET", query, headers: {} }, { set statusCode(v) { status = v; }, get statusCode() { return status; }, setHeader() {}, end(b) { raw = b; } });
  return { status, raw, body: JSON.parse(raw) };
}
const LOAN = "LN-DEMO-1001"; const EVENT = base.events[0].id; const CASE = "CMP-2026-0001"; // both in the package shared with the examiner
const viewQuery = (name) => ({ op: "view", name, kind: "loan", q: "alleged", id: name === "ledgerEvent" ? EVENT : name === "complaint" ? CASE : LOAN });
/** A report or evidence package as the document queue makes it, before it is drawn. */
const document = async (role, kind, subject) => { const { denied, doc } = await compose(fake, { tenant: "crfcu", role, name: "Test", kind, subject }); return denied ? null : JSON.stringify(doc); };
/** Everything a role can get out of the data endpoint, as text. */
const outputs = new Map();
const everything = (role) => { if (!outputs.has(role)) outputs.set(role, collect(role)); return outputs.get(role); }; // computed once per role
const collect = async (role) => { const out = {}; for (const name of Object.keys(VIEWS)) { const x = await call(role, viewQuery(name)); if (x.status === 200) out[name] = x.raw; } for (const id of Object.keys(REPORTS)) { const x = await call(role, { op: "view", name: "report", id, format: "csv" }); if (x.status === 200) out[`report ${id} csv`] = x.raw; const d = await document(role, "report", id); if (d) out[`report ${id} pdf`] = d; } const e = await document(role, "evidence_package", CASE); if (e) out["evidence package"] = e; return out; };
const leaks = (texts, re) => Object.entries(texts).filter(([, x]) => re.test(x)).map(([k, x]) => `${k}: ${x.match(re)[0]}`);
const withoutPerm = (table) => cells({ x: table }).filter((c) => !c.ok && c.role !== "external_examiner").map((c) => c.role);

await t("The tables name every view, report, action and role", () => {
  assert.deepEqual(Object.keys(VIEWS).sort(), Object.keys(D.VIEW_ROUTES).filter((v) => v !== "report").sort()); assert.deepEqual(Object.keys(REPORTS).sort(), D.REPORTS.map((x) => x.id).sort());
  assert.deepEqual(Object.keys(ACTIONS).sort(), [...D.ACTION_TYPES].sort()); assert.equal(Object.keys(ACTIONS).length, 33);
  assert.deepEqual([...ROLES].sort(), D.ROLES.map((r) => r.id).sort());
});
await t(`Pages: every role against every page (${cells(PAGES).length} cells)`, () => same(PAGES, (c) => D.routeAccess(c.role, c.name) === null));
await t(`Views: every role against every view, through the API handler (${cells(VIEWS).length} cells)`, async () => {
  const got = new Map(); for (const c of cells(VIEWS)) got.set(c.name + c.role, (await call(c.role, viewQuery(c.name))).status);
  assert.ok([...got.values()].every((x) => x === 200 || x === 403), JSON.stringify([...got].filter(([, v]) => v !== 200 && v !== 403))); same(VIEWS, (c) => got.get(c.name + c.role) === 200);
});
await t(`Reports: every role against every report (${cells(REPORTS).length} cells)`, async () => {
  const got = new Map(); for (const c of cells(REPORTS)) got.set(c.name + c.role, (await call(c.role, { op: "view", name: "report", id: c.name, format: "csv" })).status);
  const tables = Object.fromEntries(Object.entries(REPORTS).map(([k, v]) => [k, v.trim().slice(0, -1) + "-"])); same(tables, (c) => got.get(c.name + c.role) === 200); // as a table: never for examiners
  const made = new Map(); for (const c of cells(REPORTS)) made.set(c.name + c.role, (await document(c.role, "report", c.name)) !== null); same(REPORTS, (c) => made.get(c.name + c.role));
  for (const role of ROLES) { assert.equal((await call(role, { op: "view", name: "report", id: "constructor", format: "csv" })).status, 403); assert.equal(await document(role, "report", "constructor"), null); assert.ok([400, 403].includes((await call(role, { op: "view", name: "report", id: "board" })).status), "PDFs only through the document queue"); }
  for (const id of Object.keys(REPORTS)) assert.equal((await call("external_examiner", { op: "view", name: "report", id, format: "csv" })).status, 403, id + " as a table");
});
await t(`Documents: the same answers for reports prepared in the background (${cells(REPORTS).length} cells), and evidence packages`, async () => {
  same(REPORTS, (c) => documentAccess(c.role, "report", c.name, state.examPackages) === null);
  same({ x: OPERATIONS["POST document (evidence)"] }, (c) => documentAccess(c.role, "evidence_package", "CMP-2026-0001") === null); assert.ok(documentAccess("system_admin", "zip", "x"));
});
async function send(role, body, elevated = true) {
  const session = { tenant: "crfcu", role, user: D.DEMO_USER_FOR_ROLE[role], userName: "Test", isDemo: true, sessionId: "s", familyId: "f", elevatedUntil: elevated ? new Date(Date.now() + 60_000).toISOString() : null };
  const h = createActions({ dataset: () => ({ state: async () => { throw new Error("not reached in these tests"); } }), limiter: async () => true, session: async () => session });
  let status = 0; let raw = ""; await h({ method: "POST", headers: { "content-type": "application/json", host: "localhost", origin: "http://localhost", "x-lt-request": "1" }, rawBody: Buffer.from(JSON.stringify({ key: crypto.randomUUID(), ...body })) },
    { set statusCode(v) { status = v; }, get statusCode() { return status; }, setHeader() {}, end(b) { raw = b; } });
  return { status, body: JSON.parse(raw) };
}
// An unknown field makes every payload invalid, so an allowed role gets 400 and nothing is recorded; a refused role gets 403 first.
const probe = (type, to = "pending_review") => ({ type, payload: { nope: 1, ...(type === "ai.transition" ? { to } : {}) } });
await t(`Actions: every role against every action, through the API handler (${cells(ACTIONS).length} cells)`, async () => {
  const got = new Map(); for (const c of cells(ACTIONS)) got.set(c.name + c.role, (await send(c.role, probe(c.name))).status);
  assert.ok([...got.values()].every((x) => x === 400 || x === 403), JSON.stringify([...got].filter(([, v]) => v !== 400 && v !== 403))); same(ACTIONS, (c) => got.get(c.name + c.role) === 400);
  for (const to of ["approved", "restricted", "suspended", "retired"]) { const ap = new Map(); for (const role of ROLES) ap.set(role, (await send(role, probe("ai.transition", to))).status); same({ [to]: APPROVE_SYSTEM }, (c) => ap.get(c.role) === 400); }
  for (const role of ROLES) for (const type of ["admin.tamper", "constructor", "nope"]) assert.ok([400, 403].includes((await send(role, { type, payload: {} })).status));
});
await t("Unknown views and operations, and the retired record downloads, are refused for every role", async () => {
  for (const role of ROLES) for (const q of [{ op: "view", name: "nope" }, { op: "view", name: "__proto__" }, { op: "view", name: "constructor" }, { op: "snapshot", part: "core" }, { op: "snapshot", part: "monitoring" }, { op: "x" }, {}]) assert.ok([400, 403].includes((await call(role, q)).status), role + JSON.stringify(q));
});
await t("Administrative permissions need the role and active administrator access", () => {
  const soon = new Date(Date.now() + 60_000).toISOString(); const past = new Date(Date.now() - 1000).toISOString();
  const allowed = { manage_sessions: ["system_admin"], manage_connector: ["system_admin"], manage_api_keys: ["system_admin"], manage_settings: ["risk_manager", "system_admin"], review_access: ["compliance_officer", "system_admin"], manage_passkeys: ["system_admin"] };
  assert.deepEqual([...D.ELEVATED_PERMS].sort(), Object.keys(allowed).sort());
  for (const [perm, who] of Object.entries(allowed)) for (const role of ROLES) {
    const code = (elevatedUntil) => permissionProblem({ role, elevatedUntil }, perm)?.code ?? "ok";
    if (who.includes(role)) assert.deepEqual([code(null), code(past), code(soon)], ["elevation_required", "elevation_required", "ok"], role + perm); else assert.deepEqual([code(null), code(soon)], ["forbidden", "forbidden"], role + perm);
  }
  assert.equal(permissionProblem({ role: "system_admin", elevatedUntil: soon }, "no_such_permission").code, "forbidden"); assert.equal(permissionProblem(null, "view_app").code, "forbidden");
});

await t("Monitoring data: loan-level values reach only compliance and audit, in any view or report", async () => {
  for (const role of ROLES) { const found = leaks(await everything(role), /"mon":\{|"ageBand":"(Under|40|62)|monitoring_cohort/); assert.equal(found.length > 0, ["compliance_officer", "internal_auditor"].includes(role), role + ": " + found.join()); }
});
await t("Executive: borrower credit data, free text and ledger content are withheld everywhere; dashboards still add up", async () => {
  const all = await everything("executive"); const texts = Object.values(all).join("\n");
  assert.deepEqual(leaks(all, /BR-\d/), [], "borrower references");
  const credit = { ...all, readiness: all.readiness.replace(/"weight":\d+,"score":/g, '"weight":0,"met":') }; // a readiness criterion has its own score
  assert.deepEqual(leaks(credit, /"(score|dti|income)":\d/), [], "credit values"); assert.ok(leaks(await everything("compliance_officer"), /"(score|dti|income)":\d/).length > 3, "the check finds them where they belong");
  const notes = base.overrides.map((o) => o.justification).filter((x) => x && x.length > 25); assert.deepEqual(notes.filter((x) => texts.includes(x)), [], "override justifications");
  const exc = base.loans.map((l) => l.exception?.note).filter((x) => x && x.length > 12); assert.ok(exc.length > 5); assert.deepEqual([...new Set(exc)].filter((x) => texts.includes(x)), [], "exception notes");
  const scores = async (role) => { const [head, ...rows] = (await call(role, { op: "view", name: "loansCsv" })).body.csv.split("\n"); const col = head.split(",").indexOf("score"); return rows.slice(0, 200).map((r) => r.split(",")[col]); };
  const hidden = await scores("executive"); assert.equal(hidden.length, 200); assert.ok(hidden.every((x) => x === ""), "CSV score column is blank"); assert.ok((await scores("compliance_officer")).every((x) => /^\d{3}$/.test(x)), "and filled for a role that may see it");
  for (const role of ROLES.slice(0, 7)) { const s = D.scopeState(state, role); assert.deepEqual(D.overviewView(s, {}).kpi, D.overviewView(state, {}).kpi, role); assert.deepEqual(D.readinessView(s).crit, D.readinessView(state).crit, role); assert.deepEqual(D.adverseView(s, { all: "1" }).counts, D.adverseView(state, { all: "1" }).counts, role); }
});
await t("Complaints: content reaches only roles with complaint access, in any view, report or ledger record", async () => {
  const secrets = base.complaints.flatMap((c) => [c.allegation, ...c.findings.map((f) => f.summary), ...c.notes.map((n) => n.text)]).filter((x) => x && x.length > 20); assert.ok(secrets.length > 20);
  for (const role of withoutPerm(PAGES["/app/complaints"])) { const all = await everything(role); for (const [k, x] of Object.entries(all)) assert.deepEqual(secrets.filter((y) => x.includes(JSON.stringify(y).slice(1, -1))), [], `${role} ${k}`); assert.deepEqual((await call(role, viewQuery("loan"))).body.complaints, []); }
  const co = await everything("compliance_officer"); assert.ok(secrets.some((y) => Object.values(co).some((x) => x.includes(JSON.stringify(y).slice(1, -1)))));
});
await t("Fair lending signals: cohort results reach only roles with fair lending access, in any view, report or ledger record", async () => {
  for (const role of withoutPerm(VIEWS.fairness)) { const all = await everything(role); assert.deepEqual(leaks(all, /Cohort [ABC]|by cohort, auto/), [], role); const ev = await call(role, { op: "view", name: "ledgerEvent", id: base.events.find((e) => /Cohort C/.test(e.summary)).id }); assert.equal(ev.status, 200); assert.ok(!/Cohort/.test(ev.raw)); assert.equal((await call(role, viewQuery("overview"))).body.alerts.length, base.alerts.length); }
  assert.ok(leaks(await everything("risk_manager"), /Cohort [ABC]/).length > 0);
});
await t("External examiner: receives the shared package and nothing else", async () => {
  const all = await everything("external_examiner"); assert.deepEqual(Object.keys(all).sort(), ["examItem", "examRoom", "report fair_lending pdf", "report integrity pdf", "shell"]);
  const room = JSON.parse(all.examRoom); assert.deepEqual(room.packages.map((p) => p.id), ["EXP-0001"]); const shell = JSON.parse(all.shell); assert.deepEqual([shell.openAlerts, shell.alerts, shell.openComplaints, shell.tourComplaint], [0, [], null, null]);
  const item = async (kind, id) => call("external_examiner", { op: "view", name: "examItem", kind, id });
  for (const it of room.packages[0].items.filter((x) => x.kind !== "report")) { const x = await item(it.kind, it.id); assert.equal(x.status, 200, it.id); const others = [...x.raw.matchAll(/LN-[A-Z0-9-]*[A-Z0-9]/g)].map((m) => m[0]).filter((id) => id !== LOAN); assert.deepEqual(others, [], "no other application is mentioned"); assert.ok(!/responseDraft|"notes"/.test(x.raw)); }
  for (const [kind, id] of [["loan", "LN-DEMO-1003"], ["loan", "LN-DEMO-1002"], ["complaint", "CMP-2026-0014"], ["system", "AIS-002"], ["policy", "POL-CL-4.0"], ["report", "integrity"], ["loan", CASE], ["constructor", LOAN]]) assert.ok([403, 404].includes((await item(kind, id)).status), kind + id);
});

// ================================================================ part 2: over HTTP with real sessions
if (!process.env.DATABASE_URL) console.log("SKIP  permission tests over HTTP (no DATABASE_URL)");
else {
  const { ownerClient } = await import("../server/db.js"); const owner = await ownerClient();
  const clean = () => owner.query("DELETE FROM lt.rate_limits WHERE bucket ~ '^(auth-|data:|connector:|mock-send:|demo-ingest:|ops:|documents:|act:)'");
  await clean(); const app = await startApp({ LT_DEMO_MODE: "on", LT_ENCOMPASS_MODE: "mock", LT_ENCOMPASS_ENABLED: "true", LT_WEBAUTHN_RP_ID: "localhost", LT_WEBAUTHN_ORIGIN: "http://localhost" });
  const data = (b, q, headers) => b.fetch("/api/data?" + new URLSearchParams(q), { headers });
  const as = {}; for (const role of ROLES) { as[role] = new Browser(app); assert.equal((await as[role].demo(role)).status, 200); }
  try {
    await t("HTTP: signed out, every browser-facing route refuses", async () => {
      const b = new Browser(app);
      for (const p of ["/api/data?op=view&name=overview", "/api/auth?op=sessions", "/api/auth?op=audit", "/api/auth?op=signin-activity", "/api/auth?op=access", "/api/auth?op=api-keys", "/api/ops?op=overview", "/api/ops?op=export", "/api/data?op=documents", "/api/data?op=document-file&id=00000000-0000-0000-0000-000000000000", "/api/connector", "/api/auth?op=passkeys", "/api/auth?op=passkey-people"]) assert.equal((await b.fetch(p)).status, 401, p);
      for (const p of ["/api/actions", "/api/connector", "/api/encompass/mock-send", "/api/ingest", "/api/auth?op=revoke", "/api/auth?op=elevate", "/api/auth?op=end-elevation", "/api/auth?op=access-review-start", "/api/auth?op=access-review-decide", "/api/auth?op=access-review-complete", "/api/auth?op=access-change", "/api/auth?op=signin-reviewed", "/api/auth?op=api-key-create", "/api/auth?op=api-key-rotate", "/api/auth?op=api-key-revoke", "/api/data?op=document", "/api/ops", "/api/auth?op=passkey-add-options", "/api/auth?op=passkey-add", "/api/auth?op=passkey-remove", "/api/auth?op=passkey-invite", "/api/auth?op=passkey-confirm", "/api/auth?op=passkey-invite-cancel"]) assert.equal((await b.fetch(p, { method: "POST", body: {} })).status, 401, p);
      assert.equal((await b.fetch("/api/data?op=view&name=overview&tenant=crfcu&role=compliance_officer", { headers: { "x-lt-role": "compliance_officer" } })).status, 401, "the old header and query unlock nothing");
      assert.equal((await b.fetch("/api/ingest", { method: "POST", body: { events: [{}] }, headers: { "x-lendtrace-role": "system_admin" } })).status, 401);
    });
    await t("HTTP: every role against every view and report", async () => {
      const got = new Map(); const run = async (kind, table, q) => { for (const c of cells(table)) got.set(kind + c.name + c.role, (await data(as[c.role], q(c.name))).status); await clean(); };
      await run("v", VIEWS, viewQuery); const tables = Object.fromEntries(Object.entries(REPORTS).map(([k, v]) => [k, v.trim().slice(0, -1) + "-"])); await run("r", tables, (id) => ({ op: "view", name: "report", id, format: "csv" }));
      assert.ok([...got.values()].every((x) => x === 200 || x === 403), [...got].filter(([, v]) => v !== 200 && v !== 403).join()); same(VIEWS, (c) => got.get("v" + c.name + c.role) === 200); same(tables, (c) => got.get("r" + c.name + c.role) === 200);
    });
    const record = (b, body, opts = {}) => b.fetch("/api/actions", { method: "POST", body: { key: crypto.randomUUID(), ...body }, ...opts });
    await t("HTTP: every role against every action", async () => {
      const got = new Map(); let n = 0; for (const c of cells(ACTIONS)) { if (c.name === "settings.thresholds") continue; if (n++ % 25 === 0) await clean(); got.set(c.name + c.role, (await record(as[c.role], probe(c.name))).status); }
      assert.ok([...got.values()].every((x) => x === 400 || x === 403), JSON.stringify([...got].filter(([, v]) => v !== 400 && v !== 403))); const { "settings.thresholds": _x, ...rest } = ACTIONS; same(rest, (c) => got.get(c.name + c.role) === 400); await clean();
    });
    await t("HTTP: thresholds need administrator access; other roles are refused outright; cross-site and unmarked requests are refused", async () => {
      const th = { type: "settings.thresholds", payload: { minSample: 30 } };
      for (const role of ROLES) assert.equal((await record(as[role], th)).body.error, ["risk_manager", "system_admin"].includes(role) ? "elevation_required" : "forbidden", role);
      const rm = as.risk_manager; await rm.post("elevate", { reason: "Aligning the small-sample threshold" }); const ok = await record(rm, th); assert.equal(ok.status, 201, ok.text); await rm.post("end-elevation"); assert.equal((await record(rm, th)).body.error, "elevation_required");
      const entries = (await as.system_admin.get("audit")).status; assert.equal(entries, 200); assert.equal((await owner.query("SELECT count(*)::int AS n FROM lt.admin_audit WHERE action = 'settings.thresholds' AND outcome = 'allowed' AND target = $1", [ok.body.id])).rows[0].n, 1);
      const note = { type: "integrity.verify", payload: {} }; const co = as.compliance_officer;
      assert.equal((await record(co, note, { headers: { origin: "https://evil.example" } })).status, 403); assert.equal((await record(co, note, { headers: { "x-lt-request": null } })).status, 403); assert.equal((await record(co, note, { headers: { origin: null } })).status, 403);
    });
    await t("HTTP: a package shared by compliance reaches the examiner, nothing else does, and withdrawing it takes it away", async () => {
      await clean(); const co = as.compliance_officer, ex = as.external_examiner; const mine = "LN-DEMO-1002"; const room = async () => (await data(ex, { op: "view", name: "examRoom" })).body.packages.map((p) => p.id); const item = async (id) => (await data(ex, { op: "view", name: "examItem", kind: "loan", id })).status;
      const before = await room(); const made = await record(co, { type: "exam.create", payload: { name: "Permission test package", items: [{ kind: "loan", id: mine }] } }); assert.equal(made.status, 201, made.text); const id = made.body.result.id;
      assert.deepEqual(await room(), before); assert.equal(await item(mine), 403, "created but not shared");
      assert.equal((await record(ex, { type: "exam.share", payload: { id, shared: true } })).status, 403, "examiners cannot share"); assert.equal((await record(co, { type: "exam.share", payload: { id, shared: true } })).status, 201);
      assert.deepEqual((await room()).sort(), [...before, id].sort()); assert.equal(await item(mine), 200); assert.equal(await item("LN-DEMO-1003"), 403); assert.equal((await data(ex, { op: "view", name: "loan", id: mine })).status, 403); assert.equal((await ex.fetch("/api/data?op=document", { method: "POST", body: { kind: "report", subject: "exam" } })).status, 403);
      assert.equal((await record(co, { type: "exam.share", payload: { id, shared: false } })).status, 201); assert.deepEqual(await room(), before); assert.equal(await item(mine), 403);
    });
    await t("HTTP: asking for a report as a document is refused wherever the report is", async () => {
      for (const c of cells(REPORTS).filter((x) => !x.ok)) { await clean(); assert.equal((await as[c.role].fetch("/api/data?op=document", { method: "POST", body: { kind: "report", subject: c.name } })).status, 403, c.name + c.role); }
    });
    await t("HTTP: every role against every other browser-facing operation", async () => {
      const sample = { events: [{ eventId: "T-1", eventType: "human_review", occurredAt: "2026-11-30T19:10:00Z", sourceSystem: "LOS (simulated)", sourceRecordId: "HR-1", actor: "EMP-109", actorRole: "underwriter", department: "Consumer Lending", loanId: LOAN, summary: "test" }] };
      const ops = {
        "GET sessions (own)": (b) => b.get("sessions"), "GET sessions (institution)": (b) => b.get("sessions", "&scope=institution"), "GET audit": (b) => b.get("audit"),
        "POST elevate": async (b) => { const r = await b.post("elevate", { reason: "Table-driven permission test run" }); await b.post("end-elevation"); return r; },
        "GET ops overview": (b) => b.fetch("/api/ops?op=overview"), "GET signin-activity": (b) => b.get("signin-activity"), "GET access (reviews)": (b) => b.get("access"),
        "POST document (evidence)": (b) => b.fetch("/api/data?op=document", { method: "POST", body: { kind: "evidence_package", subject: "CMP-2026-0001" } }),
        "GET connector": (b) => b.fetch("/api/connector"), "GET evidence package": async (b) => { const r = await b.fetch("/api/ops?op=evidence-package"); return r.body?.error === "no_checkpoint" ? { status: 200 } : r; }, "POST mock-send": (b) => b.fetch("/api/encompass/mock-send", { method: "POST", body: { variant: "tampered" } }), "POST ingest (sample)": (b) => b.fetch("/api/ingest", { method: "POST", body: sample }),
      };
      const got = new Map(); for (const c of cells(OPERATIONS)) got.set(c.name + c.role, (await ops[c.name](as[c.role])).status);
      assert.ok([...got.values()].every((x) => [200, 202, 403].includes(x)), JSON.stringify([...got].filter(([, v]) => ![200, 202, 403].includes(v)))); same(OPERATIONS, (c) => got.get(c.name + c.role) < 300);
    });
    await t("HTTP: access administration for every role, before and after asking for administrator access", async () => {
      const got = new Map(); const note = "Permission table test";
      for (const role of ROLES) {
        const b = new Browser(app); await b.demo(role); const run = async (tag) => {
          const start = await b.post("access-review-start"); got.set(tag + "access-review-start" + role, start);
          const review = start.status === 200 ? (await b.get("access-review", "&id=" + start.body.id)).body.review : null; const entry = review?.entries.find((e) => e.user === "EMP-103");
          got.set(tag + "access-review-decide" + role, await b.post("access-review-decide", { reviewId: review?.id ?? "00000000-0000-0000-0000-000000000000", entryId: entry?.entryId ?? 1, decision: "confirmed", note }));
          got.set(tag + "access-change" + role, await b.post("access-change", { user: "EMP-104", action: "remove", note }));
          got.set(tag + "GET api-keys" + role, await b.get("api-keys")); for (const [op, body] of Object.entries(KEY_CHANGES)) { const r = await b.post(op, body); assert.equal(r.status, 403, op + role); assert.equal(r.body.error, role !== "system_admin" ? "forbidden" : tag === "before " ? "elevation_required" : "demo_restricted", tag + op + role); }
        };
        await run("before "); await b.post("elevate", { reason: "Table-driven permission test run" }); await run("after "); await clean();
      }
      for (const c of cells(ELEVATED_OPERATIONS)) assert.equal(got.get("before " + c.name + c.role).body.error, c.ok ? "elevation_required" : "forbidden", c.name + c.role);
      same(ELEVATED_OPERATIONS, (c) => got.get("after " + c.name + c.role).status === 200); for (const c of cells(ELEVATED_OPERATIONS)) if (!c.ok) assert.equal(got.get("after " + c.name + c.role).status, 403);
    });
    await t("HTTP: passkey administration for every role, with real people, before and after administrator access; never for demo people", async () => {
      const S = await import("../server/session.js"); const { randomBytes, randomUUID } = await import("node:crypto"); const tenant = "st_perm_" + randomUUID().slice(0, 8); await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'permission test')", [tenant]);
      const id = () => "PK-" + randomBytes(10).toString("hex").toUpperCase(); const real = async (role) => { const b = new Browser(app); const { token } = await S.createSession({ tenant, role, user: id(), userName: "Test " + role, isDemo: false, authMethod: "passkey", strongMfa: true }); b.jar.set("lt_session_dev", token); return b; };
      const inviter = await real("system_admin"); await inviter.post("elevate", { reason: "Table-driven permission test run" }); const waiting = async () => { const r = await inviter.post("passkey-invite", { name: "Waiting Person", role: "executive" }); assert.equal(r.status, 200, r.text); return r.body.invitation.invitationId; };
      const ops = { "GET passkeys (own)": (b) => b.get("passkeys"), "GET passkey-people": (b) => b.get("passkey-people"), "passkey-invite": (b) => b.post("passkey-invite", { name: "Table Person", role: "underwriter" }),
        "passkey-confirm": async (b) => b.post("passkey-confirm", { invitationId: await waiting() }), "passkey-invite-cancel": async (b) => b.post("passkey-invite-cancel", { invitationId: await waiting() }) };
      const got = new Map(); const demo = [];
      for (const role of ROLES) {
        const b = await real(role); const d = new Browser(app); await d.demo(role);
        for (const op of Object.keys(ops)) if (!op.startsWith("GET")) got.set("before " + op + role, (await ops[op](b)).body.error);
        await b.post("elevate", { reason: "Table-driven permission test run" }); await d.post("elevate", { reason: "Table-driven permission test run" });
        for (const op of Object.keys(ops)) { got.set(op + role, (await ops[op](b)).status); const r = await ops[op](d); if (r.status !== 403) demo.push(`${op} as ${role}: ${r.status}`); } await clean();
      }
      assert.deepEqual(demo, []); assert.ok([...got].every(([k, v]) => k.startsWith("before ") || v === 200 || v === 403), JSON.stringify([...got])); same(PASSKEY_OPERATIONS, (c) => got.get(c.name + c.role) === 200);
      for (const c of cells(PASSKEY_OPERATIONS)) if (!c.name.startsWith("GET")) assert.equal(got.get("before " + c.name + c.role), c.ok ? "elevation_required" : "forbidden", c.name + c.role);
    });
    await t("HTTP: log export, dead-letter actions and jobs accept API keys only, whatever the session", async () => {
      for (const role of ROLES) { const b = as[role]; for (const [path, method] of [["/api/ops?op=export", "GET"], ["/api/ops", "POST"], ["/api/jobs/worker", "GET"], ["/api/jobs/reconcile", "POST"]]) assert.equal((await b.fetch(path, { method, body: method === "POST" ? {} : undefined })).status, 401, role + path); await clean(); }
    });
    await t("HTTP: naming another role or institution in headers, query, cookies or body changes nothing", async () => {
      const uw = as.underwriter; const plain = (await data(uw, { op: "view", name: "inventory" })).body; const headers = { "x-lt-role": "compliance_officer", "x-lendtrace-role": "system_admin", "x-lt-tenant": "hcb", "x-role": "system_admin" };
      const forged = { op: "view", name: "inventory", tenant: "hcb", role: "compliance_officer" }; const { requestId: _a, ...x } = (await data(uw, forged, headers)).body; const { requestId: _b, ...y } = plain; assert.deepEqual(x, y);
      assert.equal(x.tenant, "crfcu"); assert.equal(x.role, "underwriter");
      for (const name of ["fairness", "verify", "ledgerExport"]) assert.equal((await data(uw, { op: "view", name, tenant: "crfcu", role: "compliance_officer" }, headers)).status, 403, name);
      assert.ok(!/"mon":/.test((await data(uw, { op: "view", name: "loan", id: LOAN, role: "compliance_officer" }, headers)).text));
      const b = new Browser(app); b.jar.set("lt_session_dev", "underwriter"); b.jar.set("role", "system_admin"); assert.equal((await data(b, { op: "view", name: "overview" })).status, 401);
      assert.equal((await as.executive.post("elevate", { reason: "Please make me an administrator now", role: "system_admin" })).status, 403);
    });
    await t("HTTP: each institution's session reads only its own applications", async () => {
      const ids = async (tenant) => { const b = new Browser(app); await b.demo("compliance_officer", tenant); const r = await data(b, { op: "view", name: "loans", tenant: tenant === "hcb" ? "crfcu" : "hcb" }); assert.equal(r.body.tenant, tenant); return r.body.total; };
      // Recorded simulator runs may have added applications to the shared workspaces.
      const n = async (tenant) => (await owner.query("SELECT (SELECT count(*) FROM lt.ds_applications WHERE tenant_id = $1)::int AS n", [tenant])).rows[0].n; assert.equal(await n("hcb"), 903); assert.equal(await n("crfcu"), 5018);
      const [h, c] = [await ids("hcb"), await ids("crfcu")]; assert.ok(h >= 903 && h < 2000, String(h)); assert.ok(c >= 5018, String(c));
    });
    await t("HTTP: the kill switch needs administrator access, refuses demo sessions and cross-site calls, and records refusals", async () => {
      const post = (b, body = { enabled: false }, headers) => b.fetch("/api/connector", { method: "POST", body, headers }); const admin = as.system_admin;
      assert.equal((await post(as.risk_manager)).body.error, "forbidden"); assert.equal((await post(admin)).body.error, "elevation_required"); assert.equal((await post(admin, undefined, { origin: "https://evil.example" })).status, 403);
      await admin.post("elevate", { reason: "Checking the demo kill switch rule" }); assert.equal((await post(admin)).body.error, "demo_restricted"); await admin.post("end-elevation");
      assert.ok((await admin.get("audit")).body.entries.some((e) => e.action === "connector.switch" && e.outcome === "refused"));
      assert.equal((await owner.query("SELECT lt.connector_enabled('crfcu') AS on")).rows[0].on, true);
    });
    await t("HTTP: the mock connector belongs to one institution", async () => { const b = new Browser(app); await b.demo("system_admin", "hcb"); const r = await b.fetch("/api/encompass/mock-send", { method: "POST", body: {} }); assert.equal(r.status, 409); assert.equal(r.body.error, "no_mock_instance"); });
    await t("HTTP: with demo mode off, demo sessions stop working and no new ones start", async () => {
      const off = await startApp({ LT_DEMO_MODE: "off", LT_ENCOMPASS_MODE: "mock" }); try { const b = new Browser(off); b.jar.set("lt_session_dev", as.compliance_officer.token); assert.equal((await data(b, { op: "view", name: "overview" })).status, 401); assert.equal((await b.demo("underwriter")).body.error, "demo_off"); } finally { await off.stop(); }
    });
  } finally { await clean().catch(() => {}); await owner.end(); await app.stop(); }
}

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} permission tests passed`);
process.exit(fail ? 1 : 0);
