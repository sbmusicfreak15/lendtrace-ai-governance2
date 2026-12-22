// Server-side actions: payload schemas, the replay engine, the endpoint's refusals and (with a local database) the whole
// write path. Database tests commit to the synthetic workspaces, so they run only against a database on this machine.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";

const domain = await import("../server/generated/domain.mjs");
process.env.LT_MASTER_KEY ||= "k".repeat(40); // tests without a database only need some key
const { createHandler } = await import("../api/actions.js");
const { makeDataset } = await import("../server/dataset.js");
const { resetDemoWorkspaces } = await import("../server/actions.js");

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.stack?.split("\n").slice(0, 4).join(" | ") ?? String(e)]); } }
const digest = (s) => createHash("sha256").update(domain.canonical(domain.comparableState(s))).digest("hex");

// Acting users. Sessions are one per user unless a test says otherwise.
const U = {
  CO: { role: "compliance_officer", user: "EMP-302" }, CO2: { role: "compliance_officer", user: "EMP-301" }, UW: { role: "underwriter", user: "EMP-101" },
  LM: { role: "lending_manager", user: "EMP-201" }, RM: { role: "risk_manager", user: "EMP-402" }, RM2: { role: "risk_manager", user: "EMP-401" },
  SA: { role: "system_admin", user: "EMP-701" }, EX: { role: "executive", user: "EMP-601" }, IA: { role: "internal_auditor", user: "EMP-501" },
};
let who = null;
const sessions = new Map(); const sid = (k) => { if (!sessions.has(k)) sessions.set(k, randomUUID()); return sessions.get(k); };
/** A session as server/session.js returns it, with administrator access unless told otherwise. */
const act = (actor, tenant = "crfcu", session = "test-" + actor.user, elevated = true) => ({ tenant, isDemo: true, sessionId: sid(session), familyId: sid("f" + session), userName: "Test", elevatedUntil: elevated ? new Date(Date.now() + 600_000).toISOString() : null, ...actor });
function handlerWith(opts = {}) { return createHandler({ session: async () => who, limiter: async () => true, ...opts }); }
async function post(h, identity, body, { method = "POST", headers = {}, raw } = {}) {
  who = identity;
  const req = Readable.from([Buffer.from(raw ?? JSON.stringify(body))]);
  Object.assign(req, { method, headers: { "content-type": "application/json", host: "localhost", origin: "http://localhost", "sec-fetch-site": "same-origin", "x-lt-request": "1", ...headers } });
  let out = ""; const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { out = b; } };
  await h(req, res);
  return { status: res.statusCode, body: JSON.parse(out) };
}

