// Second approvals: a decision that needs a second person stays a proposal until that person answers it.
// Database tests commit to the synthetic workspaces, so they run only against a database on this machine.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

process.env.LT_MASTER_KEY ||= "k".repeat(40);
const D = await import("../server/generated/domain.mjs");
const { createHandler } = await import("../api/actions.js");
const { makeDataset } = await import("../server/dataset.js");
const { resetDemoWorkspaces } = await import("../server/actions.js");

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.stack?.split("\n").slice(0, 4).join(" | ") ?? String(e)]); } }

const UW = { role: "underwriter", user: "EMP-101" }, LM = { role: "lending_manager", user: "EMP-201" }, LM2 = { role: "lending_manager", user: "EMP-202" }, LM4 = { role: "lending_manager", user: "EMP-204" };
const base = D.stateFromBase(D.buildBase("crfcu")); D.refreshIntegrations(base);
const pending = base.loans.filter((l) => l.final === "pending");
const big = pending.find((l) => l.amount > 50_000 && l.amount <= 100_000 && l.aiRec === "approve"); const outside = pending.find((l) => !l.policyPass && l.amount <= 35_000);
const WHY = "Income and reserves verified against the file."; const NO = "The verified income does not support this amount.";
const T0 = Date.UTC(2026, 11, 22); const HOUR = 3600_000;
/** Runs actions one after another over the seeded state. */
function run(steps, from = base) {
  let state = from; const events = []; const list = [];
  steps.forEach(([who, type, payload, at], i) => {
    const seq = from.journal.length + i + 1; const a = { id: `JA-${String(seq).padStart(5, "0")}-E1`, seq, at: at ?? T0 + seq * 1000, ...who, type, payload: D.normalizePayload(payload) };
    const r = D.applyServerAction(state, a); state = r.state; events.push(...r.events); list.push(a);
  });
  return { state, events, list, last: state.proposals.at(-1), loan: (id) => state.loanById.get(id) };
}
const propose = (over = {}) => ({ loanId: big.id, decision: "approve", reasons: [], justification: WHY, secondApprover: "EMP-201", ...over });
const SAME = { origin: "demo_same_visit" };
const refused = (steps, from, re) => assert.throws(() => run(steps, from), (e) => { assert.ok(e instanceof D.ActionError, String(e)); assert.match(e.message, re); return true; });
const proposed = run([[UW, "decision.review", propose()]]); const id = proposed.last.id;

