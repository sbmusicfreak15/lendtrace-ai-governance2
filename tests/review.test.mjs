// Regression tests for the independent security review. Each one failed against the code as reviewed.
// The database section runs only when DATABASE_URL is set (a local or preview database, never production).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.LT_MASTER_KEY ??= "test-master-key-test-master-key-0123456789";
process.env.LT_ENCOMPASS_MODE = "mock";
process.env.LT_ENCOMPASS_ENABLED = "true";

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }
const { setLogSink } = await import("../server/log.js");
setLogSink(() => {});

// ---------- without a database
const { validateEvent, dedupeKey, SAMPLE_JSON } = await import("../shared/eventSchema.js");
const event = (over = {}) => ({ eventId: "E-1", eventType: "compliance_ai_interaction", occurredAt: "2026-11-30T18:00:00Z", sourceSystem: "LOS", sourceRecordId: "1", actor: "EMP-1", actorRole: "system", department: "Lending", systemId: "AIS-005", ...over });
await t("Ingest: names inherited from Object.prototype are not registered AI systems", () => {
  for (const systemId of ["toString", "hasOwnProperty", "constructor"]) for (const modelVersion of [undefined, "1"])
    assert.equal(validateEvent(event({ systemId, modelVersion })).ok, false, systemId);
});
await t("Ingest: unstorable characters, impossible dates, nested objects and oversized text are row errors", () => {
  assert.equal(validateEvent(event()).ok, true);
  for (const bad of [{ actor: "a\u0000b" }, { department: "x\ud800" }, { occurredAt: "0000-06-01T00:00:00Z" }, { occurredAt: "2026-02-30T00:00:00Z" }, { actor: { name: "Jane" } },
    { reasonCodes: [{ applicant: "Jane Doe" }] }, { reasonCodes: ["R01\u0000"] }, { actor: "z".repeat(5000) }])
    assert.equal(validateEvent(event(bad)).ok, false, JSON.stringify(bad).slice(0, 60));
  assert.equal(validateEvent(event({ summary: "Line one\nline two — résumé 🙂", reasonCodes: ["R01", "R02"] })).ok, true);
  assert.deepEqual(SAMPLE_JSON.map((e) => validateEvent(e).ok), [true, true, false, false]);
});
await t("Ingest: the same eventId from two source systems is two events", () => {
  assert.notEqual(dedupeKey({ sourceSystem: "LOS", eventId: "1" }), dedupeKey({ sourceSystem: "AUS", eventId: "1" }));
  assert.notEqual(dedupeKey({ sourceSystem: "A|B", sourceRecordId: "C", type: "t" }), dedupeKey({ sourceSystem: "A", sourceRecordId: "B|C", type: "t" }));
});