// ---------------------------------------------------------------- the table: one entry per action type
// ok(c): a valid payload (c holds ids made by earlier entries); save: remembers the result; by: who may; not: a role that may not.
// bad: payloads the schema must refuse; rule: [payload, actor, pattern] a business rule must refuse (422).
const long = (n) => "word ".repeat(Math.ceil(n / 5)).slice(0, n);
const PROPOSE = (c) => ({ loanId: c.big, decision: "approve", reasons: [], justification: "Income and reserves verified against the file.", secondApprover: "EMP-201" });
const TABLE = [
  { type: "decision.review", by: "UW", not: "CO", ok: (c) => ({ loanId: c.pending, decision: "decline", reasons: ["R01"], justification: "Verified two undisclosed tradelines; recalculated DTI exceeds policy maximum.", evidence: ["Credit supplement"] }),
    bad: [{ loanId: "LN-1", decision: "maybe", reasons: [] }, { loanId: "LN-1", decision: "approve", reasons: ["P01"] }, { loanId: "LN-1", decision: "approve", reasons: [], user: "EMP-201" }, { loanId: "<b>x</b>", decision: "approve", reasons: [] }],
    rule: [(c) => ({ loanId: c.pending2, decision: "decline", reasons: ["R01"], justification: "no" }), "UW", /justification/] },
  // Each answer needs its own proposal first ("before" records it). The full set of rules is in tests/approvals.test.mjs.
  { type: "proposal.withdraw", by: "UW", not: "CO", first: PROPOSE, ok: (c) => ({ id: c.proposal, reason: "Asked the applicant for one more document." }), bad: [{}, { id: "PRP-1", reason: 5 }, { id: "PRP-1", user: "EMP-101" }], rule: [(c) => ({ id: c.proposal }), "UW", /already withdrawn/] },
  { type: "proposal.decline", by: "LM", not: "UW", first: PROPOSE, ok: (c) => ({ id: c.proposal, reason: "The verified income does not support this amount." }), bad: [{ id: "PRP-1" }, { id: "PRP-1", reason: "no" }, { id: "PRP-1", reason: long(40), origin: "signed_in" }], rule: [(c) => ({ id: c.proposal, reason: long(40) }), "LM", /already declined/] },
  { type: "proposal.confirm", by: "LM", not: "UW", first: PROPOSE, ok: (c) => ({ id: c.proposal }), bad: [{}, { id: "PRP-1", note: "a\u202Eb" }, { id: "PRP-1", origin: "demo_separate_visits" }, { id: "PRP-1", approver: "EMP-201" }], rule: [() => ({ id: "PRP-99999-E1" }), "LM", /Unknown proposal/] },
  { type: "record.correct", by: "CO", not: "UW", ok: (c) => ({ eventId: c.event, field: "reasonCodes", newValue: "R01", reason: "Reason code transcription error confirmed against the file." }),
    bad: [{ eventId: "EV-0000001", field: "hash", newValue: "x", reason: long(40) }, { eventId: "EV-0000001", field: "summary", newValue: "x", reason: "short" }],
    rule: [() => ({ eventId: "EV-9999999", field: "summary", newValue: "x", reason: long(40) }), "CO", /Unknown event/] },
  { type: "complaint.create", by: "CO", not: "UW", save: "complaint", ok: () => ({ source: "CFPB", type: "Alleged discrimination", allegation: "Applicant alleges an unfair denial by an automated system.", loanId: "LN-DEMO-1002", investigator: "EMP-302", priority: "high" }),
    bad: [{ source: "Twitter", type: "x", allegation: long(30) }, { source: "CFPB", type: "x", allegation: "too short" }, { source: "CFPB", type: "x", allegation: long(4100) }, { source: "CFPB", type: "x", allegation: long(30), investigator: "EMP-101" }, { source: "CFPB", type: "x", allegation: long(30), receivedAt: "2020-01-01" }],
    rule: [() => ({ source: "CFPB", type: "x", allegation: long(30), loanId: "LN-NOPE-1" }), "CO", /Unknown application/] },
  { type: "complaint.advance", by: "CO", not: "RM", ok: (c) => ({ id: c.complaint, note: "Hold applied" }), bad: [{}, { id: "x" }, { id: "CMP-1", stage: 9 }], rule: [() => ({ id: "CMP-1900-0001" }), "CO", /Unknown complaint/] },
  { type: "complaint.finding", by: "CO", not: "EX", ok: (c) => ({ id: c.complaint, classification: "requires_investigation", summary: "Override lacked a verifiable rationale in the file.", evidence: ["EV-0000001"] }),
    bad: [{ id: "CMP-1", classification: "illegal", summary: long(40) }, { id: "CMP-1", classification: "dismissed", summary: "short" }, { id: "CMP-1", classification: "dismissed", summary: long(40), evidence: Array(21).fill("x") }],
    rule: [(c) => ({ id: c.complaint, classification: "substantiated", summary: "Substantiated before the preliminary review stage was reached." }), "CO", /preliminary review/] },
  { type: "complaint.action", by: "CO", not: "IA", save: "corrective", ok: (c) => ({ id: c.complaint, action: "Offer reconsideration under the policy in effect", owner: "EMP-302", due: "2027-01-31" }),
    bad: [{ id: "CMP-1", action: "short" }, { id: "CMP-1", action: long(30), due: "2027-02-31" }, { id: "CMP-1", action: long(30), owner: "EMP-999" }], rule: [() => ({ id: "CMP-1900-0001", action: long(30) }), "CO", /Unknown complaint/] },
  { type: "complaint.actionStatus", by: "CO2", not: "UW", ok: (c) => ({ id: c.complaint, actionId: c.corrective, status: "verified" }), bad: [{ id: "CMP-1", actionId: "CA-1", status: "done" }, { id: "CMP-1", status: "verified" }],
    rule: [(c) => ({ id: c.complaint, actionId: c.corrective, status: "verified" }), "CO", /someone other than the action owner/, "before"] },
  { type: "complaint.note", by: "CO", not: "RM", ok: (c) => ({ id: c.complaint, text: "Called the branch.\nNo further documents." }), bad: [{ id: "CMP-1", text: "" }, { id: "CMP-1", text: "a\u202Eb" }, { id: "CMP-1", text: "SSN 123-45-6789" }, { id: "CMP-1", text: "x\u0000" }, { id: "CMP-1", text: "\uD800" }, { id: "CMP-1", text: 5 }], rule: [() => ({ id: "CMP-1900-0001", text: "x" }), "CO", /Unknown complaint/] },
  { type: "complaint.draftResponse", by: "CO", not: "EX", ok: (c) => ({ id: c.complaint }), bad: [{ id: "CMP-1", text: "We acted lawfully." }], rule: [() => ({ id: "CMP-1900-0001" }), "CO", /Unknown complaint/] },
  { type: "complaint.approveResponse", by: "CO2", not: "UW", ok: (c) => ({ id: c.complaint }), bad: [{ id: "CMP-1", approvedBy: "EMP-301" }], rule: [(c) => ({ id: c.complaint }), "CO", /other than its preparer/, "before"] },
  { type: "alert.disposition", by: "CO", not: "UW", ok: (c) => ({ id: c.alert, classification: "requires_investigation", status: "under_review", note: "Reviewed the supporting records; needs follow-up." }),
    bad: [{ id: "ALR-1", classification: "dismissed", note: "short" }, { id: "ALR-1", classification: "dismissed", note: long(40), status: "deleted" }], rule: [(c) => ({ id: c.fairAlert, classification: "dismissed", note: "Risk manager may not classify this one." }), "RM", /Only compliance officers/] },
  { type: "incident.create", by: "CO", not: "UW", save: "incident", ok: (c) => ({ type: "Policy inconsistency", title: "Override without documentation", severity: "high", owner: "EMP-302", fromAlert: c.alert, related: [{ kind: "alert", id: c.alert }] }),
    bad: [{ type: "Other", title: long(20) }, { type: "Policy inconsistency", title: "short" }, { type: "Policy inconsistency", title: long(20), related: [{ kind: "url", id: "x1" }] }], rule: [() => ({ type: "Policy inconsistency", title: long(20), fromAlert: "ALR-NOPE" }), "CO", /Unknown alert/] },
  { type: "incident.transition", by: "CO", not: "LM", ok: (c) => ({ id: c.incident, to: "investigating" }), bad: [{ id: "INC-1", to: "detected" }, { id: "INC-1", to: "closed", verification: {} }], rule: [(c) => ({ id: c.incident, to: "closed" }), "CO", /Cannot move/] },
  { type: "incident.remediation", by: "CO", not: "UW", ok: (c) => ({ id: c.incident, action: "Add a second-approval control" }), bad: [{ id: "INC-1", action: "x" }, { id: "INC-1", action: long(30), done: "yes" }], rule: [() => ({ id: "INC-9999", action: long(30) }), "CO", /Unknown incident/] },
  { type: "incident.note", by: "CO", not: "EX", ok: (c) => ({ id: c.incident, text: "Informed the branch manager." }), bad: [{ id: "INC-1" }, { id: "INC-1", text: long(2100) }], rule: [() => ({ id: "INC-9999", text: "x" }), "CO", /Unknown incident/] },
  { type: "ai.register", by: "RM", not: "UW", save: "system", ok: () => ({ name: "Branch chat pilot", vendorId: "VEN-05", department: "Member Services", purpose: "Answer routine questions", risk: "moderate", approvedUses: "FAQ answers\nRouting", dataAccess: "FAQ, branch hours" }),
    bad: [{ name: "x", vendorId: "VEN-05", department: "Member Services", purpose: "abc" }, { name: "Pilot", vendorId: "VEN-05", department: "Nowhere", purpose: "abc" }, { name: "Pilot", vendorId: "VEN-05", department: "Member Services", purpose: "abc", status: "approved" }], rule: [() => ({ name: "Pilot", vendorId: "VEN-99", department: "Member Services", purpose: "abc" }), "RM", /Unknown vendor/] },
  { type: "ai.transition", by: "RM", not: "UW", ok: (c) => ({ id: c.system, to: "pending_review" }), bad: [{ id: "AIS-1", to: "live" }], rule: [() => ({ id: "AIS-001", to: "draft" }), "RM", /Cannot move/] },
  { type: "policy.draft", by: "LM", not: "UW", save: "policy", ok: () => ({ baseVersionId: "POL-CL-4.0", rules: { maxDti: "52" }, changeSummary: "Test draft raising DTI to 52%", text: "Draft text" }),
    bad: [{ baseVersionId: "POL-CL-4.0", changeSummary: "short" }, { baseVersionId: "POL-CL-4.0", changeSummary: long(30), rules: { __proto__x: 1 } }, { baseVersionId: "POL-CL-4.0", changeSummary: long(30), version: "latest" }], rule: [() => ({ baseVersionId: "POL-CL-4.0", changeSummary: long(30), rules: { maxDti: "lots" } }), "LM", /must be a number/] },
  { type: "policy.submit", by: "LM", not: "EX", ok: (c) => ({ id: c.policy }), bad: [{ id: "POL", status: "effective" }], rule: [() => ({ id: "POL-CL-4.0" }), "LM", /Only drafts/] },
  { type: "policy.approve", by: "CO", not: "LM", ok: (c) => ({ id: c.policy }), bad: [{ id: "POL-CL-4.1", effectiveFrom: "2020-01-01" }], rule: [() => ({ id: "POL-CL-4.0" }), "CO", /Only pending/] },
  { type: "policy.reject", by: "CO", not: "LM", ok: () => ({ id: "POL-AI-2.0", note: "Returned for revision" }), bad: [{ id: "POL-AI-2.0", note: long(1100) }], rule: [() => ({ id: "POL-CL-4.0" }), "CO", /Only pending/] },
  { type: "aa.review", by: "CO", not: "UW", ok: () => ({ loanId: "LN-DEMO-1004", result: "needs_correction", note: "Notice cites R02 but the decision reason was R01.", correctiveAction: "Prepare a corrected notice" }), bad: [{ loanId: "LN-DEMO-1004", result: "fine", note: long(30) }, { loanId: "LN-DEMO-1004", result: "no_issue", note: "short" }], rule: [() => ({ loanId: "LN-NOPE-1", result: "no_issue", note: long(30) }), "CO", /Unknown application/] },
  { type: "import.batch", by: "SA", not: "CO", ok: () => ({ format: "json", fileName: "t.json", rows: IMPORT_ROWS }), bad: [{ format: "xml", rows: [] }, { format: "json", rows: Array(201).fill({}) }, { format: "json", rows: [], events: [] }, { format: "json", rows: ["x"] }] },
  { type: "simulator.run", by: "CO", not: "UW", ok: () => ({ scenario: "aa_mismatch", product: "personal", branch: "downtown" }), bad: [{ scenario: "drop_tables" }, { scenario: "ai_approve", product: "boat" }, { scenario: "human_override", reviewer: "EMP-101" }, { scenario: "model_version", modelVersion: "9" }] },
  { type: "settings.thresholds", by: "RM", not: "CO", ok: () => ({ airReview: 0.82, minSample: 25 }), bad: [{}, { airReview: "0.8" }, { airReview: 5 }, { constructor2: 1 }, { minSample: 1.5 }, { pValue: null, foo: 1 }] },
  { type: "exam.create", by: "CO", not: "RM", save: "pkg", ok: () => ({ name: "Adverse action sample", items: [{ kind: "loan", id: "LN-DEMO-1004" }] }), bad: [{ name: "x", items: [] }, { name: "Sample", items: [{ kind: "script", id: "abc" }] }, { name: "Sample", items: [], sharedWithExaminer: true }], rule: [() => ({ name: "Sample", items: [{ kind: "loan", id: "LN-NOPE-1" }] }), "CO", /Unknown application/] },
  { type: "exam.share", by: "CO", not: "IA", ok: (c) => ({ id: c.pkg, shared: true }), bad: [{ id: "EXP-0001", shared: "yes" }], rule: [() => ({ id: "EXP-9999", shared: true }), "CO", /Unknown package/] },
  { type: "report.generated", by: "IA", not: "UW", ok: () => ({ report: "evidence_package", format: "pdf", subject: "CMP-2026-0001", contentHash: "0123456789abcdef", filters: { product: "auto" } }), bad: [{ report: "secrets", format: "pdf" }, { report: "board", format: "exe" }, { report: "board", format: "pdf", title: "Official OCC letter" }] },
  { type: "vendor.update", by: "RM", not: "CO", ok: () => ({ id: "VEN-05", docId: "VEN-05-D1", expires: "2027-12-31" }), bad: [{ id: "VEN-05", docId: "VEN-05-D1", expires: "soon" }, { id: "VEN-05", docId: "VEN-05-D1", expires: "2099-01-01" }], rule: [() => ({ id: "VEN-05", docId: "VEN-05-D9", expires: "2027-12-31" }), "RM", /Unknown document/] },
  { type: "integrity.verify", by: "IA", not: "LM", ok: () => ({}), bad: [{ failures: [] }, { checked: 5 }] },
];
const row = (x) => ({ eventId: "T-1", eventType: "human_review", occurredAt: "2026-11-30T10:00:00Z", sourceSystem: "LOS", sourceRecordId: "HR-T1", actor: "EMP-101", actorRole: "underwriter", department: "Consumer Lending", loanId: "LN-DEMO-1001", ...x });
const IMPORT_ROWS = [row(), row({ eventId: "T-2", sourceRecordId: "HR-T2" }), row({ eventId: "T-3", loanId: "LN-NOPE-1" }), row({ eventId: "T-4", eventType: "nonsense" }), row({ eventId: "T-5", hash: "f".repeat(64) }), row()];