await t("A decision that names a second approver is only a proposal: one event, by the proposer, and the application does not change", () => {
  assert.deepEqual(proposed.loan(big.id), base.loanById.get(big.id)); assert.equal(proposed.state.overrides.length, base.overrides.length);
  assert.equal(proposed.events.length, 1); const [e] = proposed.events; assert.equal(e.type, "user_action"); assert.equal(e.actor, "EMP-101"); assert.equal(e.finalDecision, undefined); assert.match(e.summary, /Not a final decision/); assert.match(e.summary, /waiting for Rachel Moreno/);
  assert.equal(D.proposalStatus(proposed.last, T0 + HOUR), "open"); assert.equal(D.openProposal(proposed.state, big.id, T0 + HOUR).id, id);
});
await t("Every page and report counts a proposal as pending: figures are the same as before it was made", () => {
  const strip = (x) => JSON.parse(JSON.stringify(x, (k, v) => (["ms", "generatedAt", "generated"].includes(k) ? undefined : v)));
  const after = proposed.state; const a = D.accessFor("compliance_officer");
  for (const f of [{}, { product: big.product }]) {
    assert.deepEqual(D.overviewView(after, f).kpi, D.overviewView(base, f).kpi); assert.deepEqual(D.overviewView(after, f).series, D.overviewView(base, f).series); assert.deepEqual(D.modelRiskView(after, f), D.modelRiskView(base, f)); assert.deepEqual(D.adverseView(after, f), D.adverseView(base, f));
    const o1 = strip(D.oversightView(base, f)), o2 = strip(D.oversightView(after, f)); assert.equal(o1.awaitingSecond, 0); const now = D.approvalCounts(after, Date.now()).open; assert.equal(o2.awaitingSecond, now); delete o1.awaitingSecond; delete o2.awaitingSecond; assert.deepEqual(o2, o1);
  }
  assert.deepEqual(D.coverageView(after, {}).gaps, D.coverageView(base, {}).gaps); assert.deepEqual(D.readinessView(after).crit, D.readinessView(base).crit);
  for (const { id: r } of D.REPORTS) if (!["overrides", "fair_lending"].includes(r)) assert.equal(D.reportCsv(after, r, {}, "compliance_officer"), D.reportCsv(base, r, {}, "compliance_officer"), r);
  assert.equal(D.reportCsv(after, "overrides", {}, "compliance_officer"), D.reportCsv(base, "overrides", {}, "compliance_officer"));
  assert.equal(D.loansView(after, { final: "pending" }, a).total, D.loansView(base, { final: "pending" }, a).total); assert.equal(D.loansCsvView(after, {}, a).csv, D.loansCsvView(base, {}, a).csv);
});
await t("Confirming makes it final: every new event is the approver's, the review stays the proposer's, and both are named", () => {
  const r = run([[UW, "decision.review", propose()], [LM, "proposal.confirm", { id, ...SAME, note: "Checked the reserves." }]]); const l = r.loan(big.id);
  assert.equal(l.final, "approved"); assert.equal(l.reviewer, "EMP-101"); assert.equal(l.decidedBy, "EMP-201"); assert.equal(l.reviewAt, r.last.at); assert.equal(l.finalAt, r.last.closedAt);
  const step2 = r.events.slice(1); assert.ok(step2.length >= 3); assert.ok(step2.every((e) => e.actor === "EMP-201" && e.actorRole === "lending_manager")); assert.deepEqual(step2[0].related, [r.events[0].id]);
  const fin = step2.find((e) => e.type === "final_decision"); assert.match(fin.summary, /proposed by Maya Okafor, confirmed by Rachel Moreno/);
  const ex = run([[UW, "decision.review", propose({ loanId: outside.id })], [LM, "proposal.confirm", { id, ...SAME }]]); const lo = ex.loan(outside.id);
  assert.equal(lo.exception.approvedBy, "EMP-201"); assert.equal(ex.events.find((e) => e.type === "exception_approval").actor, "EMP-201"); const o = ex.state.overrides.at(-1); assert.equal(o.by, "EMP-101"); assert.equal(o.secondApprover, "EMP-201"); assert.match(o.authority, /confirmed by Rachel Moreno/);
  assert.equal(D.overviewView(ex.state, {}).kpi.aiRec.approve, D.overviewView(base, {}).kpi.aiRec.approve);
});
await t("Declining needs a reason and leaves the application pending; the next approver is told about it", () => {
  refused([[LM, "proposal.decline", { id, ...SAME, reason: "no" }]], proposed.state, /at least 20 characters/);
  const r = run([[LM, "proposal.decline", { id, ...SAME, reason: NO }]], proposed.state); assert.equal(r.loan(big.id).final, "pending"); assert.equal(r.last.recorded, "declined"); assert.equal(r.last.note, NO); assert.equal(r.events[0].actor, "EMP-201"); assert.equal(r.events.length, 1);
  const again = run([[UW, "decision.review", propose({ secondApprover: "EMP-202" })]], r.state); assert.match(again.events[0].summary, /declined by a second approver: 1/); assert.equal(D.approvalsView(again.state, T0 + HOUR).open[0].earlierDeclined, 1);
});
await t("Nobody confirms their own proposal, and only the named approver answers it", () => {
  const own = run([[LM4, "decision.review", propose({ loanId: outside.id, secondApprover: "EMP-201" })]]);
  refused([[LM4, "proposal.confirm", { id: own.last.id, ...SAME }]], own.state, /cannot also be its second approver/); refused([[LM4, "proposal.decline", { id: own.last.id, ...SAME, reason: NO }]], own.state, /cannot also be/);
  refused([[LM4, "decision.review", propose({ loanId: outside.id, secondApprover: "EMP-204" })]], base, /someone other than/);
  refused([[LM2, "proposal.confirm", { id, ...SAME }]], proposed.state, /Only Rachel Moreno/); refused([[LM2, "proposal.decline", { id, ...SAME, reason: NO }]], proposed.state, /Only Rachel Moreno/);
  refused([[LM, "proposal.withdraw", { id }]], proposed.state, /Only the person who proposed/); refused([[{ role: "underwriter", user: "EMP-102" }, "proposal.withdraw", { id }]], proposed.state, /Only the person who proposed/);
});
await t("Role and authority are checked when the approver is named and again when they confirm", () => {
  refused([[UW, "decision.review", propose({ secondApprover: "EMP-203" })]], base, /exceeds the second approver's authority/); refused([[UW, "decision.review", propose({ secondApprover: "EMP-402" })]], base, /must be a lending manager/);
  refused([[{ role: "underwriter", user: "EMP-201" }, "proposal.confirm", { id, ...SAME }]], proposed.state, /Your role cannot/);
  // The amount changed after the proposal was made and is now above the approver's limit.
  const s = D.forkState(proposed.state); const raised = { ...s.loanById.get(big.id), amount: 200_000 }; s.loans[s.loans.findIndex((l) => l.id === big.id)] = raised; s.loanById.set(big.id, raised);
  refused([[LM, "proposal.confirm", { id, ...SAME }]], s, /exceeds the second approver's authority/); run([[LM, "proposal.decline", { id, ...SAME, reason: NO }]], s);
});
await t("A proposal is answered once, blocks another review while it waits, and expires", () => {
  refused([[UW, "decision.review", propose()]], proposed.state, /waiting for Rachel Moreno/);
  for (const [who, type, extra] of [[LM, "proposal.confirm", SAME], [LM, "proposal.decline", { ...SAME, reason: NO }], [UW, "proposal.withdraw", {}]]) {
    const done = run([[who, type, { id, ...extra }]], proposed.state);
    for (const [w2, t2, x2] of [[LM, "proposal.confirm", SAME], [LM, "proposal.decline", { ...SAME, reason: NO }], [UW, "proposal.withdraw", {}]]) refused([[w2, t2, { id, ...x2 }]], done.state, /already/);
  }
  const end = proposed.last.expiresAt; assert.equal(end - proposed.last.at, D.APPROVAL_HOURS * HOUR); assert.equal(D.proposalStatus(proposed.last, end), "open"); assert.equal(D.proposalStatus(proposed.last, end + 1), "expired");
  run([[LM, "proposal.confirm", { id, ...SAME }, end]], proposed.state); for (const [w, ty, x] of [[LM, "proposal.confirm", SAME], [LM, "proposal.decline", { ...SAME, reason: NO }], [UW, "proposal.withdraw", {}]]) refused([[w, ty, { id, ...x }, end + 1]], proposed.state, /expired/);
  const next = run([[UW, "decision.review", propose(), end + 1]], proposed.state); assert.equal(next.last.recorded, "open"); assert.equal(D.approvalsView(next.state, end + 1).counts.expired, 1); assert.equal(next.loan(big.id).final, "pending");
});
await t("The record states where both steps came from and never presents one demo visit as two people", () => {
  for (const [origin, re] of [["demo_same_visit", /same demo visit, so this does not show that two people took part/], ["demo_separate_visits", /not verified people/], ["signed_in", /own signed-in session/]]) {
    const r = run([[LM, "proposal.confirm", { id, origin }]], proposed.state); assert.match(r.events[0].summary, re);
    const text = JSON.stringify(D.reconstruct ? D.reconstruct(r.state, r.loan(big.id), () => true) : D.examItemView(r.state, "loan", big.id, r.state.eventsByLoan.get(big.id))); assert.match(text, re, "reconstruction");
  }
  const none = run([[LM, "proposal.confirm", { id }]], proposed.state); assert.match(none.events[0].summary, /not known/);
});
await t("Replay of proposals and answers gives the same state; roles without borrower detail get no free text", () => {
  const r = run([[UW, "decision.review", propose()], [LM, "proposal.confirm", { id, ...SAME, note: "Checked the reserves." }], [UW, "decision.review", propose({ loanId: outside.id })]]);
  const copy = D.replayActions(base, JSON.parse(JSON.stringify(r.list))); assert.equal(D.canonical(D.comparableState(copy).proposals), D.canonical(D.comparableState(r.state).proposals)); assert.deepEqual(copy.skipped, []); assert.equal(copy.proposals.length, 2);
  assert.ok(!base.proposals.length); const ex = JSON.stringify(D.scopeState(r.state, "executive").proposals); assert.ok(!ex.includes(WHY) && !ex.includes("Checked the reserves")); assert.ok(D.viewAccess("executive", "approvals")); assert.ok(D.viewAccess("external_examiner", "approvals"));
  assert.deepEqual(D.shellView(D.scopeState(r.state, "executive"), D.accessFor("executive"), {}).approvals, {});
});

// ---------------------------------------------------------------- with a local database
const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
if (!url || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) console.log("SKIP  database tests (no local DATABASE_URL)");
else {
  const { withTenant } = await import("../server/db.js");
  let who = null; const h = createHandler({ session: async () => who, limiter: async () => true });
  const visit = () => randomUUID();
  const session = (actor, familyId, isDemo = true) => ({ tenant: "crfcu", isDemo, sessionId: randomUUID(), familyId, userName: "Test", elevatedUntil: null, ...actor });
  async function post(as, type, payload, key = randomUUID()) {
    const req = Readable.from([Buffer.from(JSON.stringify({ type, payload, key }))]); Object.assign(req, { method: "POST", headers: { "content-type": "application/json", host: "localhost", origin: "http://localhost", "x-lt-request": "1" } });
    let out = ""; const res = { statusCode: 0, setHeader() {}, end(b) { out = b; } }; who = as; await h(req, res); return { status: res.statusCode, body: JSON.parse(out) };
  }
  const ds = makeDataset({ domain: D }); const loan = async (x = big.id) => (await ds.state("crfcu")).state.loanById.get(x);
  const start = async () => { await resetDemoWorkspaces({ tenants: ["crfcu"], actor: "test", reason: "test run" }); };
  const make = async (as, over) => { const r = await post(as, "decision.review", propose(over)); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.result.proposalId; };
  const row = async (actionId) => withTenant("app", "crfcu", async (c) => (await c.query("SELECT * FROM lt.actions WHERE action_id = $1", [actionId])).rows[0]);
  await start();

  await t("DB: one demo visit playing both people is recorded as such; the ledger holds both steps under their own names", async () => {
    const v = visit(); const pid = await make(session(UW, v)); assert.equal((await loan()).final, "pending");
    assert.equal((await post(session(UW, v), "proposal.confirm", { id: pid })).status, 403); assert.equal((await post(session(LM, v), "proposal.confirm", { id: pid, origin: "signed_in" })).status, 400, "the browser cannot state the origin");
    const r = await post(session(LM, v), "proposal.confirm", { id: pid }); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal((await loan()).final, "approved");
    assert.equal((await row(r.body.id)).payload.origin, "demo_same_visit"); const evs = (await ds.eventsForLoan("crfcu", big.id)).filter((e) => e.chain); assert.equal(evs[0].actor, "EMP-101"); assert.ok(evs.slice(1).length >= 3 && evs.slice(1).every((e) => e.actor === "EMP-201")); assert.match(evs[1].summary, /same demo visit/);
    assert.equal((await ds.databaseVerification("crfcu")).ok, true);
  });
  await t("DB: two demo visits are recorded as separate visits of unverified personas", async () => {
    await start(); const pid = await make(session(UW, visit())); const r = await post(session(LM, visit()), "proposal.confirm", { id: pid }); assert.equal(r.status, 201); assert.equal((await row(r.body.id)).payload.origin, "demo_separate_visits");
  });
  await t("DB: a repeated confirmation records once; of simultaneous answers exactly one counts", async () => {
    await start(); const v = visit(); let pid = await make(session(UW, v)); const key = randomUUID(); const lm = session(LM, v);
    const a = await post(lm, "proposal.confirm", { id: pid }, key), b = await post(lm, "proposal.confirm", { id: pid }, key); assert.deepEqual([a.status, b.status], [201, 200]); assert.equal(b.body.id, a.body.id); assert.equal((await post(lm, "proposal.confirm", { id: pid })).status, 422);
    await start(); pid = await make(session(UW, v)); const all = await Promise.all([post(lm, "proposal.confirm", { id: pid }), post(lm, "proposal.decline", { id: pid, reason: NO }), post(lm, "proposal.confirm", { id: pid })]);
    assert.deepEqual(all.map((x) => x.status).sort(), [201, 422, 422]);
  });
  await t("DB: people signed in with SSO: a second approver is always needed, an account without a limit cannot be one, and demo personas cannot answer for them", async () => {
    await start(); const sso = (role, n) => session({ role, user: "SSO-" + n.repeat(20) }, visit(), false); const uw = sso("underwriter", "A");
    const small = pending.find((l) => l.policyPass && l.amount <= 35_000).id; const no = await post(uw, "decision.review", { ...propose({ loanId: small }), secondApprover: undefined }); assert.equal(no.status, 422); assert.match(no.body.message, /no approval limit on record/);
    const pid = await make(uw); const other = await post(sso("lending_manager", "B"), "proposal.confirm", { id: pid }); assert.equal(other.status, 422);
    const demo = await post(session(LM, visit()), "proposal.confirm", { id: pid }); assert.equal(demo.status, 422); assert.match(demo.body.message, /cannot answer each other's/); assert.equal((await loan()).final, "pending");
    assert.equal((await post(uw, "proposal.withdraw", { id: pid })).status, 201); assert.equal((await loan()).final, "pending");
  });
  await t("DB: the expiry in the database is the same as in the application", async () => {
    const x = await withTenant("app", "crfcu", async (c) => (await c.query("SELECT prosrc FROM pg_proc WHERE oid = 'lt.second_approval_window()'::regprocedure")).rows[0].prosrc); assert.match(x, new RegExp(`'${D.APPROVAL_HOURS} hours'`));
  });
  await start();
}

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} second-approval tests passed`);
process.exit(fail ? 1 : 0);