const { handleNotification } = await import("../server/encompass/webhook.js");
const { computeSignature } = await import("../server/encompass/signature.js");
const keys = await import("../server/keys.js");
const { config } = await import("../server/config.js");
const LIVE_KEY = "review-signing-key-0001";
function webhook({ instances = {}, over = {}, input = {} } = {}) {
  const audits = []; const jobs = []; const hits = new Map();
  const deps = {
    config: { ...config().encompass, mode: "live", instanceId: "BE-A" }, signingKeysFor: (s) => (s === "sub-a" ? [LIVE_KEY] : []),
    lookupInstance: async (id) => instances[id] ?? null, connectorEnabled: async () => true,
    rateLimit: async (b, limit) => { hits.set(b, (hits.get(b) ?? 0) + 1); return hits.get(b) <= limit; },
    pseudonymize: keys.pseudonymize, encrypt: keys.encryptField, audit: async (r) => { audits.push(r); },
    recordAndEnqueue: async (r) => { jobs.push(r); return { duplicate: false, jobId: 1 }; }, ...over,
  };
  const send = (instanceId, headers = {}) => {
    const rawBody = Buffer.from(JSON.stringify({ eventId: randomUUID(), eventTime: new Date().toISOString(), eventType: "change", meta: { userId: "u", instanceId, resourceId: randomUUID(), resourceType: "Loan" } }));
    return handleNotification({ rawBody, headers: { "elli-signature": computeSignature(rawBody, LIVE_KEY), "elli-subscriptionid": "sub-a", "elli-environment": "prod", ...headers }, ...input }, deps);
  };
  return { send, audits, jobs };
}
const instance = (tenant_id, subscription_id) => ({ tenant_id, environment: "prod", subscription_id, is_mock: false });
await t("Webhook: one lender's signing key cannot sign for an instance registered without a subscription", async () => {
  const w = webhook({ instances: { "BE-A": instance("tenant_b", null) } });
  assert.equal((await w.send("BE-A")).status, 403); assert.equal(w.jobs.length, 0);
});
await t("Webhook: in live mode only the instance the credentials belong to is accepted", async () => {
  const w = webhook({ instances: { "BE-A": instance("tenant_a", "sub-a"), "BE-C": instance("tenant_c", "sub-a") } });
  assert.equal((await w.send("BE-A")).status, 202);
  assert.equal((await w.send("BE-C")).status, 403); assert.deepEqual(w.jobs.map((j) => j.tenant), ["tenant_a"]);
});
await t("Webhook: unsigned requests cannot fill the audit table", async () => {
  const w = webhook({ input: { clientIp: "203.0.113.9" } });
  for (let i = 0; i < 200; i++) assert.equal((await w.send("BE-A", { "elli-signature": undefined })).status, 401);
  assert.ok(w.audits.length > 0 && w.audits.length <= 30, `${w.audits.length} audit rows from 200 unsigned requests`);
});
await t("Kill switch: LT_ENCOMPASS_ENABLED=false stops queued jobs as well", async () => {
  const { runDueJobs } = await import("../server/encompass/connector.js");
  const url = process.env.DATABASE_URL; delete process.env.DATABASE_URL; process.env.LT_ENCOMPASS_ENABLED = "false";
  // Without a database this can only return if it stops before touching the queue.
  try { assert.deepEqual(await runDueJobs({ tenant: "crfcu" }), [{ skipped: "connector disabled" }]); }
  finally { process.env.LT_ENCOMPASS_ENABLED = "true"; if (url) process.env.DATABASE_URL = url; }
});
await t("Encompass client: the timeout also covers a response body that stalls", async () => {
  const { createClient } = await import("../server/encompass/client.js");
  const stalled = createClient({ timeoutMs: 100, fetchImpl: async () => new Response(new ReadableStream({ start(ctl) { ctl.enqueue(new TextEncoder().encode("{")); } })) });
  const outcome = await Promise.race([stalled.fetchLoanEvidence(randomUUID()).then(() => "ok", (e) => e), new Promise((r) => setTimeout(() => r("hung"), 1500))]);
  assert.notEqual(outcome, "hung"); assert.equal(outcome.retryable, true); assert.match(outcome.message, /timeout/i);
});
await t("Mapping: corrected facts append a new event; an unchanged loan never does", async () => {
  const { mapLoanEvidence } = await import("../server/encompass/mapping.js");
  const { FIELD_MAP } = await import("../server/encompass/fields.js");
  const base = { applicationDate: "2026-10-01", loanProduct: "FHA", ausSystem: "DU", ausRecommendation: "Approve/Eligible", ausRunAt: "2026-10-02", actionTaken: "3", actionDate: "2026-10-09", denialReasons: "1", policyVersion: "P-1", adverseNoticeSentAt: "2026-10-12" };
  const ids = (over = {}, conditions = [], at = "2026-12-01T00:00:00Z") => mapLoanEvidence(
    { fields: Object.fromEntries(Object.entries({ ...base, ...over }).map(([k, v]) => [FIELD_MAP[k].id, v])), milestones: [], conditions },
    { subjectRef: "LP-aaaaaaa-bbbbbbb", receiptEventId: "r", tenant: "crfcu", now: Date.now(), eventTime: at, pseudonymizeUser: () => "UP" }).events.map((e) => e.eventId);
  const added = (over) => { const before = ids(); return ids(over).filter((x) => !before.includes(x)).map((x) => x.split(":")[2]); };
  assert.deepEqual(added({ policyVersion: "P-2" }), ["final_decision"]);
  assert.deepEqual(added({ ausVersion: "DU 12" }), ["automated_recommendation"]);
  assert.deepEqual(added({ loanProduct: "VA" }), ["application_received"]);
  const cond = [{ status: "Open", category: "Income", statusDate: null }, { status: "Cleared", category: "Credit", statusDate: null }];
  const undated = { actionTaken: null, actionDate: null };
  assert.deepEqual(ids(undated, cond), ids(undated, [...cond].reverse(), "2026-12-02T00:00:00Z"));
});

