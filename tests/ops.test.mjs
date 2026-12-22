// Monitoring tests that need no database: the webhook sender, alert text, job outcomes, authorization, status and export
// rules. Database behaviour is in server/selftest/ops.js, and the end-to-end proof in scripts/ops-drill.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

for (const k of ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "VERCEL", "VERCEL_ENV", "LT_ALERT_WEBHOOK_URL", "LT_ALERT_WEBHOOK_HOSTS", "CRON_SECRET"]) delete process.env[k];
process.env.LT_MASTER_KEY ??= "test-master-key-test-master-key-0123456789";

const { parseWebhookUrl, isPublicAddress, sendWebhook, setTestTransport, slackEscape, webhookState } = await import("../server/ops/webhook.js");
const { formatAlert } = await import("../server/ops/alerts.js");
const { verificationProblem } = await import("../server/ops/conditions.js");
const { componentOf, isUnreachable } = await import("../server/ops/hooks.js");
const { statusFrom } = await import("../server/ops/status.js");
const { decodeCursor, encodeCursor, parseExport } = await import("../server/ops/export.js");
const { JOBS } = await import("../server/jobs/registry.js");
const { JOB_NAMES } = await import("../server/jobs/names.js");
const { outcomeOf } = await import("../server/jobs/run.js");
const jobs = await import("../api/jobs/[job].js");
const ops = await import("../api/ops.js");
const { log, redactString, setLogSink } = await import("../server/log.js");
const { background, send } = await import("../server/http.js");
const domain = await import("../server/generated/domain.mjs");
const logs = []; setLogSink((l) => logs.push(l));

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); } }
const code = (u, hosts = []) => parseWebhookUrl(u, hosts).error ?? "ok";
const noSleep = { sleep: async () => {} };
function call(handler, method, url, headers = {}) {
  const req = Object.assign(Readable.from([]), { method, url, headers });
  return new Promise((resolve, reject) => {
    const h = {}; const res = { statusCode: 200, setHeader: (k, v) => { h[k] = v; }, end: (s) => resolve({ status: res.statusCode, headers: h, body: s ? JSON.parse(s) : null }) };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

await t("Webhook URL: https with a public host name only", () => {
  assert.equal(code("https://hooks.slack.com/services/T0/B0/x"), "ok");
  assert.equal(code("http://hooks.slack.com/x"), "not_https");
  assert.equal(code("https://u:p@hooks.slack.com/x"), "credentials_in_url");
  assert.equal(code("https://hooks.slack.com:8443/x"), "port_not_allowed");
  assert.equal(code("nonsense"), "invalid_url");
  for (const h of ["127.0.0.1", "2130706433", "0x7f.1", "[::1]", "169.254.169.254", "localhost", "metadata", "db.internal", "printer.local", "x.localhost"]) assert.equal(code(`https://${h}/x`), "host_not_allowed", h);
});
await t("Webhook URL: optional host allowlist is exact", () => {
  assert.equal(code("https://hooks.slack.com/x", ["hooks.slack.com"]), "ok");
  for (const h of ["evil.com", "hooks.slack.com.evil.com", "a.hooks.slack.com"]) assert.equal(code(`https://${h}/x`, ["hooks.slack.com"]), "host_not_in_allowlist");
});
await t("Webhook addresses: private, loopback, link-local, mapped and reserved are refused", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "not-an-ip"]) assert.equal(isPublicAddress(a), false, a);
  for (const a of ["8.8.8.8", "3.33.220.150", "2606:4700::1111"]) assert.equal(isPublicAddress(a), true, a);
});
await t("Webhook: a name that resolves to any internal address is not contacted", async () => {
  process.env.LT_ALERT_WEBHOOK_URL = "https://rebind.attacker.net/SECRET";
  for (const list of [[{ address: "10.0.0.5", family: 4 }], [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]]) {
    setTestTransport({ lookup: async () => list });
    assert.deepEqual(await sendWebhook("x", noSleep), { ok: false, code: "address_not_public", attempts: 1 });
  }
});

