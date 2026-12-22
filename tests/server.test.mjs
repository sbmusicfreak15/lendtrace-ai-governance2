// Server security tests that need no database: signatures, notification validation, webhook decision flow (with
// in-memory fakes), SSRF allowlist, body limits, strict JSON, redaction, encryption, pseudonymization, API keys,
// field minimization, mapping and backoff, and the dataset API's access rules and seed plan.
// Database behaviour (RLS, ledger, retention, dataset isolation) is covered by /api/selftest.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.LT_MASTER_KEY = "test-master-key-test-master-key-0123456789";
process.env.LT_ENCOMPASS_MODE = "mock";
process.env.LT_ENCOMPASS_ENABLED = "true";

const { computeSignature, verifySignature } = await import("../server/encompass/signature.js");
const { validateNotification, validateConditions } = await import("../server/encompass/notification.js");
const { handleNotification } = await import("../server/encompass/webhook.js");
const { assertAllowedUrl, createClient, loanPath, SsrfError } = await import("../server/encompass/client.js");
const { mockFetch } = await import("../server/encompass/mock.js");
const { mapLoanEvidence } = await import("../server/encompass/mapping.js");
const { fieldIdsToRequest, FIELD_MAP } = await import("../server/encompass/fields.js");
const { backoffSeconds, recordOutcome } = await import("../server/encompass/worker.js");
const { readRawBody, strictJsonParse, HttpError } = await import("../server/http.js");
const { redact, redactString, log, setLogSink } = await import("../server/log.js");
const keys = await import("../server/keys.js");
const { identifyCaller, parseApiKey } = await import("../server/auth.js");
const { config, signingKeysFor } = await import("../server/config.js");

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }

// ---------- helpers
const KEY = keys.mockSigningKey();
function notification(over = {}) {
  const guid = randomUUID();
  return { eventId: randomUUID(), eventTime: new Date(Date.now() - 1000).toISOString(), eventType: "change",
    meta: { userId: "lo.synthetic.01", instanceId: "BE-MOCK-0001", resourceId: guid, resourceType: "Loan", resourceRef: `/encompass/v3/loans/${guid}` }, ...over };
}
function signed(n, key = KEY) {
  const raw = Buffer.from(JSON.stringify(n));
  return { raw, headers: { "elli-signature": computeSignature(raw, key), "elli-subscriptionid": "sub-mock-0001", "elli-environment": "mock" } };
}
function fakeDeps(over = {}) {
  const receipts = new Set(); const audits = []; const jobs = [];
  const deps = {
    config: config().encompass,
    signingKeysFor: (sub) => signingKeysFor(sub, keys.mockSigningKey),
    lookupInstance: async (id) => (id === "BE-MOCK-0001" ? { tenant_id: "crfcu", environment: "mock", subscription_id: "sub-mock-0001", is_mock: true } : null),
    connectorEnabled: async () => true,
    rateLimit: async () => true,
    pseudonymize: keys.pseudonymize, encrypt: keys.encryptField,
    recordAndEnqueue: async (r) => { const k = r.tenant + ":" + r.eventId; if (receipts.has(k)) return { duplicate: true }; receipts.add(k); jobs.push(r); return { duplicate: false, jobId: jobs.length }; },
    audit: async (row) => { audits.push(row); },
    ...over,
  };
  return { deps, audits, jobs };
}

// ---------- signatures
await t("Signature: valid HMAC-SHA256 accepted", () => { const { raw, headers } = signed(notification()); assert.ok(verifySignature(raw, headers["elli-signature"], [KEY])); });
await t("Signature: tampered body rejected", () => { const { raw, headers } = signed(notification()); const t2 = Buffer.from(raw.toString().replace("change", "delete")); assert.equal(verifySignature(t2, headers["elli-signature"], [KEY]), false); });
await t("Signature: wrong key rejected; either of two rotation keys accepted", () => {
  const { raw, headers } = signed(notification());
  assert.equal(verifySignature(raw, headers["elli-signature"], ["another-key-another-key"]), false);
  assert.ok(verifySignature(raw, headers["elli-signature"], ["old-key-old-key-old", KEY]));
});
await t("Signature: malformed header values rejected without throwing", () => {
  const { raw } = signed(notification());
  for (const h of ["", "abc", "!!!!", "A".repeat(500), Buffer.alloc(16).toString("base64")]) assert.equal(verifySignature(raw, h, [KEY]), false);
});

