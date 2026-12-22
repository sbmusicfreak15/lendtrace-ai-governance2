// Outside evidence: timestamps, write-once storage, comparison with the archive, and the examiner's package.
// The timestamp authority is a local one made with `openssl ts`; S3 is a local imitation. Neither real service is used.
// The second half needs a database on this machine and works in a scratch copy of it.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.stack?.split("\n").slice(0, 3).join(" ") ?? String(e)]); } }
const code = (c) => (e) => { assert.equal(e.code, c); return true; };
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const CLEAR = ["LT_TSA_URL", "LT_EVIDENCE_BUCKET", "LT_EVIDENCE_REGION", "LT_EVIDENCE_ACCESS_KEY_ID", "LT_EVIDENCE_SECRET_ACCESS_KEY", "LT_EVIDENCE_LOCK_MODE", "LT_EVIDENCE_RETENTION_DAYS", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "VERCEL", "VERCEL_ENV"];
for (const k of CLEAR) delete process.env[k];
process.env.LT_MASTER_KEY ??= ["test", "master", "x".repeat(32)].join("-");

const { startS3, startTsa } = await import("../scripts/lib/evidence-standins.mjs");
const { buildRequest, requestTimestamp, setTestProvider, tsaConfig, verifyResponse } = await import("../server/evidence/tsa.js");
const { archiveConfig, list, put, setTestEndpoint } = await import("../server/evidence/archive.js");
const { awsCredentials, credentialSource, setTestCredentialsHost } = await import("../server/evidence/credentials.js");
const { archivePrefix, checkpointFolder, checkpointKey, packageKey, parseCheckpointKey, statementOf } = await import("../server/evidence/names.js");
const { DIGICERT_TRUSTED_ROOT_G4 } = await import("../server/evidence/roots.js");
const { tar } = await import("../server/evidence/package.js");
const { setLogSink } = await import("../server/log.js");
const logs = []; setLogSink((l) => logs.push(l));

const tsa = await startTsa();
const creds = { accessKeyId: "x".repeat(16), secretAccessKey: randomBytes(20).toString("hex"), region: "us-east-1" };
const s3 = await startS3(creds);
const useArchive = (over = {}) => Object.assign(process.env, { LT_EVIDENCE_BUCKET: "lendtrace-local-evidence", LT_EVIDENCE_REGION: creds.region, LT_EVIDENCE_ACCESS_KEY_ID: creds.accessKeyId, LT_EVIDENCE_SECRET_ACCESS_KEY: creds.secretAccessKey, ...over });
const point = { tenant: "crfcu", seq: 42, hash: sha256("event 42") };
const data = Buffer.from(statementOf(point));

// ---------- configuration
await t("Off by default; only listed timestamp providers and well-formed bucket settings are accepted", () => {
  assert.equal(tsaConfig().state, "not_configured"); assert.equal(archiveConfig().state, "not_configured");
  assert.equal(tsaConfig("http://timestamp.digicert.com").provider.name, "DigiCert");
  for (const u of ["https://timestamp.digicert.com", "http://timestamp.digicert.com:8080/", "http://timestamp.digicert.com/x", "http://timestamp.digicert.com.example.com/", "http://user@timestamp.digicert.com/", "http://127.0.0.1/", "file:///etc/passwd", "x"]) assert.equal(tsaConfig(u).state, "invalid", u);
  const ok = { LT_EVIDENCE_BUCKET: "lendtrace-evidence", LT_EVIDENCE_REGION: "us-east-1", LT_EVIDENCE_ACCESS_KEY_ID: "x", LT_EVIDENCE_SECRET_ACCESS_KEY: "x" };
  assert.equal(archiveConfig(ok).origin, "https://lendtrace-evidence.s3.us-east-1.amazonaws.com"); assert.equal(archiveConfig(ok).mode, "COMPLIANCE"); assert.equal(archiveConfig(ok).days, 760);
  for (const bad of [{ LT_EVIDENCE_BUCKET: "a.b" }, { LT_EVIDENCE_BUCKET: "x/../y" }, { LT_EVIDENCE_BUCKET: "evil.example.com#" }, { LT_EVIDENCE_REGION: "us-east-1.example.com" }, { LT_EVIDENCE_REGION: "" }, { LT_EVIDENCE_ACCESS_KEY_ID: "" }, { LT_EVIDENCE_LOCK_MODE: "NONE" }, { LT_EVIDENCE_RETENTION_DAYS: "0" }, { LT_EVIDENCE_RETENTION_DAYS: "1.5" }]) assert.equal(archiveConfig({ ...ok, ...bad }).state, "invalid", JSON.stringify(bad));
});
await t("The pinned root is DigiCert Trusted Root G4", () => {
  const c = new X509Certificate(DIGICERT_TRUSTED_ROOT_G4);
  assert.equal(c.fingerprint256, "55:2F:7B:DC:F1:A7:AF:9E:6C:E6:72:01:7F:4F:12:AB:F7:72:40:C7:8E:76:1A:C2:03:D1:D9:D2:0A:C8:99:88"); assert.ok(c.ca && c.verify(c.publicKey));
});
await t("Test hooks cannot be used on Vercel", () => {
  process.env.VERCEL_ENV = "preview";
  try { assert.throws(() => setTestProvider(tsa.provider)); assert.throws(() => setTestEndpoint(s3.url)); assert.throws(() => setTestCredentialsHost(s3.url)); } finally { delete process.env.VERCEL_ENV; }
});
await t("Archive names: newest first in a listing, readable back, and separate for each deployment", () => {
  const keys = [1, 9, 10, 100, 99_999].map((seq) => checkpointKey({ ...point, seq }));
  assert.deepEqual([...keys].sort(), [...keys].reverse());
  assert.deepEqual(parseCheckpointKey(keys[3], "crfcu"), { seq: 100, hash: point.hash });
  for (const bad of [keys[3].replace("-100-", "-101-"), keys[3] + "x", keys[3].replace("crfcu", "hcb"), "", null]) assert.equal(parseCheckpointKey(bad, "crfcu"), null);
  assert.equal(archivePrefix({ VERCEL_ENV: "production" }), "production"); assert.equal(archivePrefix({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "Feature/Évidence..x" }), "preview-feature-vidence-x");
  assert.throws(() => statementOf({ ...point, tenant: "a\nb" })); assert.throws(() => packageKey("../x", point.hash));
});