// ---------------------------------------------------------------- without a database
await t("Schemas: every action type has a schema, a permission rule and a table entry; the tamper simulation is not a server action", () => {
  assert.deepEqual(TABLE.map((x) => x.type).sort(), [...domain.ACTION_TYPES].sort());
  assert.ok(!domain.ACTION_TYPES.includes("admin.tamper"));
  assert.equal(domain.validateAction("admin.tamper", {}).ok, false);
  for (const x of ["constructor", "__proto__", "toString", "", null, 5]) { assert.equal(domain.validateAction(x, {}).ok, false); assert.ok(domain.actionDenied(x, {}, "system_admin")); }
});
await t("Schemas: invalid payloads are refused for every action type; unknown keys always", () => {
  const c = { pending: "LN-1x", proposal: "PRP-00001-E1", complaint: "CMP-1", corrective: "CA-1", event: "EV-1", alert: "ALR-1", incident: "INC-1", system: "AIS-1", policy: "POL-1", pkg: "EXP-1" };
  let n = 0;
  for (const x of TABLE) {
    const good = domain.validateAction(x.type, x.ok(c)); assert.ok(good.ok, x.type + " valid payload: " + JSON.stringify(good.issues));
    for (const b of [...x.bad, { ...x.ok(c), extra: 1 }, [], "text", 7]) { assert.equal(domain.validateAction(x.type, b).ok, false, `${x.type} accepted ${JSON.stringify(b)?.slice(0, 80)}`); n++; }
  }
  assert.ok(n > 150, String(n));
});
await t("Free text: control, bidi and unpaired surrogate characters and SSN or card numbers are refused; ordinary text is not", () => {
  for (const s of ["a\u0007", "a\u202E", "a\u200Bb", "\uDC00", "123-45-6789", "4111 1111 1111 1111", "ref 1234567890123, card 4111-1111-1111-1111"]) assert.ok(domain.textProblem(s), JSON.stringify(s));
  for (const s of ["<script>alert(1)</script>", "Tomás said “no” — 47% DTI", "emoji 👩‍💼 ok", "LN-2026-00123 2026-12-01", "Ref 1234567890123"]) assert.equal(domain.textProblem(s), null, s);
});