// ---- against a real local TLS receiver
const HOST = "alerts.test-receiver.net"; const dir = mkdtempSync(join(tmpdir(), "lt-ops-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`, "-keyout", join(dir, "k"), "-out", join(dir, "c")], { stdio: "ignore" });
const cert = readFileSync(join(dir, "c")); let plan = []; let hits = [];
const server = https.createServer({ key: readFileSync(join(dir, "k")), cert }, (req, res) => {
  let b = ""; req.on("data", (d) => { b += d; }); req.on("end", () => {
    hits.push({ url: req.url, host: req.headers.host, body: b }); const next = plan.shift() ?? 200;
    if (next === "hang") return; if (next === 302) res.setHeader("location", "https://127.0.0.1/"); res.statusCode = next; res.end();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r)); rmSync(dir, { recursive: true, force: true });
const transport = { ca: cert, address: () => ({ address: "127.0.0.1", family: 4, port: server.address().port }), timeoutMs: 1500 };
const deliver = async (statuses) => { plan = statuses; hits = []; process.env.LT_ALERT_WEBHOOK_URL = `https://${HOST}/services/SECRET`; setTestTransport(transport); return sendWebhook("hello <!channel> & co", noSleep); };
await t("Webhook: delivers a Slack-compatible body over verified TLS, with control characters escaped", async () => {
  assert.deepEqual(await deliver([200]), { ok: true, code: "delivered", attempts: 1 });
  assert.equal(hits[0].url, "/services/SECRET"); assert.deepEqual(JSON.parse(hits[0].body), { text: "hello &lt;!channel&gt; &amp; co" });
});
await t("Webhook: retries 429 and 5xx, not other client errors, and never follows a redirect", async () => {
  assert.deepEqual(await deliver([503, 429, 200]), { ok: true, code: "delivered", attempts: 3 });
  assert.deepEqual(await deliver([500, 500, 500, 200]), { ok: false, code: "http_500", attempts: 3 });
  assert.deepEqual(await deliver([404]), { ok: false, code: "http_404", attempts: 1 });
  assert.deepEqual(await deliver([302]), { ok: false, code: "redirect_refused", attempts: 1 }); assert.equal(hits.length, 1);
});
await t("Webhook: gives up on a receiver that does not answer", async () => {
  const at = Date.now(); assert.deepEqual(await deliver(["hang", "hang", "hang"]), { ok: false, code: "timeout", attempts: 3 }); assert.ok(Date.now() - at < 8000);
});
await t("Webhook: an untrusted certificate is refused", async () => {
  setTestTransport({ ...transport, ca: undefined }); hits = [];
  const r = await sendWebhook("x", noSleep); assert.equal(r.ok, false); assert.equal(r.code, "tls_failed"); assert.equal(hits.length, 0);
});
await t("Webhook: the test transport cannot be used on Vercel; the state never shows the address", () => {
  process.env.VERCEL_ENV = "production"; assert.throws(() => setTestTransport({})); delete process.env.VERCEL_ENV;
  assert.equal(webhookState(), "ready"); process.env.LT_ALERT_WEBHOOK_URL = "http://x"; assert.equal(webhookState(), "invalid"); delete process.env.LT_ALERT_WEBHOOK_URL; assert.equal(webhookState(), "not_configured");
});
await t("Logs: a webhook URL is redacted even if something logs it", () => {
  assert.equal(redactString("post to https://hooks.slack.com/services/T1/B2/abcDEF failed"), "post to [webhook-url] failed");
});
await t("Alert text: identifiers are redacted and lines are labelled", () => {
  const a = { id: 7, tenant_id: "crfcu", kind: "dead_letters", severity: "warning", status: "open", title: "Connector jobs failed permanently", detail: "2 dead letters", notify_count: 0, opened_at: "2026-12-01T00:00:00Z" };
  assert.match(formatAlert(a), /^\[LendTrace local\] WARNING: Connector jobs/); assert.match(formatAlert(a), /incident 2/);
  assert.match(formatAlert({ ...a, notify_count: 1 }, Date.parse("2026-12-02T00:00:00Z")), /STILL OPEN[\s\S]*Open for 24 h\./);
  assert.match(formatAlert({ ...a, status: "recovered", recovered_at: "2026-12-01T01:00:00Z" }), /RECOVERED[\s\S]*Open for 60 min\./);
  assert.equal(slackEscape("SSN 123-45-6789 a@b.com"), "SSN [ssn] [email]");
});
await t("Verification alert: broken chain, bad checkpoint signature and rewritten chain all count; a clean ledger does not", () => {
  const ok = { ok: true }; const cp = { seq: 4, macValid: true, matchesChain: true };
  assert.equal(verificationProblem({ verification: ok, checkpoint: null }), null); assert.equal(verificationProblem({ verification: ok, checkpoint: cp }), null);
  assert.match(verificationProblem({ verification: { ok: false, firstBadSeq: 3, reason: "sequence gap" }, checkpoint: cp }), /sequence 3/);
  assert.match(verificationProblem({ verification: ok, checkpoint: { ...cp, macValid: false } }), /signature/);
  assert.match(verificationProblem({ verification: ok, checkpoint: { ...cp, matchesChain: false } }), /no longer matches/);
});
await t("Errors are counted by fixed component names, never by message text", () => {
  assert.equal(componentOf("ingest failed"), "ingest-api"); assert.equal(componentOf("failed for Jane Doe"), "other"); assert.equal(componentOf("constructor"), "other");
  assert.ok(isUnreachable({ code: "ECONNREFUSED" })); assert.ok(!isUnreachable({ code: "42501", message: "permission denied" }));
});
await t("Monitoring cannot break a request: no database, throwing hook, failing background task", async () => {
  log("error", "ingest failed", {}); background(() => { throw new Error("x"); }); background(async () => { throw new Error("y"); });
  let ended = 0; send({ setHeader() {}, end() { ended++; } }, 200, {}); await new Promise((r) => setTimeout(r, 20)); assert.equal(ended, 1);
});
await t("Jobs: every cron path is a registered job, and duty names are unique within a job", () => {
  const crons = JSON.parse(readFileSync("vercel.json", "utf8")).crons.map((c) => c.path);
  assert.deepEqual([...crons].sort(), JOB_NAMES.map((j) => "/api/jobs/" + j).sort()); assert.deepEqual(Object.keys(JOBS).sort(), [...JOB_NAMES].sort());
  for (const [j, duties] of Object.entries(JOBS)) { assert.equal(new Set(duties.map((d) => d.name)).size, duties.length, j); assert.ok(duties.every((d) => typeof d.run === "function")); }
  assert.equal(jobs.jobName({ query: { job: "worker" }, url: "/" }), "worker"); assert.equal(jobs.jobName({ url: "/api/jobs/reconcile?x=1" }), "reconcile");
  for (const bad of ["constructor", "__proto__", "nope"]) assert.equal(jobs.jobName({ query: { job: bad }, url: "/" }), null);
});
await t("Jobs: outcomes, and no access without credentials", async () => {
  const o = (...x) => outcomeOf(x.map((outcome) => ({ outcome })));
  assert.equal(o("ok", "skipped"), "ok"); assert.equal(o("ok", "failed"), "partial"); assert.equal(o("failed", "skipped"), "failed"); assert.equal(o("skipped"), "skipped");
  for (const j of ["worker", "reconcile"]) assert.equal((await call(jobs.default, "GET", "/api/jobs/" + j)).status, 401);
  const cron = "x".repeat(24); process.env.CRON_SECRET = cron; const auth = { authorization: "Bearer " + cron };
  assert.equal((await call(jobs.default, "GET", "/api/jobs/nope", auth)).status, 404); assert.equal((await call(jobs.default, "DELETE", "/api/jobs/worker", auth)).status, 405);
  delete process.env.CRON_SECRET;
});
await t("Status: states follow platform conditions only, and the response names no institution", async () => {
  const by = (s) => Object.fromEntries(s.components.map((c) => [c.id, c.status]));
  assert.equal(statusFrom({ databaseOk: true, cron: true }).status, "operational");
  assert.equal(statusFrom({ databaseOk: false }).status, "outage"); assert.equal(by(statusFrom({ databaseOk: false })).jobs, "unknown");
  assert.equal(statusFrom({ databaseOk: true, openKinds: ["error_spike"] }).status, "degraded"); assert.equal(by(statusFrom({ databaseOk: true, openKinds: ["job_missed"], cron: true })).jobs, "degraded");
  assert.equal(statusFrom({ databaseOk: true, openKinds: ["ledger_verification", "dead_letters"], cron: true }).status, "operational");
  assert.equal(by(statusFrom({ databaseOk: true, connectorOn: false })).connector, "paused");
  const r = await call(ops.default, "GET", "/api/ops?op=status"); assert.equal(r.status, 200); assert.equal(r.body.status, "outage"); assert.match(r.headers["cache-control"], /s-maxage=30/);
  assert.deepEqual(Object.keys(r.body).sort(), ["checkedAt", "components", "status"]); assert.ok(!/crfcu|hcb/.test(JSON.stringify(r.body)));
  assert.equal((await call(ops.default, "GET", "/api/ops?op=status&strict=1")).status, 503);
});
await t("Operations view: demo tenants only in demo mode, 401 otherwise; an API key never gets platform rows", async () => {
  const demo = { demoMode: true, demoTenant: "crfcu" }; const req = (h = {}) => ({ headers: h });
  assert.deepEqual([...ops.DEMO_TENANTS].sort(), [...domain.DEMO_TENANTS].sort());
  assert.equal((await ops.authorizeOperationsView(req(), {}, { cfg: { demoMode: false } })).status, 401);
  assert.deepEqual(await ops.authorizeOperationsView(req(), { tenant: "hcb" }, { cfg: demo }), { ok: true, tenant: "hcb", platform: true, access: "demo-read" });
  assert.equal((await ops.authorizeOperationsView(req(), { tenant: "other" }, { cfg: demo })).status, 400);
  const { sha256Hex } = await import("../server/keys.js"); const secret = "a".repeat(64); const token = ["lt", "0".repeat(12), secret].join("_");
  const lookup = (role) => async () => ({ key_id: "1", tenant_id: "hcb", secret_hash: sha256Hex(secret), role, revoked: false });
  const viaKey = await ops.authorizeOperationsView(req({ authorization: "Bearer " + token }), { tenant: "crfcu" }, { cfg: demo, lookup: lookup("reader") });
  assert.equal(viaKey.tenant, "hcb"); assert.equal(viaKey.platform, false);
  assert.equal((await ops.authorizeOperationsView(req({ authorization: "Bearer " + token }), {}, { cfg: demo, lookup: lookup("integration") })).status, 403);
});
await t("Export: parameters are validated and a cursor belongs to one stream", () => {
  assert.deepEqual(parseExport({}), { stream: "audit", limit: 500, since: "1970-01-01T00:00:00.000Z", after: "0" });
  assert.equal(decodeCursor("ledger", encodeCursor("ledger", "42")), "42"); assert.equal(parseExport({ stream: "ledger", cursor: encodeCursor("ledger", 9), limit: "1000", since: "2026-12-01" }).after, "9");
  const bad = (q, c) => assert.throws(() => parseExport(q), (e) => e.code === c);
  bad({ stream: "users" }, "unknown_stream"); bad({ limit: "0" }, "invalid_limit"); bad({ limit: "1001" }, "invalid_limit"); bad({ limit: "1e3" }, "invalid_limit"); bad({ since: "yesterday" }, "invalid_since"); bad({ since: "2026-13-01" }, "invalid_since");
  bad({ stream: "audit", cursor: encodeCursor("ledger", 9) }, "invalid_cursor"); bad({ cursor: "1 OR 1=1" }, "invalid_cursor"); bad({ cursor: "!!!!" }, "invalid_cursor");
});
await t("No webhook address in any log line written by these tests", () => assert.ok(!logs.some((l) => /SECRET|receiver\.net|attacker\.net/.test(l))));
server.closeAllConnections(); server.close();

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} monitoring tests passed`);
process.exit(fail ? 1 : 0);