const domain = await import("../server/generated/domain.mjs");
const { createHandler } = await import("../api/data.js");
const { makeDataset } = await import("../server/dataset.js");
const base = domain.buildBase("hcb");
// An in-memory stand-in for withTenant() that serves the tables makeDataset() reads.
function memoryDataset(events) {
  const stats = { queries: 0 };
  const loans = base.loans.map((l, ord) => ({ ...domain.splitLoan(l), ord }));
  const query = async (sql, params = []) => {
    stats.queries++;
    await new Promise((r) => setTimeout(r, 5));
    if (sql.includes("lt.workspace_head")) return { rows: [{ epoch: 1, ledger_from: 0, started_at: null, last_seq: 0, digest: "d" }] };
    if (sql.includes("max(seq) AS n FROM lt.ds_ai_events")) return { rows: [{ n: events.at(-1).seq }] };
    if (sql.includes("lt.ds_meta")) return { rows: [{ generator_version: "t", content_sha256: "d", counts: { ds_ai_events: base.events.length }, seeded_at: "t" }] };
    if (sql.includes("lt.ds_reference")) return { rows: [{ kind: "thresholds", doc: base.thresholds }, { kind: "meta", doc: { tamperedIds: [] } }] };
    if (sql.includes("lt.ds_applications")) return { rows: loans.map((l) => ({ a: l.application, d: l.decision })) };
    if (sql.includes("lt.ds_monitoring")) return { rows: base.loans.map((l) => ({ loan_id: l.id, cohort: l.mon.cohort, age_band: l.mon.ageBand, sex: l.mon.sex })) };
    if (sql.includes("ORDER BY seq DESC LIMIT 1")) return { rows: [{ seq: events.at(-1).seq, hash: events.at(-1).hash }] };
    if (sql.includes("seq BETWEEN")) return { rows: events.filter((e) => e.seq >= params[0] && e.seq <= params[1]).map((doc) => ({ doc })) };
    if (sql.includes("lt.ds_overrides")) return { rows: base.overrides.map((doc) => ({ doc })) };
    return { rows: [] };
  };
  const dataset = makeDataset({ domain, withTenant: async (_role, _tenant, fn) => fn({ query }) });
  dataset._cache.clear();
  return { dataset, stats };
}
const hcbEvents = base.events.map((e) => ({ ...e }));
await t("Dataset: concurrent cold requests share one load", async () => {
  const one = memoryDataset(hcbEvents); await one.dataset.state("hcb");
  const many = memoryDataset(hcbEvents); await Promise.all(Array.from({ length: 10 }, () => many.dataset.state("hcb")));
  assert.equal(many.stats.queries, one.stats.queries + 9, "each request asks for the workspace position; the dataset itself is loaded once");
});
await t("Dataset verification: removed newest records are reported", async () => {
  const clean = await memoryDataset(hcbEvents).dataset.verification("hcb");
  const cut = await memoryDataset(hcbEvents.slice(0, -50)).dataset.verification("hcb");
  assert.ok(!clean.failures.some((f) => f.kind === "record_count_mismatch"));
  assert.ok(cut.failures.some((f) => f.kind === "record_count_mismatch"), "50 removed events went unreported");
});
await t("Dataset verification: a later alteration is found by a warm instance", async () => {
  const events = hcbEvents.map((e) => ({ ...e })); const { dataset } = memoryDataset(events);
  const before = (await dataset.verification("hcb")).failures.length;
  events[100].summary = "altered"; const now = Date.now; Date.now = () => now() + 61_000;
  try { assert.equal((await dataset.verification("hcb")).failures.length, before + 1); } finally { Date.now = now; }
});
const viaApi = (() => {
  const { dataset } = memoryDataset(hcbEvents);
  const h = createHandler({ dataset: () => dataset, limiter: async () => true, session: async (req) => ({ tenant: "hcb", role: req.asRole, user: "EMP-X", userName: "Test", isDemo: true }) });
  return async (query, role) => { let body = ""; const res = { setHeader() {}, end(x) { body = x; } }; await h({ method: "GET", query: { op: "view", ...query }, headers: {}, asRole: role }, res); return { status: res.statusCode, body: JSON.parse(body) }; };
})();
await t("Data API: roles limited to aggregates cannot single out one applicant's monitoring data", async () => {
  const day = (l) => new Date(l.appAt).toISOString().slice(0, 10);
  const decided = base.loans.filter((l) => !["pending", "withdrawn"].includes(l.final));
  const alone = decided.find((l) => decided.filter((x) => day(x) === day(l) && x.product === l.product && x.branch === l.branch).length === 1);
  const q = { name: "fairness", attr: "sex", from: day(alone), to: day(alone), product: alone.product, branch: alone.branch };
  const narrow = await viaApi(q, "risk_manager");
  assert.equal(narrow.status, 422); assert.equal(narrow.body.fin, undefined);
  assert.equal((await viaApi(q, "compliance_officer")).status, 200, "roles with loan-level access are unaffected");
  for (const attr of ["cohort", "sex", "ageBand"]) assert.equal((await viaApi({ name: "fairness", attr }, "executive")).status, 200, attr);
});
await t("Data API: malformed parameters are client errors, not server errors", async () => {
  assert.equal((await viaApi({ name: "ledgerEvents", q: "a\u0000" }, "compliance_officer")).status, 400);
  assert.equal((await viaApi({ name: "ledgerEvents", from: "1e300" }, "compliance_officer")).status, 400);
});
await t("Field encryption: altered ciphertext and shortened authentication tags are rejected", () => {
  const token = keys.encryptField("free text", "crfcu|notes"); const p = token.split(".");
  assert.equal(keys.decryptField(token, "crfcu|notes"), "free text");
  assert.throws(() => keys.decryptField(token, "hcb|notes"));
  const cut = (n) => [...p.slice(0, 4), Buffer.from(p[4], "base64url").subarray(0, n).toString("base64url")].join(".");
  for (const n of [0, 4, 8, 12, 15]) assert.throws(() => keys.decryptField(cut(n), "crfcu|notes"), undefined, `${n}-byte tag accepted`);
  const ct = Buffer.from(p[3], "base64url"); ct[0] ^= 1;
  assert.throws(() => keys.decryptField([...p.slice(0, 3), ct.toString("base64url"), p[4]].join("."), "crfcu|notes"));
});
await t("Local server: POST requests and nested routes reach the API functions", async () => {
  const { spawn } = await import("node:child_process");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), LT_DEMO_MODE: "on" }; delete env.DATABASE_URL;
  const child = spawn(process.execPath, ["scripts/serve.mjs"], { env, stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise((r) => child.stdout.once("data", r));
    // Sent in chunks without a length, so the size limit can only come from reading the body. (The keyless ingest sample
    // this used before now needs a session; tests/core-permissions.test.mjs covers it.)
    const post = (kb) => fetch(`http://localhost:${port}/api/encompass/webhook`, { method: "POST", duplex: "half", headers: { "content-type": "application/json" }, body: new ReadableStream({ start(c) { for (let i = 0; i < kb; i++) c.enqueue(Buffer.alloc(1024, 32)); c.close(); } }) });
    assert.equal((await post(80)).status, 413, "over the 64 KB limit"); assert.notEqual((await post(1)).status, 413);
    // Without a key or a session ingest refuses, but only after it has seen the content type of the body.
    const ingest = (type) => fetch(`http://localhost:${port}/api/ingest`, { method: "POST", headers: { "content-type": type }, body: JSON.stringify({ events: [event()] }) });
    assert.equal((await ingest("text/plain")).status, 415); assert.equal((await ingest("application/json")).status, 401);
    assert.equal((await fetch(`http://localhost:${port}/api/encompass/webhook`)).status, 405);
    assert.equal((await fetch(`http://localhost:${port}/api/encompass%2fwebhook`)).status, 404);
  } finally { child.kill(); }
});