// ---------- timestamps
setTestProvider(tsa.provider);
const good = await requestTimestamp(data);
const check = (der, over = {}) => verifyResponse(der, { data, root: tsa.root, ...over });
await t("Timestamp: an answer that also holds the root's key certified by an older root verifies (as DigiCert sends it), and adds no trust", async () => {
  const cross = (q, res, query) => { res.writeHead(200, { "content-type": "application/timestamp-reply" }); res.end(tsa.reply(query, "tsa-cross")); };
  tsa.state.respond = cross;
  try {
    const r = await requestTimestamp(data); assert.ok((await verifyResponse(r.response, { data, root: tsa.root })).serial);
    await assert.rejects(verifyResponse(r.response, { data, root: DIGICERT_TRUSTED_ROOT_G4 }), code("untrusted_certificate"));
  } finally { tsa.state.respond = null; }
});
await t("Timestamp: a correct answer verifies, here and with openssl; only the hash is sent", async () => {
  assert.ok(Math.abs(good.time - Date.now()) < 60_000);
  assert.equal((await check(good.response)).serial, good.serial);
  const f = join(tsa.dir, "good.tsr"), d = join(tsa.dir, "good.txt"); writeFileSync(f, good.response); writeFileSync(d, data);
  assert.match(tsa.ssl("ts", "-verify", "-data", d, "-in", f, "-CAfile", tsa.rootFile).toString(), /Verification: OK/);
  const sent = tsa.calls.at(-1); assert.equal(sent.type, "application/timestamp-query");
  assert.ok(sent.query.includes(Buffer.from(sha256(data), "hex")) && !sent.query.includes("crfcu") && sent.query.length < 100);
});
await t("Timestamp: a different statement is refused (wrong imprint)", async () => {
  await assert.rejects(check(good.response, { data: Buffer.from(statementOf({ ...point, seq: 43 })) }), code("wrong_imprint"));
  tsa.state.respond = (_q, res) => { res.writeHead(200, { "content-type": "application/timestamp-reply" }); res.end(good.response); }; // right imprint, but an old answer
  await assert.rejects(requestTimestamp(data), code("wrong_nonce")); tsa.state.respond = null;
});
await t("Timestamp: wrong or missing nonce is refused", async () => {
  const digest = createHash("sha256").update(data).digest(); const nonce = Buffer.concat([Buffer.from([1]), randomBytes(15)]);
  const answer = tsa.reply(buildRequest(digest, nonce));
  assert.ok(await check(answer, { nonce, now: Date.now() }));
  await assert.rejects(check(answer, { nonce: randomBytes(16) }), code("wrong_nonce"));
  await assert.rejects(check(answer, { nonce, now: Date.now() - 3600_000 }), code("implausible_time"));
  const q = join(tsa.dir, "nonce-free.tsq"); tsa.ssl("ts", "-query", "-digest", digest.toString("hex"), "-sha256", "-cert", "-no_nonce", "-out", q);
  const without = tsa.reply(readFileSync(q)); assert.ok(await check(without)); await assert.rejects(check(without, { nonce }), code("wrong_nonce"));
});
await t("Timestamp: an expired certificate, an unknown root and a certificate from a non-authority are refused", async () => {
  const q = buildRequest(createHash("sha256").update(data).digest(), Buffer.from([1, 2, 3]));
  await assert.rejects(check(tsa.reply(q, "expired")), (e) => ["certificate_not_valid_at_time", "untrusted_certificate"].includes(e.code));
  await assert.rejects(check(tsa.reply(q, "untrusted")), code("untrusted_certificate"));
  await assert.rejects(check(good.response, { root: tsa.otherRoot }), code("untrusted_certificate"));
  await assert.rejects(check(tsa.reply(q, "not-ca-child")), code("untrusted_certificate"));
});
// Wraps a CMS signature made by another certificate as a granted response.
const wrap = (cms) => Buffer.from(new asn1js.Sequence({ value: [new asn1js.Sequence({ value: [new asn1js.Integer({ value: 0 })] }), asn1js.fromBER(new Uint8Array(cms).buffer).result] }).toBER());
const infoOf = (der) => { const r = new pkijs.TimeStampResp({ schema: asn1js.fromBER(new Uint8Array(der).buffer).result }); return Buffer.from(new pkijs.SignedData({ schema: r.timeStampToken.content }).encapContentInfo.eContent.getValue()); };
await t("Timestamp: the certificate must be for timestamping only, and be named in the signature", async () => {
  const info = infoOf(good.response);
  assert.ok(await check(wrap(tsa.signInfo(info, "tsa"))), "the same construction with the right certificate is accepted");
  await assert.rejects(check(wrap(tsa.signInfo(info, "server"))), code("not_a_timestamping_certificate"));
  await assert.rejects(check(wrap(tsa.signInfo(info, "both"))), code("not_a_timestamping_certificate"));
  await assert.rejects(check(wrap(tsa.signInfo(info, "tsa", { cades: false }))), code("no_signing_certificate"));
});
await t("Timestamp: no single changed byte is accepted as something else", async () => {
  let refused = 0; let harmless = 0;
  for (let i = 0; i < good.response.length; i += 7) {
    const altered = Buffer.from(good.response); altered[i] ^= 0x01;
    try { const v = await check(altered); assert.equal(v.time.getTime(), good.time.getTime()); assert.equal(v.serial, good.serial); harmless++; }
    catch (e) { assert.equal(e.name, "TimestampError", `byte ${i}: ${e.stack}`); refused++; }
  }
  assert.ok(refused > 250 && harmless < refused / 20, `${refused} refused, ${harmless} without effect`);
  for (const cut of [0, 1, 50, good.response.length - 1]) await assert.rejects(check(good.response.subarray(0, cut)), { name: "TimestampError" });
  await assert.rejects(check(Buffer.concat([good.response, Buffer.from([0])])), code("malformed"));
});
await t("Timestamp: refusals, redirects, oversized answers and time-outs end with a short code", async () => {
  const answer = (status, headers, body) => (_q, res) => { res.writeHead(status, headers); res.end(body); }; const type = { "content-type": "application/timestamp-reply" };
  for (const [respond, want] of [[answer(500, {}, ""), "http_500"], [answer(302, { location: tsa.url }, ""), "connection_failed"], [answer(200, { "content-type": "text/html" }, "x"), "wrong_content_type"], [answer(200, type, Buffer.alloc(70_000)), "response_too_large"],
    [answer(200, type, Buffer.from("30053003020102", "hex")), "not_granted"], [(req) => req.socket.destroy(), "connection_failed"]]) {
    tsa.state.respond = respond; await assert.rejects(requestTimestamp(data), code(want));
  }
  tsa.state.respond = null;
  await assert.rejects(requestTimestamp(data, { fetchImpl: async () => { throw new DOMException("x", "TimeoutError"); } }), code("timeout"));
});
await t("Timestamp: stays valid after the authority's certificate expires, because it was valid at the time", async () => {
  tsa.issueShort(4); const der = tsa.reply(buildRequest(createHash("sha256").update(data).digest(), Buffer.from([1])), "short"); assert.ok(await check(der));
  await new Promise((r) => setTimeout(r, 5000)); assert.ok(await check(der));
  const f = join(tsa.dir, "short.tsr"); writeFileSync(f, der); writeFileSync(join(tsa.dir, "short.txt"), data);
  assert.throws(() => tsa.ssl("ts", "-verify", "-data", join(tsa.dir, "short.txt"), "-in", f, "-CAfile", tsa.rootFile), "openssl applies today's date, which verify-evidence.sh allows for");
});

