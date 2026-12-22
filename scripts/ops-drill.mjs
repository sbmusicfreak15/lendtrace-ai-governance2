// Alert drill: breaks a ledger record and dead-letters a connector job in a LOCAL database, and checks that a local
// HTTPS receiver gets each alert exactly once, then each recovery. Goes through the real API handlers.
//   DATABASE_URL=...localhost... LT_MASTER_KEY=... node scripts/ops-drill.mjs
// It edits a ledger row as the owner, so it refuses to run against anything but a database on this machine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

const dbHost = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).hostname : "";
const direct = process.env.DATABASE_URL_UNPOOLED ? new URL(process.env.DATABASE_URL_UNPOOLED).hostname : dbHost;
if (![dbHost, direct].every((h) => ["localhost", "127.0.0.1"].includes(h)) || process.env.VERCEL || process.env.VERCEL_ENV) {
  console.error("The drill edits ledger rows and only runs against a database on localhost."); process.exit(2);
}
const HOST = "alerts.drill-receiver.net"; const PATH = "/services/DRILL-SECRET-PATH";
Object.assign(process.env, { LT_DEMO_MODE: "on", LT_ENCOMPASS_MODE: "mock", LT_ENCOMPASS_ENABLED: "true", LT_OPS_EXPECT_CRON: "true",
  CRON_SECRET: "x".repeat(24), LT_ALERT_WEBHOOK_URL: `https://${HOST}${PATH}` });

// ---- receiver: real TLS with a throwaway certificate
const dir = mkdtempSync(join(tmpdir(), "lt-drill-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`, "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
const cert = readFileSync(join(dir, "cert.pem")); const messages = []; let failNext = 0;
const receiver = https.createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
  let body = ""; req.on("data", (d) => { body += d; }); req.on("end", () => {
    if (failNext > 0) { failNext--; res.statusCode = 503; return res.end(); }
    messages.push({ path: req.url, text: JSON.parse(body).text }); res.end("ok");
  });
});
await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
rmSync(dir, { recursive: true, force: true });

const { setLogSink } = await import("../server/log.js"); const logs = []; setLogSink((l) => logs.push(l));
const { setTestTransport } = await import("../server/ops/webhook.js");
setTestTransport({ ca: cert, address: () => ({ address: "127.0.0.1", family: 4, port: receiver.address().port }) });
const { ownerClient, withTenant, withRole } = await import("../server/db.js");
const { deliverDue, raiseAlert, recoverAlert } = await import("../server/ops/alerts.js");
const { checkErrorSpike, checkJobs, noteVerification } = await import("../server/ops/conditions.js");
const { onError } = await import("../server/ops/hooks.js");
const { accountHash, checkOverallFailures, recordAttempt, signalsOf } = await import("../server/signin/monitor.js");
const { verifyAndCheckpoint } = await import("../server/store.js");
const { createSession } = await import("../server/session.js");
const { runDueJobs, webhookDeps } = await import("../server/encompass/connector.js"); const { computeSignature } = await import("../server/encompass/signature.js");
const { handleNotification } = await import("../server/encompass/webhook.js"); const { mockSigningKey } = await import("../server/keys.js");
const job = (await import("../api/jobs/[job].js")).default;
const mockSend = (await import("../api/encompass/mock-send.js")).default;
const ops = (await import("../api/ops.js")).default;