// ---------- webhook decision flow
await t("Webhook: valid notification accepted and queued (202)", async () => {
  const { deps, jobs } = fakeDeps(); const { raw, headers } = signed(notification());
  const r = await handleNotification({ rawBody: raw, headers, requestId: "t" }, deps);
  assert.equal(r.status, 202); assert.equal(jobs.length, 1);
  assert.ok(!jobs[0].loanRefEnc.includes(JSON.parse(raw).meta.resourceId), "loan GUID stored encrypted");
  assert.match(jobs[0].subjectRef, /^LP-/);
});
await t("Webhook: replayed eventId acknowledged but not reprocessed (200 duplicate)", async () => {
  const { deps, jobs } = fakeDeps(); const { raw, headers } = signed(notification());
  await handleNotification({ rawBody: raw, headers }, deps);
  const r = await handleNotification({ rawBody: raw, headers }, deps);
  assert.equal(r.status, 200); assert.equal(r.body.status, "duplicate"); assert.equal(jobs.length, 1);
});
await t("Webhook: tampered body, wrong key, missing signature and unknown subscription → 401", async () => {
  const { deps, jobs, audits } = fakeDeps(); const n = notification(); const { raw, headers } = signed(n);
  const tampered = await handleNotification({ rawBody: Buffer.from(raw.toString().replace("change", "delete")), headers }, deps);
  const wrong = await handleNotification({ rawBody: raw, headers: { ...headers, "elli-signature": computeSignature(raw, "wrong-key-wrong-key") } }, deps);
  const missing = await handleNotification({ rawBody: raw, headers: { ...headers, "elli-signature": undefined } }, deps);
  const unknownSub = await handleNotification({ rawBody: raw, headers: { ...headers, "elli-subscriptionid": "sub-other" } }, deps);
  assert.deepEqual([tampered.status, wrong.status, missing.status, unknownSub.status], [401, 401, 401, 401]);
  assert.equal(jobs.length, 0); assert.ok(audits.length >= 3 && audits.every((a) => a.decision === "rejected"));
});
await t("Webhook: expired (stale) and future timestamps rejected", async () => {
  const { deps } = fakeDeps();
  const old = signed(notification({ eventTime: new Date(Date.now() - 2 * 3600_000).toISOString() }));
  const fut = signed(notification({ eventTime: new Date(Date.now() + 3600_000).toISOString() }));
  assert.equal((await handleNotification({ rawBody: old.raw, headers: old.headers }, deps)).status, 409);
  assert.equal((await handleNotification({ rawBody: fut.raw, headers: fut.headers }, deps)).status, 409);
});
await t("Webhook: unknown instance → 403 and logged without a tenant", async () => {
  const { deps, audits } = fakeDeps(); const n = notification(); n.meta.instanceId = "BE-UNKNOWN-1"; const { raw, headers } = signed(n);
  const r = await handleNotification({ rawBody: raw, headers }, deps);
  assert.equal(r.status, 403); assert.equal(audits.at(-1).tenant, null); assert.match(audits.at(-1).reason, /unknown_instance/);
});
await t("Webhook: malformed JSON, extra fields and non-Loan resources → 400", async () => {
  const { deps } = fakeDeps();
  const bad = Buffer.from("{not json"); const h1 = { ...signed(notification()).headers, "elli-signature": computeSignature(bad, KEY) };
  assert.equal((await handleNotification({ rawBody: bad, headers: h1 }, deps)).status, 400);
  const extra = signed({ ...notification(), callbackUrl: "https://evil.example" });
  assert.equal((await handleNotification({ rawBody: extra.raw, headers: extra.headers }, deps)).status, 400);
  const n = notification(); n.meta.resourceType = "Contact"; const c2 = signed(n);
  assert.equal((await handleNotification({ rawBody: c2.raw, headers: c2.headers }, deps)).status, 400);
});
await t("Webhook: kill switches (env and database) and rate limit return 503 with Retry-After", async () => {
  const { deps } = fakeDeps(); const { raw, headers } = signed(notification());
  const off = await handleNotification({ rawBody: raw, headers }, { ...deps, config: { ...deps.config, enabledByEnv: false } });
  const paused = await handleNotification({ rawBody: raw, headers }, { ...deps, connectorEnabled: async () => false });
  const limited = await handleNotification({ rawBody: raw, headers }, { ...deps, rateLimit: async () => false });
  assert.deepEqual([off.status, paused.status, limited.status], [503, 503, 503]);
  assert.ok(off.headers["retry-after"] && paused.headers["retry-after"] && limited.headers["retry-after"]);
});
await t("Webhook: a mock instance is refused when the connector runs in live mode", async () => {
  const { deps } = fakeDeps(); const { raw, headers } = signed(notification());
  const r = await handleNotification({ rawBody: raw, headers }, { ...deps, config: { ...deps.config, mode: "live" }, signingKeysFor: () => [KEY] });
  assert.equal(r.status, 403);
});