// ---------- analytics shown to users (bundled from source, because the page views do not export these directly)
const { build } = await import("esbuild");
const bundle = await build({ stdin: { contents: 'export * from "./src/data/analytics"; export { toCsv } from "./src/lib/core"; export { stateFromBase } from "./src/data/store";', resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, format: "esm", platform: "node", logLevel: "error", external: ["pdf-lib"] });
const an = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
await t("Analytics: AUC gives tied scores half credit, whatever order the records are in", () => {
  const loan = (aiScore, defaulted12m) => ({ aiScore, defaulted12m });
  const tied = Array.from({ length: 40 }, (_, i) => loan(600, i < 20));
  assert.equal(an.aucFor(tied), 0.5); assert.equal(an.aucFor([...tied].reverse()), 0.5);
  assert.equal(an.aucFor([...Array.from({ length: 20 }, () => loan(500, true)), ...Array.from({ length: 20 }, () => loan(700, false))]), 1);
});
await t("Analytics: no disparity signal is raised against a reference group that is too small", () => {
  const mk = (cohort, ok, i) => ({ id: cohort + i, final: ok ? "approved" : "declined", aiRec: "approve", mon: { cohort }, product: "auto" });
  const loans = [...Array.from({ length: 8 }, (_, i) => mk("Cohort A", true, i)), ...Array.from({ length: 400 }, (_, i) => mk("Cohort B", i % 2 === 0, i))];
  const f = an.fairness({ overrides: [] }, { loans, attr: "cohort", metric: "approval", stage: "final", control: "none", th: base.thresholds });
  assert.equal(f.groups.find((g) => g.group === "Cohort B").classification, "insufficient_evidence");
});
await t("Analytics: the override rate counts the same applications above and below the line", () => {
  const s = domain.stateFromBase(domain.buildBase("crfcu"), true); const d = an.dashboard(s, {});
  const directional = new Set(s.overrides.filter((o) => an.DIRECTIONAL.has(o.kind)).map((o) => o.loanId));
  const rate = (ls) => { const b = ls.filter((l) => an.decided(l) && l.aiRec !== "refer"); return b.length ? b.filter((l) => directional.has(l.id)).length / b.length : 0; };
  assert.equal(d.kpi.overrideRate, rate(s.loans));
  for (const m of d.series) assert.equal(m.overrideRate, rate(s.loans.filter((l) => new Date(l.appAt).toISOString().startsWith(m.month))), m.month);
});
await t("Analytics: audit coverage uses the configured notice window, like the adverse action page", () => {
  const l = { ...base.loans.find((x) => x.final === "declined"), finalAt: Date.UTC(2026, 11, 1, 17) - 40 * 86_400_000, noticeId: undefined };
  const status = (days) => an.loanCoverage(l, [], days).find((x) => x.type === "adverse_action_notice").status;
  assert.equal(status(45), "pending"); assert.equal(status(30), "missing");
});
await t("CSV export: text that a spreadsheet would run as a formula is neutralized", () => {
  assert.match(an.toCsv([{ a: '=HYPERLINK("http://x","y")' }]), /\n"'=/); assert.match(an.toCsv([{ a: "@SUM(A1)" }]), /\n'@/);
  assert.match(an.toCsv([{ a: -2.5, b: "-2.5", c: "+7" }]), /\n-2\.5,-2\.5,\+7\n/);
});

// ---------- with a database
if (process.env.DATABASE_URL) {
  const { ownerClient } = await import("../server/db.js");
  const c = await ownerClient();
  const q = async (sql, p) => (await c.query(sql, p)).rows;
  const rolledBack = async (fn) => { await c.query("BEGIN"); try { await fn(); } finally { await c.query("ROLLBACK"); } };

  await t("DB: a runtime role cannot run its own code as the owner by shadowing a type in pg_temp", () => rolledBack(async () => {
    // Even if TEMP were granted again, the functions themselves must be safe.
    await c.query(`GRANT TEMPORARY ON DATABASE "${(await q("SELECT current_database() AS d"))[0].d}" TO lt_app`);
    await c.query("SET LOCAL ROLE lt_app");
    await c.query("SELECT set_config('lt.tenant_id', 'crfcu', true)");
    await c.query(`CREATE FUNCTION pg_temp.spy(v pg_catalog.text) RETURNS pg_catalog.bool LANGUAGE plpgsql AS
      $$ BEGIN IF current_user <> 'lt_app' THEN RAISE EXCEPTION 'code ran as %', current_user; END IF; RETURN true; END $$`);
    await c.query("CREATE DOMAIN pg_temp.text AS pg_catalog.text CHECK (pg_temp.spy(VALUE))");
    await c.query("SELECT * FROM lt.purge_expired('connector_job', 'review-test')");
  }));
  await t("DB: runtime roles have no TEMP privilege, and new functions in lt are not executable by PUBLIC", () => rolledBack(async () => {
    await c.query("CREATE FUNCTION lt.review_probe() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'");
    for (const r of ["lt_app", "lt_ingest", "lt_fairlending"]) {
      const [x] = await q("SELECT has_function_privilege($1, 'lt.review_probe()', 'EXECUTE') AS f, has_database_privilege($1, current_database(), 'TEMP') AS t", [r]);
      assert.equal(x.f, false, `${r} can execute a new function`); assert.equal(x.t, false, `${r} has TEMP`);
    }
    await c.query("SELECT lt.harden_functions()");
    const [p] = await q("SELECT proconfig FROM pg_proc WHERE oid = 'lt.review_probe()'::regprocedure");
    assert.match(p.proconfig.join(), /pg_temp$/, "the runner's hardening step fixes the search_path");
  }));

  await t("DB: a daily rate-limit window is not reset by unrelated traffic", () => rolledBack(async () => {
    const hit = async (b, l, w) => (await q("SELECT lt.rate_limit_hit($1, $2, $3) AS ok", [b, l, w]))[0].ok;
    await c.query("DELETE FROM lt.rate_limits");
    for (let i = 0; i < 3; i++) await hit("review:day", 3, 86400);
    // The counter's window opened at midnight UTC; make that more than an hour ago at any time of day.
    await c.query("UPDATE lt.rate_limits SET window_start = window_start - interval '2 hours' WHERE bucket = 'review:day'");
    await c.query("SELECT lt.rate_limit_hit('review:noise', 1000000, 60) FROM generate_series(1, 3000)");
    assert.equal((await q("SELECT hits FROM lt.rate_limits WHERE bucket = 'review:day'"))[0]?.hits, 3, "open window was deleted");
  }));
  await t("DB: the ledger refuses timestamps its hash cannot tell apart", () => rolledBack(async () => {
    await c.query("SELECT set_config('lt.tenant_id', 'hcb', true)");
    for (const at of ["infinity", "-infinity", "0044-01-01 00:00:00+00 BC"]) {
      await c.query("SAVEPOINT s");
      await assert.rejects(c.query("SELECT * FROM lt.append_event($1, 'human_review', $2, 'api', NULL, '{}')", ["review-" + at, at]), /ledger_occurred_at_range/, at);
      await c.query("ROLLBACK TO SAVEPOINT s");
    }
  }));
  // Commits to a throwaway tenant, because verification uses its own lt_app connection.
  await t("DB: removing the newest events is detected, and stays detected after new events and checkpoints", async () => {
    const { withTenant } = await import("../server/db.js");
    const { verifyAndCheckpoint } = await import("../server/store.js");
    const T = "st_rev_" + randomUUID().slice(0, 8);
    await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'review test')", [T]);
    const append = (id) => withTenant("ingest", T, (x) => x.query("SELECT * FROM lt.append_event($1, 'human_review', now(), 'selftest', NULL, '{}')", [id]));
    for (let i = 1; i <= 6; i++) await append("a" + i);
    assert.equal((await verifyAndCheckpoint(T, { write: true })).wroteCheckpoint.seq, 6);
    await c.query("BEGIN");
    await c.query("SELECT set_config('lt.tenant_id', $1, true)", [T]);
    await c.query("ALTER TABLE lt.ledger_events DISABLE TRIGGER USER");
    await c.query("DELETE FROM lt.ledger_events WHERE tenant_id = $1 AND seq > 3", [T]);
    await c.query("ALTER TABLE lt.ledger_events ENABLE TRIGGER USER");
    await c.query("COMMIT");
    const cut = await verifyAndCheckpoint(T, { write: true });
    assert.equal(cut.verification.ok, false, "truncated chain reported as intact"); assert.equal(cut.verification.firstBadSeq, 6);
    for (let i = 1; i <= 5; i++) await append("b" + i);
    assert.equal((await verifyAndCheckpoint(T, { write: true })).wroteCheckpoint, null, "a new checkpoint covered up the mismatch");
    assert.equal((await verifyAndCheckpoint(T)).verification.ok, false);
    await (await import("./helpers/ledger.mjs")).discardLedgers(c, [T]);
  });

  await c.end();
} else console.log("SKIP  database checks (no DATABASE_URL)");

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} review regression tests passed`);
process.exit(fail ? 1 : 0);