async function call(handler, method, url, { token, body, headers } = {}) {
  const raw = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
  const req = Object.assign(Readable.from(raw.length ? [raw] : []), { method, url, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...headers } });
  const out = { headers: {} };
  const res = { statusCode: 200, setHeader: (k, v) => { out.headers[k] = v; }, end: (s) => { out.text = s ?? ""; } };
  await handler(req, res);
  out.status = res.statusCode; try { out.body = JSON.parse(out.text); } catch { /* ndjson */ }
  return out;
}
const cron = (name) => call(job, "GET", `/api/jobs/${name}`, { token: process.env.CRON_SECRET });
// The mock sender answers signed-in people only, so the drill signs in as the demo administrator.
const { token: visitor } = await createSession({ tenant: "crfcu", role: "system_admin", user: "EMP-701", userName: "Alert drill", isDemo: true, label: "Alert drill" });
const mock = async (variant) => {
  const r = await call(mockSend, "POST", "/api/encompass/mock-send", { body: { variant }, headers: { host: "localhost", origin: "http://localhost", "x-lt-request": "1", cookie: `lt_session_dev=${visitor}` } });
  assert.equal(r.status, 200, r.text);
};
/** The same failing loan, but arriving as a real notification would: signed, through the webhook's own path. */
const failingWebhook = async () => {
  const guid = "f00dcafe" + randomUUID().slice(8);
  const raw = Buffer.from(JSON.stringify({ eventId: randomUUID(), eventTime: new Date().toISOString(), eventType: "change", meta: { userId: "lo.synthetic.01", instanceId: "BE-MOCK-0001", resourceId: guid, resourceType: "Loan", resourceRef: `/encompass/v3/loans/${guid}` } }));
  const r = await handleNotification({ rawBody: raw, headers: { "elli-signature": computeSignature(raw, mockSigningKey()), "elli-subscriptionid": "sub-mock-0001", "elli-environment": "mock" }, requestId: "drill" }, webhookDeps());
  assert.equal(r.status, 202); await runDueJobs({ tenant: "crfcu", maxJobs: 3 });
};
const settle = () => new Promise((r) => setTimeout(r, 700)); // background delivery after a response
const count = (needle) => messages.filter((m) => m.text.includes(needle)).length;
let step = 0; const pass = (text) => console.log(`PASS  ${++step}. ${text}`);