// ---------- input handling
await t("Body limit: oversized bodies rejected by declared length and by streamed size", async () => {
  const big = { headers: { "content-length": "999999" }, async *[Symbol.asyncIterator]() { yield Buffer.alloc(10); } };
  await assert.rejects(readRawBody(big, 1024), (e) => e instanceof HttpError && e.status === 413);
  const lying = { headers: { "content-length": "10" }, async *[Symbol.asyncIterator]() { for (let i = 0; i < 5; i++) yield Buffer.alloc(400); } };
  await assert.rejects(readRawBody(lying, 1024), (e) => e instanceof HttpError && e.status === 413);
});
await t("Strict JSON: rejects invalid UTF-8, __proto__ keys, scalars and deep nesting", () => {
  assert.throws(() => strictJsonParse(Buffer.from([0xff, 0xfe])), HttpError);
  assert.throws(() => strictJsonParse(Buffer.from('{"__proto__":{"x":1}}')), HttpError);
  assert.throws(() => strictJsonParse(Buffer.from("42")), HttpError);
  assert.throws(() => strictJsonParse(Buffer.from("[".repeat(20) + "]".repeat(20)), { maxDepth: 12 }), HttpError);
  assert.deepEqual(strictJsonParse(Buffer.from('{"a":[1,2]}')), { a: [1, 2] });
});

// ---------- SSRF
await t("SSRF: only https to allowlisted ICE hosts; credentials, ports, look-alikes and metadata IPs blocked", () => {
  for (const u of ["https://169.254.169.254/latest/meta-data", "http://api.elliemae.com/x", "https://api.elliemae.com.attacker.example/", "https://user:pw@api.elliemae.com/", "https://api.elliemae.com:8443/", "file:///etc/passwd", "https://localhost/"]) {
    assert.throws(() => assertAllowedUrl(u), SsrfError, u);
  }
  assert.equal(assertAllowedUrl("https://api.elliemae.com/encompass/v3/loans/x").hostname, "api.elliemae.com");
});
await t("SSRF: loan paths are built only from validated GUIDs (resourceRef is never used)", () => {
  assert.throws(() => loanPath("../../admin", "/fieldReader"), SsrfError);
  assert.throws(() => loanPath("https://evil.example/", ""), SsrfError);
  assert.match(loanPath("{6F9619FF-8B86-D011-B42D-00C04FC964FF}", "/milestones"), /^\/encompass\/v3\/loans\/6F9619FF-8B86-D011-B42D-00C04FC964FF\/milestones$/);
});
await t("SSRF: client refuses redirects and a non-allowlisted configured host", async () => {
  let seen = null;
  const client = createClient({ fetchImpl: async (url, init) => { seen = init.redirect; return mockFetch(url, init); } });
  await client.fetchLoanEvidence(randomUUID());
  assert.equal(seen, "error");
  process.env.LT_ENCOMPASS_API_HOST = "evil.example";
  try { assert.throws(() => createClient({ fetchImpl: mockFetch }), SsrfError); } finally { delete process.env.LT_ENCOMPASS_API_HOST; }
});
await t("Client: timeouts and 5xx are retryable; 4xx are not; oversized responses rejected", async () => {
  const slow = createClient({ timeoutMs: 50, fetchImpl: (url, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })))) });
  await assert.rejects(slow.fetchLoanEvidence(randomUUID()), (e) => e.retryable === true && /timeout/i.test(e.message));
  const c500 = createClient({ fetchImpl: mockFetch });
  await assert.rejects(c500.fetchLoanEvidence("deadbeef-0000-4000-8000-000000000000"), (e) => e.retryable === true && e.status === 500);
  await assert.rejects(c500.fetchLoanEvidence("f00dcafe-0000-4000-8000-000000000000"), (e) => e.retryable === false && e.status === 404);
  const huge = createClient({ fetchImpl: async (url, init) => (url.includes("token") ? mockFetch(url, init) : new Response("x".repeat(3 * 1024 * 1024), { status: 200 })) });
  await assert.rejects(huge.fetchLoanEvidence(randomUUID()), /too large/);
});