const base = domain.stateFromBase(domain.buildBase("crfcu")); domain.refreshIntegrations(base);
const pendingLoans = base.loans.filter((l) => l.final === "pending" && l.amount <= 50000);
const context = () => ({ pending: pendingLoans[0].id, pending2: pendingLoans[1].id, big: base.loans.find((l) => l.final === "pending" && l.amount > 50000 && l.amount <= 150000).id, event: base.events.find((e) => e.type === "final_decision").id,
  alert: base.alerts.find((a) => a.status === "open" && a.category !== "fair_lending").id, fairAlert: base.alerts.find((a) => a.category === "fair_lending").id });

// Payloads as the server stores them (after "prepare"), for engine tests.
const stored = (type, p) => (type === "import.batch" ? { format: "json", fileName: "t.json", received: 2, errors: [{ row: 2, field: "x", message: "bad" }], events: [{ eventId: "T-1", type: "human_review", at: Date.UTC(2026, 10, 30), sourceSystem: "LOS", sourceRecordId: "HR-T1", actor: "EMP-101", actorRole: "underwriter", department: "Consumer Lending", loanId: "LN-DEMO-1001", summary: "s", _row: 1 }] }
  : type === "complaint.draftResponse" ? { ...p, text: "DRAFT" } : type === "report.generated" ? { report: p.report, format: p.format, title: "T" }
  : type === "integrity.verify" ? { checked: 10, failures: [], ms: 1, headHash: "0".repeat(64), database: { checked: 1, ok: true, headSeq: 1, headHash: "0".repeat(64) } } : p);