// ---------- write-once storage
useArchive(); setTestEndpoint(s3.url);
await t("Archive: an upload is signed, checksummed and locked, and an existing object is never replaced", async () => {
  const key = checkpointKey(point); const r = await put(key, "one", "application/json");
  assert.equal(r.existed, false); assert.equal(r.lockMode, "COMPLIANCE"); assert.ok(r.versionId);
  const h = s3.calls.at(-1).headers; const days = (Date.parse(h["x-amz-object-lock-retain-until-date"]) - Date.now()) / 86_400_000;
  assert.equal(h["x-amz-object-lock-mode"], "COMPLIANCE"); assert.ok(days > 759.9 && days <= 760); assert.equal(h["if-none-match"], "*");
  assert.equal(h["x-amz-checksum-sha256"], createHash("sha256").update("one").digest("base64"));
  assert.equal((await put(key, "two", "application/json")).existed, true);
  assert.equal(s3.objects.get(key).length, 1); assert.equal(s3.objects.get(key)[0].body.toString(), "one");
  assert.equal(s3.remove(key, r.versionId), "AccessDenied");
});
await t("Archive: a bucket without Object Lock, a wrong key and a refused request fail; a brief outage is retried", async () => {
  const plain = await startS3({ ...creds, lockEnabled: false, versioned: false }); const key = (n) => checkpointKey({ ...point, seq: n });
  setTestEndpoint(plain.url); await assert.rejects(put(key(1), "x", "text/plain"), code("s3_400_invalidrequest"));
  useArchive({ LT_EVIDENCE_LOCK_MODE: "BUCKET_DEFAULT" }); await assert.rejects(put(key(1), "x", "text/plain"), code("bucket_not_versioned"));
  await plain.close(); await assert.rejects(put(key(1), "x", "text/plain"), code("connection_failed"));
  setTestEndpoint(s3.url); useArchive({ LT_EVIDENCE_LOCK_MODE: "BUCKET_DEFAULT" }); assert.equal((await put(key(2), "x", "text/plain")).retainUntil, null);
  assert.equal(s3.calls.at(-1).headers["x-amz-object-lock-mode"], undefined); delete process.env.LT_EVIDENCE_LOCK_MODE;
  useArchive({ LT_EVIDENCE_SECRET_ACCESS_KEY: "wrong" }); await assert.rejects(put(key(3), "x", "text/plain"), code("s3_403_signaturedoesnotmatch")); useArchive();
  s3.state.fail = { status: 503, code: "SlowDown", times: 2 }; assert.equal((await put(key(4), "x", "text/plain")).existed, false);
  s3.state.fail = { status: 503, code: "SlowDown" }; await assert.rejects(put(key(5), "x", "text/plain"), code("s3_503_slowdown")); s3.state.fail = null;
  await assert.rejects(put("local/../secrets/xx", "x", "text/plain"), code("invalid_key"));
});
await t("Archive: listing pages through names and shows objects hidden behind a delete marker", async () => {
  s3.state.pageSize = 2; const before = await list(checkpointFolder("crfcu"), { maxPages: 10 });
  assert.equal(before.complete, true); assert.equal(before.keys.length, 3); assert.equal(before.hidden.length, 0);
  assert.equal((await list(checkpointFolder("crfcu"), { maxPages: 1 })).complete, false);
  assert.equal(s3.remove(checkpointKey(point)), "marker"); const after = await list(checkpointFolder("crfcu"), { maxPages: 10 });
  assert.deepEqual(after.hidden, [checkpointKey(point)]); assert.ok(after.keys.includes(checkpointKey(point)));
  s3.state.pageSize = 1000; s3.state.allowList = false; await assert.rejects(list(checkpointFolder("crfcu")), code("s3_403_accessdenied")); s3.state.allowList = true;
});
await t("Archive: a container uses its role's temporary credentials, renews them, and falls back to nothing", async () => {
  const { createServer } = await import("node:http"); const role = { AccessKeyId: "r".repeat(16), SecretAccessKey: randomBytes(20).toString("hex"), Token: randomBytes(30).toString("hex") }; const path = "/v2/credentials/test-1"; let answer = {}; const asked = [];
  const agent = createServer((req, res) => { asked.push(req.url); res.writeHead(answer.status ?? 200); res.end(answer.body ?? JSON.stringify({ ...role, Expiration: new Date(Date.now() + (answer.minutes ?? 360) * 60_000).toISOString() })); }); await new Promise((r) => agent.listen(0, "127.0.0.1", r));
  const bucket = await startS3({ accessKeyId: role.AccessKeyId, secretAccessKey: role.SecretAccessKey, sessionToken: role.Token, region: creds.region }); const key = (n) => checkpointKey({ ...point, seq: 500 + n }); const env = { ...process.env };
  try {
    delete process.env.LT_EVIDENCE_ACCESS_KEY_ID; delete process.env.LT_EVIDENCE_SECRET_ACCESS_KEY; assert.equal(archiveConfig().state, "invalid");
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = path; setTestCredentialsHost(`http://127.0.0.1:${agent.address().port}`); setTestEndpoint(bucket.url); assert.equal(archiveConfig().credentialSource, "container-role");
    await Promise.all([put(key(1), "x", "text/plain"), put(key(2), "x", "text/plain")]); await list(checkpointFolder("crfcu")); assert.deepEqual(asked, [path], "one lookup for all requests"); assert.equal(bucket.calls.at(-1).headers["x-amz-security-token"], role.Token);
    answer = { minutes: 4 }; setTestCredentialsHost(`http://127.0.0.1:${agent.address().port}`); await put(key(3), "x", "text/plain"); await put(key(4), "x", "text/plain"); assert.equal(asked.length, 3, "renewed when less than five minutes are left");
    for (const bad of [{ status: 500 }, { body: "{}" }, { body: "x" }, { minutes: -1 }, { body: "x".repeat(20_000) }]) { answer = bad; await assert.rejects(put(key(5), "x", "text/plain"), code("credentials_unavailable")); }
    answer = {}; await put(key(5), "x", "text/plain"); bucket.state.fail = { status: 400, code: "ExpiredToken", times: 1 }; const n = asked.length; await assert.rejects(put(key(6), "x", "text/plain"), code("s3_400_expiredtoken")); await put(key(6), "x", "text/plain"); assert.equal(asked.length, n + 1, "refused as expired: asked again");
    const uri = (u, more = {}) => credentialSource({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: u, ...more }); for (const u of ["", "v2/x", "//evil.example/x", "/x?y", "/a@evil", "http://x/"]) assert.equal(uri(u), null, u);
    assert.equal(uri(path, { VERCEL: "1" }), null, "never on Vercel"); assert.equal(uri(path, { LT_EVIDENCE_ACCESS_KEY_ID: "x" }), null, "half a key is a mistake, not a reason to use the role"); assert.equal(uri(path, { LT_EVIDENCE_ACCESS_KEY_ID: "x", LT_EVIDENCE_SECRET_ACCESS_KEY: "y" }), "access-key");
    for (const secret of [role.SecretAccessKey, role.Token]) assert.ok(!logs.join().includes(secret));
  } finally { setTestCredentialsHost(null); Object.assign(process.env, env); delete process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI; setTestEndpoint(s3.url); agent.closeAllConnections(); agent.close(); await bucket.close(); }
  assert.equal((await awsCredentials()).accessKeyId, creds.accessKeyId);
});
await t("Package files: the archive opens with tar, and its bytes depend only on its content", () => {
  const dir = mkdtempSync(join(tmpdir(), "lt-tar-")); const files = [["d/a.txt", "one"], ["d/empty.txt", ""], ["d/run.sh", "x".repeat(1000)]];
  try {
    assert.ok(tar(files, 1).equals(tar(files, 1))); writeFileSync(join(dir, "x.tar"), tar(files, 1_700_000_000)); execFileSync("tar", ["-xf", "x.tar"], { cwd: dir });
    for (const [n, c] of files) assert.equal(readFileSync(join(dir, n), "utf8"), c);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
s3.objects.clear(); setTestEndpoint(null); setTestProvider(null); for (const k of CLEAR) delete process.env[k];

// ---------- with a local database
let host = null; try { host = new URL(process.env.DATABASE_URL).hostname; } catch { /* not set */ }
if (!["localhost", "127.0.0.1"].includes(host)) console.log("SKIP  Evidence copies of a real ledger (DATABASE_URL is not a local database)");
else {
  const { default: pg } = await import("pg"); const { ownerClient, parseDatabaseUrl, pool, setTenant, TLS, withTenant } = await import("../server/db.js");
  const src = new URL(process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL); const db = src.pathname.slice(1); const scratch = `${db}_evidence_${process.pid}`;
  const at = (name) => { const u = new URL(src); u.pathname = "/" + name; return u.toString(); };
  const admin = async (sql) => { const c = new pg.Client({ ...parseDatabaseUrl(at("postgres")), ssl: TLS }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } };
  for (let i = 0; ; i++) { try { await admin(`CREATE DATABASE "${scratch}" TEMPLATE "${db}"`); break; } catch (e) { if (e.code !== "55006" || i > 40) throw e; await new Promise((r) => setTimeout(r, 250)); } }
  process.env.DATABASE_URL = process.env.DATABASE_URL_UNPOOLED = at(scratch); process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
  const T = "hcb"; const dir = mkdtempSync(join(tmpdir(), "lt-evidence-"));
  const A = await import("../server/evidence/anchor.js"); const { appendEvents, verifyAndCheckpoint } = await import("../server/store.js"); const { buildPackage } = await import("../server/evidence/package.js");
  const { evidenceStatus } = await import("../server/evidence/status.js"); const { evidenceCopies } = await import("../server/jobs/duties/evidence.js"); const { noteVerification, verificationProblem } = await import("../server/ops/conditions.js");
  const { default: opsApi } = await import("../api/ops.js");
  let n = 0;
  const write = async (count = 1, text = "plain") => { await withTenant("ingest", T, (c) => appendEvents(c, Array.from({ length: count }, () => ({ eventId: `ev-${++n}-${randomBytes(3).toString("hex")}`, eventType: "human_review", occurredAt: new Date().toISOString(), source: "api", subjectRef: "LN-1", payload: { n, text } })))); A.noteLedgerWrite(T); };
  const one = (sql, p = []) => withTenant("app", T, async (c) => (await c.query(sql, p)).rows[0]);
  const owner = async (fn) => { const c = await ownerClient(); try { await c.query("BEGIN"); await setTenant(c, T); await fn(c); await c.query("COMMIT"); } finally { await c.end(); } };
  const alert = (key) => withTenant("app", T, async (c) => (await c.query("SELECT status, severity, detail FROM lt.ops_alerts WHERE dedupe_key = $1 ORDER BY id DESC LIMIT 1", [key])).rows[0]);
  const freshCompare = () => owner((c) => c.query("DELETE FROM lt.rate_limits"));
  const api = async (method, url, { headers = {}, body } = {}) => {
    const h = {}; const out = { status: 0, headers: h, body: null };
    const res = { setHeader: (k, v) => { h[k] = v; }, end: (b) => { out.body = b; }, set statusCode(s) { out.status = s; }, get statusCode() { return out.status; } };
    await opsApi({ method, url, headers, rawBody: Buffer.from(body ?? "") }, res); return out;
  };
  const verify = (folder, ...extra) => spawnSync("sh", ["public/verify-evidence.sh", folder, ...extra], { encoding: "utf8" });
  // The tests below count from event 1. The source database may already have a ledger here, so this copy starts empty.
  await owner(async (c) => {
    assert.equal((await c.query("SELECT current_database() AS d")).rows[0].d, scratch);
    for (const x of ["event_origins", "ledger_sweeps", "evidence_objects", "evidence_timestamps", "ledger_checkpoint_reviews", "ledger_checkpoints", "ledger_events"]) { await c.query(`ALTER TABLE lt.${x} DISABLE TRIGGER USER`); await c.query(`DELETE FROM lt.${x} WHERE tenant_id = $1`, [T]); await c.query(`ALTER TABLE lt.${x} ENABLE TRIGGER USER`); }
  });
  try {
    await t("Database, switched off: a write still gets a signed checkpoint, nothing is sent, and the duty is skipped", async () => {
      const calls = [tsa.calls.length, s3.calls.length]; await write(3); await A.settled();
      const cp = await one("SELECT max(seq)::int AS seq FROM lt.ledger_checkpoints"); assert.equal(cp.seq, 3);
      assert.deepEqual([tsa.calls.length, s3.calls.length], calls);
      await assert.rejects(evidenceCopies.run({ tenants: async () => [T], remainingMs: () => 50_000 }), code("evidence_not_configured"));
      assert.equal((await evidenceStatus(T)).archive.state, "not_configured");
    });
    useArchive(); setTestEndpoint(s3.url); setTestProvider(tsa.provider);
    await t("Database: a write is signed, archived and timestamped in the background", async () => {
      await write(2); await A.settled(); const s = await evidenceStatus(T);
      assert.equal(s.checkpoints[0].seq, 5); assert.ok(s.checkpoints[0].timestamp && s.checkpoints[0].archived.retainUntil); assert.ok(s.checkpoints[1].archived, "the earlier checkpoint was caught up");
      assert.deepEqual(s.pending, { events: 0, checkpoints: 0, timestamps: 0 });
      const names = [...s3.objects.keys()]; assert.equal(names.filter((k) => k.startsWith("local/checkpoints/hcb/")).length, 2); assert.equal(names.filter((k) => k.endsWith(".tsr")).length, 1);
    });
    await t("Database: 25 writes at once end with the last event signed and archived, and one timestamp per interval", async () => {
      const stamps = tsa.calls.length; await Promise.all(Array.from({ length: 25 }, () => write())); await A.settled();
      const s = await evidenceStatus(T); assert.equal(s.checkpoints[0].seq, 30); assert.ok(s.checkpoints[0].archived); assert.equal(s.pending.events + s.pending.checkpoints, 0); assert.equal(tsa.calls.length, stamps);
      assert.equal((await verifyAndCheckpoint(T)).verification.ok, true);
    });
    await t("Database: the hash input is the exact text behind every stored hash, special characters included", async () => {
      await write(1, "Zażółć \"quoted\" \\ back\nline\ttab 日本 \u2028 'x' $(id) `id` %s"); await A.settled();
      const bad = await one("SELECT count(*)::int AS n FROM lt.ledger_events e WHERE encode(sha256(convert_to(lt.event_hash_text(e.hash_version, e.prev_hash, e.tenant_id, e.seq, e.event_id, e.event_type, e.occurred_at, e.source, e.subject_ref, e.payload, e.recorded_at), 'UTF8')), 'hex') <> e.hash OR lt.event_hash_text(e.hash_version, e.prev_hash, e.tenant_id, e.seq, e.event_id, e.event_type, e.occurred_at, e.source, e.subject_ref, e.payload, e.recorded_at) LIKE E'%\\n%'");
      assert.equal(bad.n, 0);
    });

    // ---- the examiner's package
    await evidenceCopies.run({ tenants: async () => [T], remainingMs: () => 50_000 });
    const pkg = await buildPackage(T); writeFileSync(join(dir, "p.tar.gz"), pkg.bytes); execFileSync("tar", ["-xzf", "p.tar.gz"], { cwd: dir });
    const folder = join(dir, pkg.name.replace(/\.tar\.gz$/, ""));
    const altered = (change) => { const d = join(dir, "altered"); rmSync(d, { recursive: true, force: true }); cpSync(folder, d, { recursive: true }); change((f, fn) => writeFileSync(join(d, f), fn(readFileSync(join(d, f)))), d); return d; };
    const lines = (fn) => (b) => fn(b.toString("utf8").split("\n").slice(0, -1)).join("\n") + "\n";
    await t("Package: verifies with openssl alone, against the examiner's own root, and is reproducible", async () => {
      assert.equal(pkg.manifest.lastSequence, 31); assert.ok(pkg.manifest.timestamp);
      const r = verify(folder, "--root", tsa.rootFile); assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /Events 1 to 31 of hcb are unbroken/); assert.match(r.stdout, /Result: these events existed, exactly as shown, at /);
      assert.equal(verify(folder).status, 2, "the local authority is not one the script knows"); assert.equal((await buildPackage(T)).sha256, pkg.sha256);
    });
    await t("Package: every alteration is found", () => {
      const cases = {
        "an edited event": altered((e) => e("events.txt", lines((l) => l.map((x, i) => (i === 9 ? x.replace("plain", "plaim") : x))))),
        "a removed event": altered((e) => e("events.txt", lines((l) => l.filter((_, i) => i !== 9)))),
        "a removed last event": altered((e) => e("events.txt", lines((l) => l.slice(0, -1)))),
        "a renumbered first event": altered((e) => e("events.txt", lines((l) => l.slice(0).map((x, i) => (i ? x : x.replace('"hcb", 1,', '"hcb", 0,')))))),
        "an edited time of recording": altered((e) => e("events.txt", lines((l) => l.map((x, i) => (i === 9 ? x.replace(/\d(Z"\])$/, (_, z) => (x.at(-4) === "1" ? "2" : "1") + z) : x))))),
        "an event relabelled as hash version 1": altered((e) => e("events.txt", lines((l) => l.map((x, i) => (i === 9 ? "[" + x.slice(4) : x))))),
        "swapped events": altered((e) => e("events.txt", lines((l) => { [l[3], l[4]] = [l[4], l[3]]; return l; }))),
        "an added event": altered((e) => e("events.txt", lines((l) => [...l, l.at(-1)]))),
        "another institution": altered((e) => e("checkpoint.txt", (b) => b.toString().replace("hcb", "crfcu"))),
        "an edited statement": altered((e) => e("checkpoint.txt", (b) => b + "\n")),
        "an edited timestamp": altered((e) => e("timestamp.tsr", (b) => { b[b.length - 20] ^= 1; return b; })),
      };
      for (const [name, d] of Object.entries(cases)) { const r = verify(d, "--root", tsa.rootFile); assert.equal(r.status, 1, `${name}: ${r.stdout}`); assert.match(r.stdout, /does NOT verify/, name); }
      const rebuilt = altered((e) => { // a forger who recomputes the whole chain still lacks a timestamp for the new statement
        let prev = "0".repeat(64); e("events.txt", lines((l) => l.map((x) => { const y = `[2, "${prev}` + x.replace("plain", "edited").slice(69); prev = sha256(y); return y; })));
        e("checkpoint.txt", (b) => b.toString().replace(/head: .*/, "head: " + prev));
      });
      const r = verify(rebuilt, "--root", tsa.rootFile); assert.equal(r.status, 1); assert.match(r.stdout, /PASS {2}Events 1 to 31/); assert.match(r.stdout, /FAIL {2}the timestamp is not valid/);
      const foreign = verify(folder, "--root", tsa.otherRootFile); assert.equal(foreign.status, 1); assert.match(foreign.stdout, /FAIL {2}the timestamp is not valid/);
      const unstamped = verify(altered((_e, d) => rmSync(join(d, "timestamp.tsr")))); assert.equal(unstamped.status, 2); assert.match(unstamped.stdout, /no outside proof/);
    });
    await t("Package: events of both hash versions verify, the limit of version 1 is stated, and a step back is refused", () => {
      const ledger = (versions) => altered((_e, d) => { let prev = "0".repeat(64); const out = versions.map((v, i) => { const x = JSON.stringify([...(v === 2 ? [2] : []), prev, "hcb", i + 1, "e" + i]).replace(/,/g, ", "); prev = sha256(x); return x + "\n"; });
        writeFileSync(join(d, "events.txt"), out.join("")); writeFileSync(join(d, "checkpoint.txt"), statementOf({ tenant: "hcb", seq: versions.length, hash: prev })); rmSync(join(d, "timestamp.tsr")); });
      const mixed = verify(ledger([1, 1, 2, 2])); assert.equal(mixed.status, 2, mixed.stdout); assert.match(mixed.stdout, /Up to event 2, the hash covers everything except the time/);
      const back = verify(ledger([1, 2, 1])); assert.equal(back.status, 1); assert.match(back.stdout, /event 3 has an older hash version/);
    });
    await t("Package: still verifies after the authority's certificate has expired, and says so", () => {
      const d = altered(() => {}); // only the timestamp step is under test, so a one-event ledger will do
      const line = JSON.stringify(["0".repeat(64), "crfcu", 1]).replace(/,/g, ", "); const head = sha256(line); tsa.issueShort(4);
      const text = statementOf({ tenant: "crfcu", seq: 1, hash: head }); writeFileSync(join(d, "events.txt"), line + "\n"); writeFileSync(join(d, "checkpoint.txt"), text);
      writeFileSync(join(d, "timestamp.tsr"), tsa.reply(buildRequest(createHash("sha256").update(text).digest(), Buffer.from([1])), "short"));
      const now = verify(d, "--root", tsa.rootFile); assert.equal(now.status, 0, now.stdout); assert.ok(!/has expired/.test(now.stdout));
      execFileSync("sleep", ["5"]); const later = verify(d, "--root", tsa.rootFile); assert.equal(later.status, 0, later.stdout); assert.match(later.stdout, /NOTE {2}A certificate of the authority has expired since/);
    });
    await t("Package API: a key or a permitted session exports only its own ledger; only a key archives", async () => {
      const key = async (role) => { const c = await ownerClient(); try { return (await c.query("SELECT lt.create_api_key('hcb', $1, 'test') AS k", [role])).rows[0].k; } finally { await c.end(); } };
      const auth = async (role) => ({ authorization: "Bearer " + (await key(role)), "content-type": "application/json" }); const url = "/api/ops?op=evidence-package"; const objects = s3.objects.size;
      const { createSession } = await import("../server/session.js"); const as = async (role, isDemo = true) => ({ host: "localhost", cookie: "lt_session_dev=" + (await createSession({ tenant: T, role, user: "EMP-TEST", userName: "Test", isDemo })).token });
      const got = await api("GET", url + "&tenant=crfcu", { headers: await as("internal_auditor") }); assert.equal(got.status, 200); assert.equal(sha256(got.body), pkg.sha256, "the session's institution, whatever the address says"); assert.equal(s3.objects.size, objects);
      for (const role of ["executive", "lending_manager", "underwriter", "external_examiner"]) assert.equal((await api("GET", url, { headers: await as(role) })).status, 403, role);
      const adminKey = await auth("system_admin"); assert.equal((await api("GET", url + "&tenant=crfcu", { headers: adminKey })).headers["x-lendtrace-sha256"], pkg.sha256);
      assert.equal((await api("GET", url, { headers: await auth("reader") })).status, 403);
      assert.equal((await api("GET", url + "&tenant=hcb")).status, 401); const demo = await as("internal_auditor"); process.env.LT_DEMO_MODE = "off"; assert.equal((await api("GET", url, { headers: demo })).status, 401); process.env.LT_DEMO_MODE = "on";
      const body = JSON.stringify({ action: "archive_evidence_package" }); assert.equal((await api("POST", "/api/ops", { body, headers: { "content-type": "application/json" } })).status, 401);
      const first = await api("POST", "/api/ops", { body, headers: adminKey }); assert.equal(first.status, 200, first.body); const j = JSON.parse(first.body);
      assert.equal(j.sha256, pkg.sha256); assert.equal(j.lockMode, "COMPLIANCE"); assert.equal(sha256(s3.objects.get(j.key)[0].body), pkg.sha256);
      assert.equal(JSON.parse((await api("POST", "/api/ops", { body, headers: adminKey })).body).alreadyStored, true); assert.equal(s3.objects.get(j.key).length, 1);
    });

    // ---- outages
    await t("Database: an archive outage does not lose anything; it is caught up, and a long one opens and closes an alert", async () => {
      s3.state.fail = { status: 503, code: "SlowDown" }; await write(); await A.settled();
      assert.equal((await evidenceStatus(T)).pending.checkpoints, 1); assert.equal(await A.noteBehind(T), null, "not late yet");
      await owner(async (c) => { await c.query("ALTER TABLE lt.ledger_checkpoints DISABLE TRIGGER checkpoint_no_mutation"); await c.query("UPDATE lt.ledger_checkpoints SET created_at = now() - interval '2 hours' WHERE id = (SELECT max(id) FROM lt.ledger_checkpoints WHERE tenant_id = 'hcb')"); await c.query("ALTER TABLE lt.ledger_checkpoints ENABLE TRIGGER checkpoint_no_mutation"); });
      await A.maintain(T); const a = await alert("evidence-behind"); assert.equal(a.status, "open"); assert.match(a.detail, /1 checkpoint not archived/);
      s3.state.fail = null; A.resumeAnchoring(); await A.maintain(T); assert.equal((await evidenceStatus(T)).pending.checkpoints, 0); assert.equal((await alert("evidence-behind")).status, "recovered");
      tsa.state.respond = (_q, res) => { res.writeHead(500); res.end(); }; await write(); await A.settled(); const r = await A.anchor(T, { daily: true }); assert.deepEqual(r.failures, [{ what: "stamped", code: "http_500" }]); tsa.state.respond = null; A.resumeAnchoring();
      assert.equal((await A.anchor(T, { daily: true })).stamped, 1);
    });

    // ---- the gap: deletion of the newest events
    const removeAfter = (seq) => owner(async (c) => {
      for (const [table, trigger] of [["ledger_events", "ledger_no_mutation"], ["ledger_checkpoints", "checkpoint_no_mutation"], ["evidence_objects", "evidence_objects_no_mutation"], ["evidence_timestamps", "evidence_timestamps_no_mutation"]]) {
        await c.query(`ALTER TABLE lt.${table} DISABLE TRIGGER ${trigger}`); await c.query(`DELETE FROM lt.${table} WHERE tenant_id = 'hcb' AND seq > $1`, [seq]); await c.query(`ALTER TABLE lt.${table} ENABLE TRIGGER ${trigger}`);
      }
    });
    await t("Gap closed: newest events deleted with every trace in the database are found at the next write", async () => {
      await removeAfter(28); const inside = await verifyAndCheckpoint(T); assert.equal(verificationProblem(inside), null, "inside the database nothing looks wrong");
      await freshCompare(); await write(); await A.settled(); const a = await alert("evidence-mismatch");
      assert.equal(a.status, "open"); assert.equal(a.severity, "critical"); assert.match(a.detail, /signed checkpoint at sequence 33, but the ledger ends at 29/);
    });
    await t("Gap closed: it stays found after new events pass the old length, and the daily duty finds it too", async () => {
      await write(20); await A.settled(); const r = await A.compareWithArchive(T); assert.equal(r.ok, false); assert.match(r.problem, /no longer matches \d+ archived checkpoints?, first at sequence \d+/);
      const d = await evidenceCopies.run({ tenants: async () => [T], remainingMs: () => 50_000 }); assert.equal(d.response.evidence[0].matchesArchive, false); assert.ok(!JSON.stringify(d.counts).includes(T));
    });
    await t("An explained difference closes the alert; the app itself cannot explain one", async () => {
      await assert.rejects(withTenant("app", T, (c) => c.query("INSERT INTO lt.evidence_exceptions (tenant_id, seq, hash, reason) VALUES ('hcb', 1, $1, 'nothing')", [point.hash])), code("42501"));
      const { rows } = await (async () => { const c = await ownerClient(); try { await c.query("BEGIN"); await setTenant(c, T); return { rows: [...s3.objects.keys()].map((k) => parseCheckpointKey(k, T)).filter(Boolean) }; } finally { await c.end(); } })();
      await owner(async (c) => { for (const p of rows) await c.query("INSERT INTO lt.evidence_exceptions (tenant_id, seq, hash, reason) SELECT 'hcb', $1::bigint, $2::text, 'restored from backup in a test' WHERE NOT EXISTS (SELECT 1 FROM lt.ledger_events WHERE tenant_id = 'hcb' AND seq = $1 AND hash = $2)", [p.seq, p.hash]); });
      assert.equal((await A.compareWithArchive(T)).ok, true); assert.equal((await alert("evidence-mismatch")).status, "recovered"); assert.ok((await evidenceStatus(T)).explainedDifferences > 0);
    });
    await t("A chain rewritten by someone who also holds the signing key is found; an emptied archive and a hidden object are found", async () => {
      await owner(async (c) => { // rewrite the last event and re-sign everything consistently
        const e = (await c.query("SELECT * FROM lt.ledger_events WHERE tenant_id = 'hcb' ORDER BY seq DESC LIMIT 1")).rows[0]; const { checkpointMac } = await import("../server/keys.js");
        await c.query("ALTER TABLE lt.ledger_events DISABLE TRIGGER ledger_no_mutation"); await c.query("ALTER TABLE lt.ledger_checkpoints DISABLE TRIGGER checkpoint_no_mutation");
        const h = (await c.query("UPDATE lt.ledger_events e SET payload = '{\"n\": 0}', hash = lt.event_hash(prev_hash, tenant_id, seq, event_id, event_type, occurred_at, source, subject_ref, '{\"n\": 0}') WHERE id = $1 RETURNING hash", [e.id])).rows[0].hash;
        await c.query("UPDATE lt.ledger_checkpoints SET hash = $1, mac = $2 WHERE tenant_id = 'hcb' AND seq = $3", [h, checkpointMac(T, Number(e.seq), h), e.seq]);
        await c.query("ALTER TABLE lt.ledger_events ENABLE TRIGGER ledger_no_mutation"); await c.query("ALTER TABLE lt.ledger_checkpoints ENABLE TRIGGER checkpoint_no_mutation");
      });
      assert.equal(verificationProblem(await verifyAndCheckpoint(T)), null, "inside the database nothing looks wrong"); assert.equal((await A.compareWithArchive(T)).ok, false);
      const other = "crfcu"; await withTenant("ingest", other, (c) => appendEvents(c, [{ eventId: "x1", eventType: "human_review", occurredAt: new Date().toISOString(), source: "api", payload: {} }])); await A.anchor(other); assert.equal((await A.compareWithArchive(other)).ok, true);
      const kept = new Map(s3.objects); s3.objects.clear(); assert.match((await A.compareWithArchive(other)).problem, /(is|are) not in the archive/); for (const [k, v] of kept) s3.objects.set(k, v); assert.equal((await A.compareWithArchive(other)).ok, true);
      s3.remove([...s3.objects.keys()].find((k) => k.startsWith("local/checkpoints/crfcu/"))); const r = await A.compareWithArchive(other); assert.equal(r.ok, false); assert.match(r.problem, /hidden with a delete marker/);
    });
    await t("Without permission to list, the comparison is reported as failed, never as passed", async () => {
      const before = await one("SELECT count(*)::int AS n FROM lt.evidence_checks"); s3.state.allowList = false; A.resumeAnchoring();
      const r = await A.anchor(T, { daily: true }); s3.state.allowList = true; assert.ok(r.failures.some((f) => f.what === "compared" && f.code === "s3_403_accessdenied")); assert.equal(r.comparison, undefined);
      assert.equal((await one("SELECT count(*)::int AS n FROM lt.evidence_checks")).n, before.n);
    });
    await t("A damaged checkpoint is never signed over; the verification alert opens at the next write", async () => {
      await owner(async (c) => { await c.query("INSERT INTO lt.ledger_checkpoints (tenant_id, seq, hash, mac, key_id) SELECT 'hcb', seq, hash, repeat('0', 64), 'cp1' FROM lt.ledger_events WHERE tenant_id = 'hcb' ORDER BY seq DESC LIMIT 1"); });
      const before = await one("SELECT count(*)::int AS n FROM lt.ledger_checkpoints"); await noteVerification(T, { verification: { ok: true }, checkpoint: null }, { force: true }); await write(); await A.settled();
      assert.equal((await one("SELECT count(*)::int AS n FROM lt.ledger_checkpoints")).n, before.n); assert.equal((await alert("ledger-verification")).status, "open");
    });
    // ---- docs/EVIDENCE.md, section 2: each row of the table, what it detects and what it does not
    const { verifyDaily } = await import("../server/ledger.js"); let made = 0;
    const scenario = async (change) => { // a ledger of 12 events in 4 checkpoints, all archived; then the change
      const S = `ev_s${++made}`; const c = await ownerClient();
      try {
        await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'scenario')", [S]);
        for (let b = 0; b < 4; b++) { await withTenant("ingest", S, (x) => appendEvents(x, [1, 2, 3].map((i) => ({ eventId: `b${b}-${i}`, eventType: "human_review", occurredAt: new Date().toISOString(), source: "api", payload: { b, i } })))); await A.anchor(S); }
        await c.query("BEGIN"); await setTenant(c, S); for (const x of ["ledger_events", "ledger_checkpoints", "evidence_objects", "evidence_timestamps"]) await c.query(`ALTER TABLE lt.${x} DISABLE TRIGGER USER`);
        await change((sql) => c.query(sql.replaceAll("$S", `'${S}'`)), S); for (const x of ["ledger_events", "ledger_checkpoints", "evidence_objects", "evidence_timestamps"]) await c.query(`ALTER TABLE lt.${x} ENABLE TRIGGER USER`); await c.query("COMMIT");
      } finally { await c.end(); }
      const bucket = (await A.compareWithArchive(S)).ok; const quick = (await verifyAndCheckpoint(S, { mode: "incremental" })).verification.ok; const full = (await verifyAndCheckpoint(S)).verification.ok; const daily = (await verifyDaily([S], { deadline: Date.now() + 20_000 })).get(S).verification.ok;
      return { quick: !quick, bucket: !bucket, daily: !daily, full: !full };
    };
    const rehash = async (q, S, from, sign) => { // recompute every hash from an event on, and re-sign the checkpoints if the key is known
      const { checkpointMac } = await import("../server/keys.js"); const rows = (await q(`SELECT seq FROM lt.ledger_events WHERE tenant_id = $S AND seq >= ${from} ORDER BY seq`)).rows;
      for (const { seq } of rows) { await q(`UPDATE lt.ledger_events e SET prev_hash = (SELECT p.hash FROM lt.ledger_events p WHERE p.tenant_id = $S AND p.seq = ${seq} - 1) WHERE e.tenant_id = $S AND e.seq = ${seq}`); await q(`UPDATE lt.ledger_events e SET hash = lt.event_hash(prev_hash, tenant_id, seq, event_id, event_type, occurred_at, source, subject_ref, payload) WHERE e.tenant_id = $S AND e.seq = ${seq}`); }
      if (sign) for (const k of (await q("SELECT k.id, k.seq, e.hash FROM lt.ledger_checkpoints k JOIN lt.ledger_events e ON e.tenant_id = k.tenant_id AND e.seq = k.seq WHERE k.tenant_id = $S")).rows) await q(`UPDATE lt.ledger_checkpoints SET hash = '${k.hash}', mac = '${checkpointMac(S, Number(k.seq), k.hash)}' WHERE id = ${k.id}`);
    };
    const edit = "UPDATE lt.ledger_events SET payload = '{}' WHERE tenant_id = $S AND seq = "; const none = { quick: false, bucket: false, daily: false, full: false };
    const cases = [
      ["nothing changed", async () => {}, none],
      ["an old event edited, its hash left alone", (q) => q(edit + 2), { ...none, daily: true, full: true }],
      ["newest events removed, checkpoints left", (q) => q("DELETE FROM lt.ledger_events WHERE tenant_id = $S AND seq > 7"), { quick: true, bucket: true, daily: true, full: true }],
      ["newest events removed with every trace in the database", async (q) => { for (const x of ["ledger_events", "ledger_checkpoints", "evidence_objects", "evidence_timestamps"]) await q(`DELETE FROM lt.${x} WHERE tenant_id = $S AND seq > 6`); }, { ...none, bucket: true }],
      ["the chain rewritten from an old event on, without the key", async (q, S) => { await q(edit + 2); await rehash(q, S, 2, false); }, { quick: true, bucket: true, daily: true, full: true }],
      ["the chain rewritten and re-signed with the key", async (q, S) => { await q(edit + 2); await rehash(q, S, 2, true); }, { ...none, bucket: true }],
      ["an old checkpoint altered", (q) => q("UPDATE lt.ledger_checkpoints SET mac = repeat('0', 64) WHERE tenant_id = $S AND seq = 3"), { quick: true, bucket: false, daily: true, full: true }],
      ["a time of recording changed", (q) => q("UPDATE lt.ledger_events SET recorded_at = recorded_at - interval '1 day' WHERE tenant_id = $S AND seq = 5"), { ...none, daily: true, full: true }],
    ];
    for (const [name, change, want] of cases) await t(`What each check detects: ${name}`, async () => assert.deepEqual(await scenario(change), want));
    await t("Many checkpoints: a bad one beyond the newest 500 is found by the daily pass, stays found, and closes only by review", async () => {
      const S = "ev_many"; const c = await ownerClient(); const { closeCheckpoints } = await import("../server/checkpointReviews.js"); const { readCheckpoints, writeCheckpoint } = await import("../server/checkpoints.js");
      const daily = async () => { const r = (await verifyDaily([S], { deadline: Date.now() + 20_000 })).get(S); await noteVerification(S, r, { force: true }); return r; };
      const status = () => withTenant("app", S, async (x) => (await x.query("SELECT status FROM lt.ops_alerts WHERE dedupe_key = 'ledger-verification' ORDER BY id DESC LIMIT 1")).rows[0]?.status ?? "none");
      try {
        await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'many')", [S]);
        await withTenant("ingest", S, (x) => appendEvents(x, Array.from({ length: 700 }, (_, i) => ({ eventId: "m" + i, eventType: "human_review", occurredAt: new Date().toISOString(), source: "api", payload: { i } }))));
        await withTenant("app", S, async (x) => { for (const e of (await x.query("SELECT seq, hash FROM lt.ledger_events ORDER BY seq")).rows) await writeCheckpoint(x, S, Number(e.seq), e.hash); });
        await c.query("BEGIN"); await setTenant(c, S); await c.query("ALTER TABLE lt.ledger_checkpoints DISABLE TRIGGER USER"); await c.query("UPDATE lt.ledger_checkpoints SET mac = repeat('0', 64) WHERE tenant_id = $1 AND seq = 40", [S]); await c.query("ALTER TABLE lt.ledger_checkpoints ENABLE TRIGGER USER"); await c.query("COMMIT");
        const quick = await verifyAndCheckpoint(S, { mode: "incremental" }); assert.deepEqual([quick.verification.ok, quick.checkpoints.count, quick.checkpoints.all], [true, 500, false]);
        const full = await verifyAndCheckpoint(S); assert.deepEqual([full.verification.ok, full.verification.chainOk, full.checkpoints.failed, full.checkpoints.count], [false, true, [40], 700]); await noteVerification(S, full, { force: true }); assert.equal(await status(), "open");
        for (let day = 0; day < 2; day++) { const r = await daily(); assert.equal(r.verification.ok, false); assert.equal(r.failedCheckpoint.seq, 40); assert.equal(await status(), "open"); }
        await c.query("BEGIN"); await setTenant(c, S); const { bad } = await readCheckpoints(c, S); await closeCheckpoints(c, S, bad, { reason: "investigated in a test", actor: "test" }); await c.query("COMMIT");
        const after = await daily(); assert.equal(after.verification.ok, true); assert.ok(after.sweep.passComplete); assert.equal(await status(), "recovered");
      } finally { await c.end(); }
    });
    await t("Many failed checkpoints (a changed key) are answered with bounded lists and closed together", async () => {
      const S = "ev_many"; const c = await ownerClient(); const key = process.env.LT_MASTER_KEY; const { closeCheckpoints } = await import("../server/checkpointReviews.js"); const { readCheckpoints } = await import("../server/checkpoints.js");
      try {
        await c.query("BEGIN"); await setTenant(c, S); process.env.LT_MASTER_KEY = "another-" + "k".repeat(32);
        const r = await readCheckpoints(c, S); assert.equal(r.checkpoints.failedCount, 701); assert.equal(r.checkpoints.failed.length, 100); assert.equal(r.good, null);
        const out = await closeCheckpoints(c, S, r.bad, { reason: "key changed in a test", actor: "test" }); assert.deepEqual([out.closed, out.seq], [701, 700]); const again = await readCheckpoints(c, S); assert.deepEqual([again.checkpoints.failedCount, again.checkpoints.reviewedCount, again.checkpoints.reviewed.length], [0, 701, 100]);
      } finally { process.env.LT_MASTER_KEY = key; await c.query("ROLLBACK"); await c.end(); }
    });
    await t("Switching the archive on for a ledger with many checkpoints leaves no backlog and no alert", async () => {
      const S = "ev_many"; await A.anchor(S); const p = await A.pendingWork(S); assert.equal(p.checkpoints, 0); assert.ok([...s3.objects.keys()].filter((k) => k.startsWith(`local/checkpoints/${S}/`)).length <= 20); assert.equal((await A.compareWithArchive(S)).ok, true); assert.equal(await A.noteBehind(S), null);
    });
    await t("Logs name no key, bucket, address or institution secret", () => { const all = logs.join("\n"); for (const x of [creds.secretAccessKey, creds.accessKeyId, "lendtrace-local-evidence", "127.0.0.1"]) assert.ok(!all.includes(x), "leaked"); assert.match(all, /evidence copy failed/); });
  } finally {
    await A.settled().catch(() => {}); for (const r of ["app", "ingest", "ops", "fairlending", "auth", "keys"]) await (await pool(r)).end().catch(() => {});
    await admin(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`); rmSync(dir, { recursive: true, force: true });
  }
}
await tsa.close(); await s3.close();

let fail = 0;
for (const [name, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} evidence tests passed`);
process.exit(fail ? 1 : 0);