// ---------- data minimization, keys, redaction
await t("Minimization: identifier fields can never be requested; condition titles are dropped", () => {
  assert.ok(!fieldIdsToRequest().some((id) => ["4000", "4002", "65", "1402"].includes(id)));
  assert.throws(() => fieldIdsToRequest({ ...FIELD_MAP, x: { id: "65" } }), /identifier field/);
  const c = validateConditions([{ title: "Verify income for Jane Doe", status: "Open", category: "Income" }]);
  assert.ok(!JSON.stringify(c).includes("Jane"));
});
await t("Pseudonyms: stable within a tenant, different across tenants, GUID format-insensitive", () => {
  const g = randomUUID();
  const a1 = keys.pseudonymize("crfcu", "loan", g); const a2 = keys.pseudonymize("crfcu", "loan", "{" + g.toUpperCase() + "}");
  const b = keys.pseudonymize("hcb", "loan", g);
  assert.equal(a1, a2); assert.notEqual(a1, b); assert.ok(!a1.toLowerCase().includes(g.slice(0, 8)));
});
await t("Field encryption: AES-256-GCM round-trip, key id recorded, tampering and wrong context detected", () => {
  const ct = keys.encryptField("reviewer note: synthetic", "crfcu|notes");
  assert.match(ct, /^v1\.k1\./); assert.equal(keys.decryptField(ct, "crfcu|notes"), "reviewer note: synthetic");
  const parts = ct.split("."); parts[3] = Buffer.from("tampered").toString("base64url");
  assert.throws(() => keys.decryptField(parts.join("."), "crfcu|notes"));
  assert.throws(() => keys.decryptField(ct, "hcb|notes"), "ciphertext bound to tenant/column");
  process.env.LT_FIELD_KEY_ID = "k2";
  try { const ct2 = keys.encryptField("x", "a"); assert.match(ct2, /^v1\.k2\./); assert.equal(keys.decryptField(ct, "crfcu|notes"), "reviewer note: synthetic", "old key id still decrypts"); }
  finally { delete process.env.LT_FIELD_KEY_ID; }
});
await t("Redaction: secrets, tokens, API keys, GUIDs, SSNs and emails never reach logs", () => {
  const lines = []; setLogSink((l) => lines.push(l));
  const guid = randomUUID();
  log("error", `failed for loan ${guid} with key lt_0123456789ab_${"a".repeat(64)}`, {
    authorization: "Bearer abcdefghijklmnop", password: "hunter2-hunter2", clientSecret: "s3cr3t", ssn: "123-45-6789",
    note: "contact jane@example.com 123-45-6789", url: "postgres://neondb_owner:pw@host/db", payload: { resourceId: guid }, nested: { signingKey: "k" },
  });
  setLogSink((l) => console.log(l));
  const out = lines.join("\n");
  for (const s of [guid, "a".repeat(64), "abcdefghijklmnop", "hunter2", "s3cr3t", "123-45-6789", "jane@example.com", "neondb_owner:pw"]) assert.ok(!out.includes(s), "leaked " + s.slice(0, 12));
  assert.equal(redact({ token: "x" }).token, "[redacted]"); assert.match(redactString("Bearer zzzzzzzzzzzz"), /redacted/);
});

// ---------- API keys
await t("API keys: format checked, constant-time hash compare, revoked and wrong-role keys refused", async () => {
  const secret = "b".repeat(64); const key = `lt_0123456789ab_${secret}`;
  const row = { key_id: "k", tenant_id: "crfcu", secret_hash: keys.sha256Hex(secret), role: "integration", revoked: false, is_demo: false };
  const lookup = async (p) => (p === "0123456789ab" ? row : null);
  assert.equal(parseApiKey("lt_short"), null);
  assert.ok((await identifyCaller(key, lookup, { allowedRoles: ["integration"] })).ok);
  assert.equal((await identifyCaller(`lt_0123456789ab_${"c".repeat(64)}`, lookup, { allowedRoles: ["integration"] })).status, 401);
  assert.equal((await identifyCaller(`lt_ffffffffffff_${secret}`, lookup, { allowedRoles: ["integration"] })).status, 401);
  assert.equal((await identifyCaller(key, lookup, { allowedRoles: ["system_admin"] })).status, 403);
  assert.equal((await identifyCaller(key, async () => ({ ...row, revoked: true }), { allowedRoles: ["integration"] })).code, "credential_revoked");
});