function script() {
  const c = context(); const list = []; let state = base; let at = Date.UTC(2026, 11, 22);
  const add = (type, payload, actor) => {
    const seq = list.length + 1; const a = { id: `JA-${String(seq).padStart(5, "0")}-E1`, seq, at: (at += 1000), ...U[actor], type, payload: domain.normalizePayload(stored(type, payload)) };
    const before = domain.canonical(a.payload); const r = domain.applyServerAction(state, a);
    assert.equal(domain.canonical(a.payload), before, `${type} changed its own payload`); assert.ok(r.events.length > 0, `${type} left no ledger event`);
    list.push(a); state = r.state; return r.result;
  };
  for (const x of TABLE) { if (x.first) c.proposal = add("decision.review", x.first(c), "UW").proposalId; const r = add(x.type, x.ok(c), x.by); if (x.save) c[x.save] = r.id; }
  for (const s of domain.SCENARIOS) add("simulator.run", { scenario: s, weak: true }, "CO");
  return { list, state };
}
const played = script();
await t("Engine: two independent replays, and a warm and a cold instance, give identical state digests", () => {
  const warm = digest(played.state);
  const json = JSON.parse(JSON.stringify(played.list)).map((a) => ({ ...a, payload: domain.normalizePayload(Object.fromEntries(Object.entries(a.payload).reverse())) }));
  const cold1 = domain.stateFromBase(domain.buildBase("crfcu")); domain.refreshIntegrations(cold1);
  const realNow = Date.now, realRandom = Math.random; let calls = 0;
  try { Date.now = () => { calls++; return 1; }; Math.random = () => { calls++; return 0.5; };
    assert.equal(digest(domain.replayActions(cold1, json)), warm); assert.equal(digest(domain.replayActions(base, json)), warm);
  } finally { Date.now = realNow; Math.random = realRandom; }
  assert.equal(calls, 0, "replay read the clock or a random source");
  const half = domain.replayActions(domain.replayActions(base, json.slice(0, 17)), json.slice(17)); assert.equal(digest(half), warm, "replay in two parts");
});
await t("Engine: applying actions never changes the state they started from; event ids are unique", () => {
  const fresh = domain.stateFromBase(domain.buildBase("crfcu")); domain.refreshIntegrations(fresh);
  assert.equal(digest(base), digest(fresh));
  assert.equal(new Set(played.state.events.map((e) => e.id)).size, played.state.events.length);
});
await t("Engine: an action that fails part-way leaves no trace, and replay skips it", () => {
  const bad = { id: "JA-00099-E1", seq: 99, at: Date.now(), ...U.RM, type: "settings.thresholds", payload: { airReview: 0.9, nonsense: 1 } };
  const before = digest(base);
  assert.throws(() => domain.applyServerAction(base, bad)); assert.equal(digest(base), before);
  const s = domain.replayActions(base, [bad]); assert.equal(s.thresholds.airReview, base.thresholds.airReview); assert.deepEqual(s.skipped, ["JA-00099-E1"]);
});
const noDb = { dataset: () => ({ state: () => { throw new Error("must not be reached"); } }), withTenant: () => { throw new Error("must not be reached"); } };
await t("Endpoint: without a session cookie everyone is refused, whatever headers they send", async () => {
  const h = createHandler({ limiter: async () => true, ...noDb });
  const r = await post(h, null, { type: "incident.note", payload: {}, key: randomUUID() }, { headers: { "x-lt-role": "compliance_officer", "x-lt-user": "EMP-302" } });
  assert.equal(r.status, 401);
});
await t("Endpoint: method, content type, size, cross-site, identity and rate limits", async () => {
  const h = handlerWith(noDb); const id = act(U.CO); const ok = { type: "integrity.verify", payload: {}, key: randomUUID() };
  assert.equal((await post(h, id, ok, { method: "GET" })).status, 405);
  assert.equal((await post(h, id, ok, { headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal((await post(h, id, ok, { headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await post(h, id, ok, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await post(h, id, ok, { headers: { "x-lt-request": undefined } })).status, 403);
  assert.equal((await post(h, id, null, { raw: "{bad" })).status, 400);
  assert.equal((await post(h, id, null, { raw: '{"__proto__":{"x":1}}' })).status, 400);
  assert.equal((await post(h, id, { ...ok, payload: { text: "x".repeat(40_000) } })).status, 413);
  assert.equal((await post(h, id, { type: "import.batch", key: ok.key, payload: { x: "x".repeat(300_000) } })).status, 413);
  assert.equal((await post(h, { ...id, role: "system_admin" }, ok)).status, 403, "a demo user must hold the role");
  assert.equal((await post(h, act({ role: "external_examiner", user: "EXT-801" }), ok)).status, 403);
  for (const block of ["act:ip:", "act:s:", "act:t:"]) assert.equal((await post(handlerWith({ ...noDb, limiter: async (b) => !b.startsWith(block) }), id, ok)).status, 429, block);
});
await t("Endpoint: permission denials and invalid payloads per type never reach the database; the client cannot name a user, role, tenant or time", async () => {
  const h = handlerWith(noDb); const c = { ...context(), proposal: "PRP-00001-E1", complaint: "CMP-1", corrective: "CA-1", incident: "INC-1", system: "AIS-1", policy: "POL-1", pkg: "EXP-1" };
  for (const x of TABLE) {
    const denied = await post(h, act(U[x.not]), { type: x.type, payload: x.ok(c), key: randomUUID() }); assert.equal(denied.status, 403, `${x.type} as ${x.not}`);
    for (const b of x.bad) { const r = await post(h, act(U[x.by]), { type: x.type, payload: b, key: randomUUID() }); assert.equal(r.status, 400, `${x.type} ${JSON.stringify(b).slice(0, 60)}`); }
  }
  for (const extra of [{ user: "EMP-301" }, { role: "system_admin" }, { tenant: "hcb" }, { at: 1 }, { id: "JA-1" }]) assert.equal((await post(h, act(U.CO), { type: "integrity.verify", payload: {}, key: randomUUID(), ...extra })).status, 400);
  assert.equal((await post(h, act(U.SA), { type: "admin.tamper", payload: {}, key: randomUUID() })).status, 400);
  assert.equal((await post(h, act(U.CO), { type: "integrity.verify", payload: {}, key: "1" })).status, 400);
});
await t("Views: role rules for the pages that moved to the server", () => {
  const no = (r, v) => assert.ok(domain.viewAccess(r, v), `${r} ${v}`), yes = (r, v) => assert.equal(domain.viewAccess(r, v), null, `${r} ${v}`);
  for (const r of ["underwriter", "lending_manager", "system_admin"]) { no(r, "complaints"); no(r, "complaint"); assert.ok(domain.evidenceAccess(r)); }
  assert.ok(domain.evidenceAccess("executive")); no("executive", "adverseDetail"); no("executive", "admin"); no("executive", "integrations"); no("lending_manager", "admin"); no("compliance_officer", "tamperDemo"); yes("system_admin", "tamperDemo");
  for (const v of Object.keys(domain.VIEW_ROUTES)) if (!["shell", "examRoom", "examItem", "report"].includes(v)) no("external_examiner", v);
  const s = { ...base, examPackages: [{ id: "A", items: [{ kind: "loan", id: "L1" }], sharedWithExaminer: true }, { id: "B", items: [{ kind: "loan", id: "L2" }], sharedWithExaminer: false }] };
  assert.equal(domain.examItemAccess(s, "external_examiner", "loan", "L1"), null); assert.ok(domain.examItemAccess(s, "external_examiner", "loan", "L2")); assert.ok(domain.examItemAccess(s, "executive", "loan", "L1"));
  const pk = [{ id: "A", items: [{ kind: "report", id: "integrity" }], sharedWithExaminer: true }, { id: "B", items: [{ kind: "report", id: "board" }], sharedWithExaminer: false }];
  assert.equal(domain.reportAccess("external_examiner", "integrity", pk), null); assert.ok(domain.reportAccess("external_examiner", "integrity", pk, "csv")); assert.ok(domain.reportAccess("external_examiner", "board", pk)); assert.ok(domain.reportAccess("external_examiner", "exam", pk));
  assert.ok(domain.reportAccess("underwriter", "board", pk)); assert.ok(domain.reportAccess("system_admin", "fair_lending", pk));
  const exec = domain.complaintView(base, base.complaints.find((c) => c.loanId).id, [], [], domain.accessFor("executive"));
  assert.equal(exec.evidence, null); assert.equal(exec.complaint.loanId, undefined);
  const csv = domain.loansCsvView(base, {}, domain.accessFor("executive")).csv.split("\n")[1].split(","); assert.equal(csv[5], ""); assert.equal(csv[6], "");
  // A narrow selection must not reveal one applicant's group to roles that see aggregates only.
  const mon = domain.withMonitoring(base, new Map(domain.buildBase("crfcu").loans.map((l) => [l.id, l.mon]))); const day = base.loans[100].appAt; const narrow = { from: day - 43_200_000, to: day + 43_200_000 };
  const rep = (role) => domain.reportDoc(mon, "fair_lending", { from: String(narrow.from), to: String(narrow.to) }, { name: "T", role }).steps; const small = (steps) => steps.filter((x) => x.k === "table").flatMap((x) => x.rows).filter((r) => +r[1] > 0 && +r[1] < 5).length;
  assert.match(JSON.stringify(rep("risk_manager")), /Not shown: Your role can use whole calendar quarters only/); assert.equal(small(rep("risk_manager")), 0); assert.ok(small(rep("compliance_officer")) > 0);
});

await t("Views: lists come one page at a time; masked values cannot be read from the sort order; exports neutralize formulas", () => {
  const co = domain.accessFor("compliance_officer"), ex = domain.accessFor("executive");
  const a = domain.loansView(base, {}, co), b = domain.loansView(base, { pg: "1" }, co); assert.equal(a.rows.length, 25); assert.equal(a.total, base.loans.length); assert.ok(a.rows[0].appAt >= b.rows[0].appAt && !b.rows.some((r) => a.rows.some((q) => q.id === r.id)));
  assert.equal(domain.loansView(base, { pg: "999999" }, co).page, Math.ceil(a.total / 25) - 1); assert.equal(domain.loansView(base, { sort: "score" }, ex).sort.key, "date"); assert.equal(domain.loansView(base, { sort: "score" }, co).sort.key, "score");
  assert.ok(domain.adverseView(base, { all: "1" }).rows.length <= 25);
  const s = { ...base, vendors: [{ ...base.vendors[0], name: '=HYPERLINK("http://x")' }] }; assert.match(domain.reportCsv(s, "vendors", {}, "compliance_officer"), /"'=HYPERLINK/);
});

// ---------------------------------------------------------------- with a local database
const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
if (!url || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) console.log("SKIP  database tests (no local DATABASE_URL)");
else {
  const { withTenant, withRole, pool } = await import("../server/db.js");
  const newDataset = () => { const d = makeDataset({ domain }); return d; };
  const h = handlerWith();
  const read = (tenant, sql, params) => withTenant("app", tenant, async (c) => (await c.query(sql, params)).rows);
  const go = (actor, type, payload, extra = {}) => post(h, act(U[actor]), { type, payload, key: randomUUID(), ...extra });
  const ds = newDataset();
  await resetDemoWorkspaces({ tenants: ["crfcu", "hcb"], actor: "test", reason: "test run" });
  const c = context();
  await t("DB: every action type works through the API, permission and business rules hold, and each leaves chained events", async () => {
    for (const x of TABLE) {
      const rule = async () => { const [p, by, re] = x.rule; const r = await go(by, x.type, p(c)); assert.equal(r.status, 422, `${x.type} rule: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`); assert.match(r.body.message, re); };
      if (x.first) { const r = await go("UW", "decision.review", x.first(c)); assert.equal(r.status, 201, JSON.stringify(r.body)); c.proposal = r.body.result.proposalId; }
      if (x.rule?.[3] === "before") await rule();
      const r = await go(x.by, x.type, x.ok(c));
      assert.equal(r.status, 201, `${x.type}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); assert.ok(r.body.ledger.length > 0 && /^[0-9a-f]{64}$/.test(r.body.ledger[0].hash));
      if (x.save) c[x.save] = r.body.result.id;
      if (x.rule && x.rule[3] !== "before") await rule();
    }
    const { state } = await ds.state("crfcu");
    assert.equal(state.loanById.get(c.pending).final, "declined"); assert.equal(state.thresholds.airReview, 0.82);
    assert.equal(state.policyVersions.find((v) => v.id === c.policy).status, "effective"); assert.equal(state.skipped.length, 0);
    const draft = state.complaints.find((x) => x.id === c.complaint).responseDraft; assert.match(draft.text, /^DRAFT/); assert.equal(draft.approvedBy, "EMP-301");
    const b = state.importBatches[0]; assert.deepEqual([b.accepted, b.rejected, b.duplicates], [2, 4, 0]);
  });
  await t("DB: segregation of duties: author, investigator, owner and preparer cannot approve their own work", async () => {
    const d = (await go("CO", "policy.draft", { baseVersionId: "POL-FL-2.1", changeSummary: "Compliance drafts its own change" })).body.result.id;
    await go("CO", "policy.submit", { id: d }); assert.equal((await go("CO", "policy.approve", { id: d })).status, 422); assert.equal((await go("CO2", "policy.approve", { id: d })).status, 201);
    const i = c.incident;
    assert.equal((await go("CO", "incident.transition", { id: i, to: "remediating", rootCause: "Missing control" })).status, 201);
    assert.equal((await go("CO", "incident.transition", { id: i, to: "verification" })).status, 201);
    assert.equal((await go("CO", "incident.transition", { id: i, to: "closed", note: "Verified" })).status, 422); assert.equal((await go("CO2", "incident.transition", { id: i, to: "closed", note: "Verified" })).status, 201);
    const m = c.complaint; let stage = (await ds.state("crfcu")).state.complaints.find((x) => x.id === m).stage;
    for (; stage < 7; stage++) assert.equal((await go("CO", "complaint.advance", { id: m })).status, 201);
    assert.equal((await go("CO", "complaint.advance", { id: m })).status, 422); assert.equal((await go("CO2", "complaint.advance", { id: m })).status, 201);
  });
  await t("DB: changing thresholds needs active administrator access; both the refusal and the change are in the admin audit trail", async () => {
    const body = () => ({ type: "settings.thresholds", payload: { minSample: 20 }, key: randomUUID() }); const count = async (o) => (await read("crfcu", "SELECT count(*)::int AS n FROM lt.admin_audit WHERE action = 'settings.thresholds' AND outcome = $1", [o]))[0].n;
    const [a, r] = [await count("allowed"), await count("refused")]; const before = (await ds.head("crfcu")).seq;
    const no = await post(h, act(U.RM, "crfcu", "test-EMP-402", false), body()); assert.equal(no.status, 403); assert.equal(no.body.error, "elevation_required"); assert.equal((await ds.head("crfcu")).seq, before);
    const expired = { ...act(U.RM), elevatedUntil: new Date(Date.now() - 1000).toISOString() }; assert.equal((await post(h, expired, body())).body.error, "elevation_required");
    assert.equal((await post(h, act(U.RM), body())).status, 201); assert.equal(await count("refused"), r + 2); assert.equal(await count("allowed"), a + 1);
  });
  await t("DB: a repeated key records once; the same key for something else, or from another session, is refused", async () => {
    const key = randomUUID(); const body = { type: "incident.note", payload: { id: "INC-0001", text: "Only once" }, key };
    const before = (await ds.head("crfcu")).seq;
    const rs = await Promise.all(Array.from({ length: 5 }, () => post(h, act(U.CO), body)));
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 200, 200, 200, 201]); assert.equal((await ds.head("crfcu")).seq, before + 1);
    assert.equal(new Set(rs.map((r) => r.body.id)).size, 1);
    assert.equal((await post(h, act(U.CO), { ...body, payload: { id: "INC-0001", text: "Other" } })).status, 409);
    assert.equal((await post(h, act(U.CO, "crfcu", "someone-else"), body)).status, 409);
  });
  await t("DB: concurrent writers on separate instances: no lost action, no fork, warm equals cold", async () => {
    const hs = [handlerWith({ dataset: newDataset }), handlerWith({ dataset: newDataset })];
    const before = (await ds.head("crfcu")).seq; const jobs = [];
    for (let i = 0; i < 24; i++) jobs.push(post(hs[i % 2], act(U.CO, "crfcu", "w" + (i % 4)), { type: i % 3 ? "complaint.note" : "simulator.run", payload: i % 3 ? { id: c.complaint, text: "note " + i } : { scenario: "ai_decline" }, key: randomUUID() }));
    const st = (await Promise.all(jobs)).map((r) => r.status); assert.deepEqual([...new Set(st)], [201], st.join());
    assert.equal((await ds.head("crfcu")).seq, before + 24);
    const warm = (await ds.state("crfcu")).state; ds._cache.clear(); const cold = (await newDataset().state("crfcu")).state;
    assert.equal(digest(cold), digest(warm)); assert.equal(cold.complaints.find((x) => x.id === c.complaint).notes.filter((n) => /^note /.test(n.text)).length, 16);
  });
  await t("DB: chain and stored actions verify; ledger events match the replayed state one to one", async () => {
    const [v] = await read("crfcu", "SELECT * FROM lt.verify_chain()"); assert.equal(v.ok, true, v.reason);
    const [a] = await read("crfcu", "SELECT * FROM lt.verify_actions()"); assert.equal(a.ok, true, a.reason); assert.ok(Number(a.checked) > 50);
    const { state, ledgerFrom, base: b } = await ds.state("crfcu");
    const rows = await read("crfcu", "SELECT event_id, payload->'event' AS e FROM lt.ledger_events WHERE source = 'app' AND payload ? 'event' AND seq > $1 ORDER BY seq", [ledgerFrom]);
    const mine = state.events.slice(b.events.length).map(({ hash: _h, prevHash: _p, chain: _c, ...e }) => domain.canonical(e));
    assert.deepEqual(rows.map((r) => domain.canonical(r.e)), mine);
  });
  await t("DB: reads show both sources, labelled; the seeded history is unchanged", async () => {
    const list = await ds.ledgerQuery("crfcu", {}, { limit: 30, offset: 0 }); assert.ok(list.events.every((e) => e.chain === "database" && e.ok));
    const demo = await ds.ledgerQuery("crfcu", { chain: "demo" }, { limit: 5, offset: 0 }); assert.ok(demo.events.every((e) => !e.chain)); assert.equal(demo.total, base.events.length);
    const all = await ds.ledgerQuery("crfcu", { q: c.pending }, { limit: 50, offset: 0 }); assert.ok(all.events.some((e) => e.chain) && all.events.some((e) => !e.chain));
    const v = await ds.verification("crfcu"); assert.deepEqual([...new Set(v.failures.map((f) => f.id))].sort(), [...base.tamperedIds].sort());
  });
  await t("DB: import check stores nothing; repeats of seeded and imported records are duplicates", async () => {
    const seq = (await ds.head("crfcu")).seq; const [seed] = await read("crfcu", "SELECT doc FROM lt.ds_ai_events WHERE event_type = 'human_review' AND loan_id = 'LN-DEMO-1001' LIMIT 1");
    const rows = [row(), row({ eventId: undefined, sourceSystem: seed.doc.sourceSystem, sourceRecordId: seed.doc.sourceRecordId }), row({ eventId: "NEW-1", sourceRecordId: "NEW-1" })].map((r) => JSON.parse(JSON.stringify(r)));
    const chk = await go("SA", "import.batch", { format: "json", rows }, { dryRun: true }); assert.equal(chk.status, 200); assert.equal(chk.body.result.events.filter((e) => e._duplicate).length, 2); assert.equal((await ds.head("crfcu")).seq, seq);
    const r = await go("SA", "import.batch", { format: "json", rows }); assert.deepEqual([r.body.result.batch.accepted, r.body.result.batch.duplicates], [1, 2]);
  });
  await t("DB: tenants do not see each other's actions", async () => {
    const n = (await ds.state("hcb")).state.events.length;
    assert.equal((await post(h, act(U.CO, "hcb"), { type: "simulator.run", payload: { scenario: "ai_approve" }, key: randomUUID() })).status, 201);
    assert.ok((await ds.state("hcb")).state.events.length > n); assert.equal((await read("hcb", "SELECT count(*)::int AS n FROM lt.actions"))[0].n >= 1, true);
    assert.equal((await read("hcb", "SELECT count(*)::int AS n FROM lt.actions WHERE tenant_id = 'crfcu'"))[0].n, 0);
  });
  await t("DB: a reset starts a new epoch: the page starts clean, the evidence stays and still verifies; a stale page is told", async () => {
    const before = await ds.head("crfcu"); const [{ n }] = await read("crfcu", "SELECT count(*)::int AS n FROM lt.actions");
    const [r] = await resetDemoWorkspaces({ tenants: ["crfcu"], actor: "test" }); assert.equal(r.epoch, before.epoch + 1);
    const e = await ds.state("crfcu"); assert.equal(e.seq, 0); assert.equal(digest(e.state), digest(e.base));
    assert.equal((await read("crfcu", "SELECT count(*)::int AS n FROM lt.actions"))[0].n, n);
    const list = await ds.ledgerQuery("crfcu", {}, { limit: 5, offset: 0 }); assert.equal(list.total, base.events.length);
    assert.equal((await go("CO", "incident.note", { id: "INC-0001", text: "stale" }, { epoch: before.epoch })).status, 409);
    assert.equal((await go("CO", "incident.note", { id: "INC-0001", text: "fresh" }, { epoch: r.epoch })).status, 201);
    const again = await resetDemoWorkspaces({ tenants: ["crfcu"], actor: "test" }); assert.equal(again[0].epoch, r.epoch + 1);
    assert.equal((await resetDemoWorkspaces({ tenants: ["crfcu"], actor: "test" }))[0].reset, false, "nothing to reset");
    assert.equal((await read("crfcu", "SELECT ok FROM lt.verify_chain()"))[0].ok, true); assert.equal((await read("crfcu", "SELECT ok FROM lt.verify_actions()"))[0].ok, true);
  });
  for (const r of ["app", "ingest", "actions", "fairlending", "auth"]) await (await pool(r)).end().catch(() => {});
  void withRole;
}

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} action tests passed`);
if (fail) process.exit(1);