const T = "crfcu"; const owner = await ownerClient(); let saved = null; let keyPrefix = null;
const editLedger = async (sql, params) => {
  await owner.query("BEGIN"); await owner.query("SELECT set_config('lt.tenant_id', $1, true)", [T]);
  await owner.query("ALTER TABLE lt.ledger_events DISABLE TRIGGER ledger_no_mutation");
  const r = await owner.query(sql, params);
  await owner.query("ALTER TABLE lt.ledger_events ENABLE TRIGGER ledger_no_mutation"); await owner.query("COMMIT");
  return r;
};
try {
  // Start from a clean state: no open alerts, no unreviewed dead letters, at least one ledger event.
  const key = (await owner.query("SELECT lt.create_api_key($1, 'system_admin', 'alert drill') AS k", [T])).rows[0].k; keyPrefix = key.split("_")[1];
  await call(ops, "POST", "/api/ops", { token: key, body: { action: "acknowledge_dead_letters", reason: "drill setup" } });
  for (const key of ["SSO-DRILL", "EMP-101"].map((u) => `signin-account-${accountHash(u).slice(0, 16)}`)) await recoverAlert({ tenant: T, key, note: "drill setup" }); // left by an interrupted drill
  await owner.query("DELETE FROM lt.signin_failure_counts"); await checkOverallFailures();
  await mock("valid");
  assert.equal((await cron("worker")).status, 200); assert.equal((await cron("reconcile")).status, 200); await settle();
  await owner.query("DELETE FROM lt.ops_error_counts"); await checkErrorSpike(); // errors left by a test run would hold the alert of step 7 open
  messages.length = 0;

  const head = (await withTenant("app", T, (c) => c.query("SELECT seq, payload FROM lt.ledger_events ORDER BY seq DESC LIMIT 1"))).rows[0];
  saved = { seq: head.seq, payload: JSON.stringify(head.payload) };
  await editLedger("UPDATE lt.ledger_events SET payload = '{\"edited\":true}' WHERE tenant_id = $1 AND seq = $2", [T, head.seq]);
  const w = await cron("worker"); await settle();
  assert.equal(w.body.checkpoints.find((c) => c.tenant === T).chainOk, false);
  await cron("worker"); await cron("worker"); await settle();
  assert.equal(count("Ledger verification failed"), 1); assert.equal(messages.length, 1);
  pass("edited ledger record: three verification runs, one alert received");

  for (let i = 0; i < 3; i++) await mock("failing_loan");
  await settle(); assert.equal(messages.length, 1);
  pass("three dead letters made by a demo visitor: nothing sent");
  for (let i = 0; i < 3; i++) await failingWebhook();
  await settle(); await cron("worker"); await settle();
  assert.equal(count("Connector jobs failed permanently"), 1); assert.equal(messages.length, 2);
  pass("three dead letters: one alert received");

  await editLedger("UPDATE lt.ledger_events SET payload = $3 WHERE tenant_id = $1 AND seq = $2", [T, saved.seq, saved.payload]); saved = null;
  await cron("worker"); await cron("worker"); await settle();
  assert.equal(count("RECOVERED: Ledger verification failed"), 1); assert.equal(messages.length, 3);
  pass("record restored: one recovery received");

  const ack = await call(ops, "POST", "/api/ops", { token: key, body: { action: "acknowledge_dead_letters", reason: "drill" } }); await settle();
  assert.equal(ack.body.reviewed, 6);
  assert.equal(count("RECOVERED: Connector jobs failed permanently"), 1); assert.equal(messages.length, 4);
  pass("dead letters acknowledged: one recovery received (4 messages in total)");

  await Promise.all([1, 2, 3, 4].map(() => raiseAlert({ kind: "drill", key: "drill-concurrent", severity: "warning", title: "Drill: concurrent" }))); await deliverDue(null);
  assert.equal(count("Drill: concurrent"), 1); await recoverAlert({ key: "drill-concurrent", note: "done" });
  pass("the same alert raised four times at once: one message");

  failNext = 2; await raiseAlert({ kind: "drill", key: "drill-retry", severity: "warning", title: "Drill: retry" });
  assert.equal(failNext, 0); assert.equal(count("Drill: retry"), 1); await recoverAlert({ key: "drill-retry", note: "done" });
  pass("receiver answers 503 twice: delivered once, on the third attempt");

  const spikeBase = messages.length;
  await Promise.all(Array.from({ length: 12 }, () => onError("ingest failed for someone@example.com")));
  assert.equal(count("Server errors are elevated"), 1); assert.equal(messages.length, spikeBase + 1); assert.ok(!messages.at(-1).text.includes("someone"));
  await owner.query("DELETE FROM lt.ops_error_counts"); await checkErrorSpike();
  assert.equal(count("RECOVERED: Server errors are elevated"), 1);
  pass("twelve server errors: one alert without the error text, then a recovery");

  // The owner back-dates the last cron runs to look like a missed day.
  await owner.query("ALTER TABLE lt.ops_job_runs DISABLE TRIGGER ops_job_runs_guard");
  await owner.query("UPDATE lt.ops_job_runs SET started_at = started_at - interval '27 hours' WHERE job = 'reconcile'");
  await owner.query("ALTER TABLE lt.ops_job_runs ENABLE TRIGGER ops_job_runs_guard");
  await checkJobs(); await checkJobs();
  assert.equal(count("Scheduled job did not run: reconcile"), 1);
  await cron("reconcile"); await settle();
  assert.equal(count("RECOVERED: Scheduled job did not run: reconcile"), 1);
  pass("no scheduled run for 27 hours: one alert, and a recovery after the next run");

  // A chain rewritten with valid hashes is caught by the signed checkpoint, and is not signed over.
  await withTenant("app", T, (c) => c.query("INSERT INTO lt.ledger_checkpoints (tenant_id, seq, hash, mac, key_id) VALUES ($1, 1, repeat('a', 64), repeat('b', 64), 'cp1')", [T]));
  const bad = await verifyAndCheckpoint(T, { write: true }); await noteVerification(T, bad, { force: true });
  assert.equal(bad.wroteCheckpoint, null); assert.equal(count("Ledger verification failed"), 3);
  pass("invalid checkpoint signature: alert received, no new checkpoint written over it");
  execFileSync(process.execPath, ["scripts/ops-checkpoint.mjs", T, "alert drill"], { stdio: "ignore" });
  await cron("worker"); await settle();
  assert.equal(count("RECOVERED: Ledger verification failed"), 2);
  pass("reviewed and re-signed with scripts/ops-checkpoint.mjs: recovery received");

  const attempt = (i) => recordAttempt({ outcome: "failure", reason: "access_removed", method: "oidc", tenant: T, user: "SSO-DRILL", signals: signalsOf({ headers: { "x-real-ip": "192.0.2." + i, "user-agent": "drill" } }), requestId: "drill" });
  await Promise.all(Array.from({ length: 12 }, (_, i) => attempt(i)));
  assert.equal(count("Repeated refused sign-ins for one account"), 1); assert.equal(count("Many refused sign-ins"), 0);
  assert.ok(!messages.some((m) => /SSO-DRILL|192\.0\.2/.test(m.text)));
  const before = messages.length; // the same from one demo visitor, and from many
  const demoTry = (user, i) => recordAttempt({ outcome: "failure", reason: user ? "access_removed" : "invalid_role", method: "demo", tenant: T, user, familyId: randomUUID(), signals: signalsOf({ headers: { "x-real-ip": "198.51.100." + i } }), requestId: "drill" });
  await Promise.all(Array.from({ length: 12 }, (_, i) => demoTry("EMP-101", i))); await Promise.all(Array.from({ length: 24 }, (_, i) => demoTry(null, i))); await settle();
  assert.equal(messages.length, before);
  const inDemo = [...new Set((await call(ops, "GET", "/api/ops?op=overview", { headers: { host: "localhost", cookie: `lt_session_dev=${visitor}` } })).body.alerts.filter((a) => a.demo && a.status === "open").map((a) => a.title))].sort();
  assert.deepEqual(inDemo, ["Many refused demo sign-ins", "Repeated refused sign-ins for one demo person"]);
  await owner.query("DELETE FROM lt.signin_failure_counts"); await checkOverallFailures(); await recoverAlert({ tenant: T, key: `signin-account-${accountHash("EMP-101").slice(0, 16)}`, note: "drill" });
  assert.equal(messages.length, before);
  pass("refused demo sign-ins, one person and many: nothing sent, both alerts shown in the demo");
  await recoverAlert({ tenant: T, key: `signin-account-${accountHash("SSO-DRILL").slice(0, 16)}`, note: "drill" });
  pass("twelve refused sign-ins for one account at once: one alert, without the account or address");

  delete process.env.LT_ALERT_WEBHOOK_URL; const n = messages.length;
  await raiseAlert({ tenant: T, kind: "drill", key: "drill-unset", severity: "warning", title: "Drill: no webhook" });
  const view = await call(ops, "GET", "/api/ops?op=overview", { token: key });
  assert.equal(messages.length, n); assert.ok(view.body.alerts.some((a) => a.title === "Drill: no webhook" && a.status === "open"));
  await recoverAlert({ tenant: T, key: "drill-unset", note: "done" });
  pass("webhook unset: nothing sent, alert still recorded and shown");

  assert.ok(messages.every((m) => m.path === PATH));
  assert.ok(!logs.some((l) => l.split(HOST).length > 1 || l.split("DRILL-SECRET").length > 1), "the webhook URL must never be logged");
  pass(`webhook URL absent from all ${logs.length} log lines`);
  const left = (await withRole("app", (c) => c.query("SELECT count(*)::int AS n FROM lt.ops_alerts WHERE status = 'open'"))).rows[0].n + (await withTenant("app", T, (c) => c.query("SELECT count(*)::int AS n FROM lt.ops_alerts WHERE status = 'open'"))).rows[0].n;
  assert.equal(left, 0); pass("no alert left open");
  if (process.argv.includes("--show")) for (const m of messages) console.log(JSON.stringify(m.text));
} catch (e) {
  console.error("FAIL", JSON.stringify({ error: e.message, received: messages.map((m) => m.text), log: logs.slice(-8) }, null, 1)); process.exitCode = 1;
} finally {
  if (saved) await editLedger("UPDATE lt.ledger_events SET payload = $3 WHERE tenant_id = $1 AND seq = $2", [T, saved.seq, saved.payload]).catch(() => {});
  if (keyPrefix) await owner.query("SELECT lt.revoke_api_key($1)", [keyPrefix]).catch(() => {});
  await owner.end().catch(() => {}); receiver.close();
}
process.exit();