// ---------- mapping
const ctx = (over = {}) => ({ subjectRef: "LP-test-ref", receiptEventId: "ev", now: Date.now(), eventTime: new Date().toISOString(), pseudonymizeUser: (u) => keys.pseudonymize("crfcu", "user", u), ...over });
const F = Object.fromEntries(Object.entries(FIELD_MAP).map(([k, v]) => [k, v.id]));
const evidence = (fields, uw = "uw.synthetic.01") => ({ fields, conditions: [], milestones: [{ name: "Underwriting", doneIndicator: Boolean(uw), completedAt: "2026-11-20T10:00:00Z", userId: uw, roleName: "Underwriter" }] });
await t("Mapping: AUS recommendation and human decision are separate events; divergence recorded as override", () => {
  const { events } = mapLoanEvidence(evidence({ [F.applicationDate]: "2026-11-01", [F.ausSystem]: "DU", [F.ausRecommendation]: "Approve/Eligible", [F.ausRunAt]: "2026-11-03T10:00:00Z", [F.ausVersion]: "DU 12", [F.actionTaken]: "3", [F.actionDate]: "2026-11-20", [F.denialReasons]: "1;3", [F.adverseNoticeSentAt]: "2026-11-25", [F.policyVersion]: "P1" }), ctx());
  const types = events.map((e) => e.eventType);
  assert.ok(types.includes("automated_recommendation") && types.includes("final_decision") && types.includes("human_override") && types.includes("adverse_action_notice"));
  const fd = events.find((e) => e.eventType === "final_decision");
  assert.equal(fd.payload.finalDecision, "declined"); assert.match(fd.payload.actor, /^UP-/); assert.notEqual(fd.payload.actor, "uw.synthetic.01");
});
await t("Mapping: missing evidence becomes explicit gaps, never invented values", () => {
  const { events, gaps } = mapLoanEvidence(evidence({ [F.applicationDate]: "2026-11-01", [F.actionTaken]: "3", [F.actionDate]: "2026-11-20" }, null), ctx());
  const g = gaps.map((x) => x.field);
  for (const f of ["ausRecommendation", "decisionMaker", "policyVersion", "adverseNoticeSentAt"]) assert.ok(g.includes(f), "gap " + f);
  const fd = events.find((e) => e.eventType === "final_decision");
  assert.equal(fd.payload.actor, "unidentified"); assert.equal(fd.payload.policyVersion, undefined); assert.equal(fd.payload.confidence, null);
  assert.ok(!events.some((e) => e.eventType === "adverse_action_notice"));
});
await t("Mapping: unmappable HMDA codes are reported, not coerced into a decision", () => {
  const { events, gaps } = mapLoanEvidence(evidence({ [F.applicationDate]: "2026-11-01", [F.actionTaken]: "5", [F.actionDate]: "2026-11-20" }), ctx());
  assert.ok(!events.some((e) => e.eventType === "final_decision")); assert.ok(gaps.some((x) => /no LendTrace decision equivalent/.test(x.message)));
});
await t("Mapping: event ids are stable for unchanged facts and change when facts change", () => {
  const f1 = { [F.applicationDate]: "2026-11-01", [F.actionTaken]: "1", [F.actionDate]: "2026-11-20", [F.policyVersion]: "P1" };
  const a = mapLoanEvidence(evidence(f1), ctx()).events.map((e) => e.eventId);
  const b = mapLoanEvidence(evidence(f1), ctx()).events.map((e) => e.eventId);
  const c = mapLoanEvidence(evidence({ ...f1, [F.actionTaken]: "3" }), ctx()).events.map((e) => e.eventId);
  assert.deepEqual(a, b); assert.notDeepEqual(a, c);
});
await t("Mock API end to end through the real client: fetch-back, validation and mapping", async () => {
  const client = createClient({ fetchImpl: mockFetch });
  const ev = await client.fetchLoanEvidence(randomUUID());
  const { events } = mapLoanEvidence(ev, ctx());
  assert.ok(events.length >= 2); assert.ok(events.every((e) => e.source === "encompass" && e.subjectRef === "LP-test-ref"));
  assert.ok(!JSON.stringify(events).includes("must not be stored"), "condition titles never mapped");
});

// ---------- queue
await t("Queue: backoff grows exponentially with jitter and a cap", () => {
  const fixed = { random: () => 0.5 };
  assert.deepEqual([1, 2, 3, 4].map((n) => backoffSeconds(n, fixed)), [30, 60, 120, 240]);
  assert.ok(backoffSeconds(20, fixed) <= 3600);
});
await t("Queue: retry, dead-letter after max attempts, and immediate dead-letter for non-retryable errors", async () => {
  const calls = [];
  const client = { query: async (sql, p) => { calls.push(sql.split(" ").slice(0, 4).join(" ")); return { rows: [], rowCount: 1 }; } };
  const deps = { appendEvents: async () => [], audit: async () => {} };
  const job = (attempts) => ({ id: 1, tenant_id: "crfcu", subject_ref: "LP-x", attempts });
  const retry = await recordOutcome(client, job(1), { ok: false, error: Object.assign(new Error("HTTP 500"), { retryable: true }) }, deps);
  const dead = await recordOutcome(client, job(5), { ok: false, error: Object.assign(new Error("HTTP 500"), { retryable: true }) }, deps);
  const dead404 = await recordOutcome(client, job(1), { ok: false, error: Object.assign(new Error("HTTP 404"), { retryable: false }) }, deps);
  assert.equal(retry.status, "retry"); assert.equal(dead.status, "dead"); assert.equal(dead404.status, "dead");
  assert.equal(calls.filter((c) => c.startsWith("INSERT INTO lt.dead_letters")).length, 2);
});

// ---------- dataset API (no database: fake dataset built from the deterministic generator)
const domain = await import("../server/generated/domain.mjs");
const { createHandler, requestContext, encode } = await import("../api/data.js");
const { seedPlan, TABLES, chunks } = await import("../server/seedPlan.js");
const hcb = domain.buildBase("hcb");
const monByLoan = new Map(hcb.loans.map((l) => [l.id, l.mon]));
const cachedState = domain.stateFromBase({ ...hcb, loans: hcb.loans.map((l) => { const { mon: _m, ...rest } = l; return rest; }) }, true);
const calls = [];
const fakeDataset = () => ({
  state: async () => (calls.push("state"), { state: cachedState, meta: {} }),
  monitoring: async () => (calls.push("monitoring"), monByLoan),
  eventsForLoan: async (_t, id) => (calls.push("events"), hcb.events.filter((e) => e.loanId === id)),
});
// The session decides tenant and role; signed out means requireSession throws.
async function call(query, role, { method = "GET", tenant = "hcb", headers = {} } = {}) {
  calls.length = 0;
  const h = createHandler({ dataset: fakeDataset, limiter: async () => true, session: async () => { if (!role) throw new HttpError(401, "authentication_required"); return { tenant, role, user: "EMP-X", userName: "Test" }; } });
  let status = 0; const out = {}; let body = "";
  const res = { set statusCode(v) { status = v; }, get statusCode() { return status; }, setHeader: (k, v) => { out[k] = v; }, end: (b) => { body = b; } };
  await h({ method, query, headers }, res);
  return { status, body: JSON.parse(body), raw: body };
}
const someLoan = hcb.loans.find((l) => l.final === "declined").id;

await t("Data API: a session is required; GET only", async () => {
  assert.equal((await call({ op: "view", name: "overview" }, null)).status, 401);
  assert.equal((await call({ op: "view", name: "overview", tenant: "hcb" }, null, { headers: { "x-lt-role": "compliance_officer" } })).status, 401);
  assert.equal((await call({ op: "view", name: "overview" }, "compliance_officer", { method: "POST" })).status, 405);
});
await t("Data API: tenant and role come from the session; the query and headers cannot change them", async () => {
  const session = { tenant: "crfcu", role: "underwriter", user: "EMP-101", userName: "T" };
  const ctx = requestContext({ query: { op: "view", tenant: "hcb", role: "system_admin" }, headers: { "x-lt-role": "system_admin" } }, session);
  assert.equal(ctx.tenant, "crfcu"); assert.equal(ctx.role, "underwriter"); assert.ok(!("role" in ctx.params) && !("tenant" in ctx.params));
});
await t("Data API: page-level role restrictions mirror the UI", async () => {
  assert.equal((await call({ op: "view", name: "fairness" }, "underwriter")).status, 403);
  assert.equal((await call({ op: "view", name: "loan", id: someLoan }, "executive")).status, 403);
  assert.equal((await call({ op: "view", name: "overview" }, "external_examiner")).status, 403);
  assert.equal((await call({ op: "view", name: "verify" }, "underwriter")).status, 403);
  assert.equal((await call({ op: "view", name: "overview" }, "underwriter")).status, 200);
});
await t("Data API: monitoring data is read only for roles allowed to see it, and returned loan-level only to protected roles", async () => {
  const uw = await call({ op: "view", name: "loan", id: someLoan }, "underwriter");
  assert.equal(uw.status, 200); assert.ok(!calls.includes("monitoring")); assert.ok(!uw.raw.includes('"mon"'));
  const co = await call({ op: "view", name: "loan", id: someLoan }, "compliance_officer");
  assert.equal(co.status, 200); assert.ok(calls.includes("monitoring")); assert.ok(co.body.loan.mon && co.body.loan.mon.cohort);
  const risk = await call({ op: "view", name: "fairness", tab: "pairs" }, "risk_manager");
  assert.equal(risk.status, 200); assert.equal(risk.body.pairs.length, 0); assert.ok(risk.body.ai.groups.length > 0);
  // Raw record downloads are gone for every role, monitoring data included.
  for (const role of ["lending_manager", "compliance_officer"]) for (const part of ["monitoring", "core", "loans", "events", "records"]) {
    const snap = await call({ op: "snapshot", part, page: "0" }, role);
    assert.equal(snap.status, 400); assert.equal(snap.body.error, "unknown_op"); assert.equal(calls.length, 0);
  }
  assert.ok(cachedState.loans.every((l) => l.mon === undefined), "cached state never gains monitoring data");
});
await t("Data API: non-finite numbers survive JSON (NaN, Infinity)", async () => {
  const txt = encode({ a: NaN, b: [Infinity, 1], c: { d: -Infinity } });
  const back = JSON.parse(txt, (_k, v) => (v && typeof v === "object" && typeof v.$nf === "string" ? Number(v.$nf) : v));
  assert.ok(Number.isNaN(back.a)); assert.equal(back.b[0], Infinity); assert.equal(back.c.d, -Infinity); assert.equal(back.b[1], 1);
});
await t("Seed plan: every row is written for the transaction's tenant; deletes are tenant-filtered; chunks stay small", async () => {
  const plan = seedPlan(domain, "hcb");
  const inserts = plan.statements.filter((x) => x.sql.startsWith("INSERT"));
  assert.ok(inserts.every((x) => x.sql.includes("lt.require_tenant()")));
  assert.ok(plan.statements.filter((x) => x.sql.startsWith("DELETE")).every((x) => /WHERE tenant_id = lt\.require_tenant\(\)$/.test(x.sql)));
  assert.ok(inserts.filter((x) => x.json).every((x) => x.json.length < 3_100_000));
  assert.ok(!inserts.some((x) => x.table === "ds_applications" && x.json.includes('"mon"')), "monitoring data stays out of the application records");
  assert.equal(plan.counts.ds_applications, hcb.loans.length); assert.equal(plan.counts.ds_ai_events, hcb.events.length);
  assert.deepEqual(Object.keys(TABLES).sort(), Object.keys(plan.counts).sort());
  assert.equal(chunks([{ a: "x".repeat(10) }, { a: "y".repeat(10) }], 20).length, 2);
});
await t("Seed plan: application + decision records rebuild the original loan; the digest is deterministic", async () => {
  const l = hcb.loans[3]; const { application, decision, monitoring } = domain.splitLoan(l);
  assert.deepEqual(domain.joinLoan(application, decision, monitoring), l);
  assert.equal(domain.joinLoan(application, decision).mon, undefined);
  assert.equal(seedPlan(domain, "hcb").digest, seedPlan(domain, "hcb").digest);
});

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} server tests passed`);
if (fail) process.exit(1);
