// Regression tests for the third independent review (outside evidence). Each one failed against the code as reviewed.
// Database checks run only when DATABASE_URL is set.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startS3, startTsa } from "../scripts/lib/evidence-standins.mjs";
import { statementOf } from "../server/evidence/names.js";
import { buildRequest, setTestProvider, verifyResponse } from "../server/evidence/tsa.js";

for (const k of Object.keys(process.env)) if (/^LT_(TSA|EVIDENCE)_/.test(k)) delete process.env[k];
process.env.LT_MASTER_KEY ||= "k".repeat(40); process.env.LT_DEMO_MODE = "on"; process.env.LT_ENCOMPASS_MODE = "mock";
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.message]); } }
const digest = (b) => createHash("sha256").update(b).digest(); const code = (c) => (e) => e.code === c;

const tsa = await startTsa(); const forger = await startTsa(); const dir = mkdtempSync(join(tmpdir(), "lt-review3-"));
const line = `["${"0".repeat(64)}", "crfcu", 1, "e1", "final_decision", "2026-11-30T00:00:00.000000Z", "api", null, {"n": 1}]`;
const statement = statementOf({ tenant: "crfcu", seq: 1, hash: digest(line).toString("hex") });
const request = buildRequest(digest(statement), Buffer.from([1, 2, 3]));
/** A one-event package as an attacker could write it. */
function pack(name, { authority = tsa, who = "tsa", root = authority.root, events = line + "\n" } = {}) {
  const d = join(dir, name); mkdirSync(d);
  for (const [f, b] of [["events.txt", events], ["checkpoint.txt", statement], ["timestamp.tsr", authority.reply(request, who)], ["tsa-root.pem", root]]) writeFileSync(join(d, f), b);
  return d;
}
const verify = (folder, args = [], env = {}) => spawnSync("sh", [join(process.cwd(), "public/verify-evidence.sh"), folder, ...args], { encoding: "utf8", cwd: dir, env: { ...process.env, ...env } });
const own = ["--root", tsa.rootFile];

await t("Script: a package signed by the forger's own authority proves nothing without --root", () => {
  assert.equal(verify(pack("good"), own).status, 0);
  const r = verify(pack("forged", { authority: forger })); assert.equal(r.status, 2, r.stdout); assert.ok(!/these events existed/.test(r.stdout));
});
await t("Script: a second certificate behind the genuine root is refused", () => {
  const r = verify(pack("two-roots", { authority: forger, root: tsa.root + forger.root })); assert.equal(r.status, 1, r.stdout); assert.match(r.stdout, /exactly one certificate/);
});
await t("Script: a certificate that had already expired when it signed is refused, as the server does", async () => {
  const d = pack("expired", { who: "expired" }); const r = verify(d, own); assert.equal(r.status, 1, r.stdout);
  await assert.rejects(verifyResponse(readFileSync(join(d, "timestamp.tsr")), { data: Buffer.from(statement), root: tsa.root }));
});
await t("Script: hidden control characters are refused; '=' and spaces in folder names are not a failure", () => {
  assert.match(verify(pack("nul", { events: line + "\0 never hashed\n" }), own).stdout, /control characters/);
  assert.equal(verify(pack("a=b") && "a=b", own).status, 0); mkdirSync(join(dir, "temp folder"));
  assert.equal(verify(join(dir, "good"), own, { TMPDIR: join(dir, "temp folder") }).status, 0);
  assert.match(verify(join(dir, "good"), own).stdout, /README\.txt and manifest\.json .*not covered/);
});
await t("Script: an openssl that cannot check at a past time (LibreSSL) still passes a good package and refuses an expired one", () => {
  const bin = join(dir, "bin"); mkdirSync(bin); const real = execFileSync("sh", ["-c", "command -v openssl"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "openssl"), `#!/bin/sh\ncase "$*" in *-help*) echo "usage: ts -verify -CAfile file"; exit 1;; *-attime*|*-no_check_time*) echo "unknown option" >&2; exit 1;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
  const env = { PATH: bin + ":" + process.env.PATH }; const good = verify(join(dir, "good"), own, env); assert.equal(good.status, 0, good.stdout);
  const r = verify(join(dir, "expired"), own, env); assert.equal(r.status, 1); assert.match(r.stdout, /Use OpenSSL 1\.1\.1/);
});
await t("Token: an intermediate above its path length, and a 1024-bit signing key, are refused", async () => {
  const file = (f) => join(tsa.dir, f); const cnf = readFileSync(file("ca.cnf"), "utf8");
  writeFileSync(file("ca.cnf"), cnf + "\n[below]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n");
  const issue = (name, by, extensions, bits = 2048) => {
    tsa.ssl("req", "-new", "-newkey", "rsa:" + bits, "-nodes", "-config", "req.cnf", "-subj", `/CN=LendTrace local test ${name}`, "-keyout", name + ".key", "-out", name + ".csr");
    tsa.ssl("ca", "-batch", "-notext", "-config", "ca.cnf", "-in", name + ".csr", "-cert", by + ".pem", "-keyfile", by + ".key", "-extensions", extensions, "-startdate", "20200101000000Z", "-enddate", "20400101000000Z", "-out", name + ".pem");
  };
  const reply = (who, chain) => { writeFileSync(file(who + ".chain"), chain.map((n) => readFileSync(file(n + ".pem"), "utf8")).join("")); return tsa.reply(request, who); };
  const check = (der) => verifyResponse(der, { data: Buffer.from(statement), root: tsa.root });
  issue("below", "inter", "below"); issue("deep", "below", "tsa"); await assert.rejects(check(reply("deep", ["below", "inter"])), code("untrusted_certificate"));
  issue("short", "inter", "tsa", 1024); await assert.rejects(check(reply("short", ["inter"])), code("weak_algorithm"));
  issue("fine", "inter", "tsa"); assert.ok((await check(reply("fine", ["inter"]))).time);
});
if (!process.env.DATABASE_URL) console.log("SKIP  database checks (DATABASE_URL is not set)");
else {
  const { setTestEndpoint } = await import("../server/evidence/archive.js"); const A = await import("../server/evidence/anchor.js"); const { ownerClient, pool, setTenant, withTenant } = await import("../server/db.js");
  const { appendEvents } = await import("../server/store.js"); const { setLogSink } = await import("../server/log.js"); setLogSink(() => {});
  const creds = { accessKeyId: "x".repeat(16), secretAccessKey: randomBytes(20).toString("hex"), region: "us-east-1" }; const s3 = await startS3(creds); const authority = await startTsa();
  Object.assign(process.env, { LT_EVIDENCE_BUCKET: "lendtrace-local-evidence", LT_EVIDENCE_REGION: creds.region, LT_EVIDENCE_ACCESS_KEY_ID: creds.accessKeyId, LT_EVIDENCE_SECRET_ACCESS_KEY: creds.secretAccessKey });
  setTestEndpoint(s3.url); setTestProvider(authority.provider);
  const T = "st_r3_" + randomBytes(4).toString("hex"); const c = await ownerClient(); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'third review')", [T]);
  const owner = async (fn) => { await c.query("BEGIN"); try { await setTenant(c, T); await fn(); await c.query("COMMIT"); } catch (e) { await c.query("ROLLBACK"); throw e; } };
  const without = (table, fn) => owner(async () => { await c.query(`ALTER TABLE lt.${table} DISABLE TRIGGER USER`); await fn(); await c.query(`ALTER TABLE lt.${table} ENABLE TRIGGER USER`); });
  let n = 0; const write = async () => { await withTenant("ingest", T, (x) => appendEvents(x, [{ eventId: "e" + ++n, eventType: "human_review", occurredAt: new Date().toISOString(), source: "api", payload: { n } }])); await A.checkpointOnWrite(T); };
  const alert = async (key) => (await withTenant("app", T, (x) => x.query("SELECT status, detail FROM lt.ops_alerts WHERE dedupe_key = $1 ORDER BY id DESC LIMIT 1", [key]))).rows[0];
  const copies = () => [...s3.objects.keys()].filter((k) => k.startsWith(`local/checkpoints/${T}/`)).sort();
  try {
    await t("Archive: a copy that the database only claims to have is noticed, reported and made", async () => {
      await write(); await A.anchor(T, { daily: true }); assert.equal(copies().length, 1);
      for (const folder of ["local", "elsewhere"]) {
        await write(); await write(); const planted = (await c.query("SELECT max(seq)::int AS seq FROM lt.ledger_checkpoints WHERE tenant_id = $1", [T])).rows[0].seq - 1;
        await owner(() => c.query(`INSERT INTO lt.evidence_objects (id, tenant_id, kind, seq, hash, object_key, sha256, bytes, lock_mode) OVERRIDING SYSTEM VALUE
          SELECT -id, tenant_id, 'checkpoint', seq, hash, $3 || '/checkpoints/' || tenant_id || '/planted-' || seq, repeat('0', 64), 1, 'COMPLIANCE' FROM lt.ledger_checkpoints WHERE tenant_id = $1 AND seq = $2`, [T, planted, folder]));
        const r = await A.anchor(T, { daily: true });
        if (folder === "local") { assert.equal(r.comparison.ok, false); assert.match((await alert("evidence-mismatch")).detail, /1 checkpoint noted as stored, newest at sequence 2, is not in the archive/); }
        assert.equal(copies().length, n, folder); assert.equal((await A.anchor(T, { daily: true })).comparison.ok, true); assert.equal((await alert("evidence-mismatch"))?.status, "recovered");
      }
    });
    await t("Alert: an archive that could not be compared for over a day is reported", async () => {
      s3.state.allowList = false; A.resumeAnchoring();
      await without("evidence_checks", () => c.query("UPDATE lt.evidence_checks SET at = now() - interval '9 days' WHERE tenant_id = $1", [T])); await without("ledger_checkpoints", () => c.query("UPDATE lt.ledger_checkpoints SET created_at = now() - interval '9 days' WHERE tenant_id = $1", [T]));
      await A.anchor(T, { daily: true }); await A.noteBehind(T); assert.equal((await alert("evidence-behind"))?.status, "open"); assert.match((await alert("evidence-behind")).detail, /comparison with the archive/);
      s3.state.allowList = true; A.resumeAnchoring(); await A.anchor(T, { daily: true }); await A.noteBehind(T); assert.equal((await alert("evidence-behind")).status, "recovered");
    });
    await t("Alert: a look at the newest page does not close what the full comparison found", async () => {
      s3.state.allowList = true; A.resumeAnchoring(); for (let i = 0; i < 4; i++) await write(); await A.anchor(T, { daily: true });
      s3.remove(copies().at(-1)); s3.state.pageSize = 2; await A.compareWithArchive(T, { maxPages: 20 }); assert.equal((await alert("evidence-mismatch")).status, "open");
      const r = await A.compareWithArchive(T, { maxPages: 1 }); assert.equal(r.complete, false); assert.equal((await alert("evidence-mismatch")).status, "open");
      assert.equal((await withTenant("app", T, (x) => x.query("SELECT ok FROM lt.evidence_checks ORDER BY id DESC LIMIT 1"))).rows[0].ok, false); s3.state.pageSize = 1000;
    });
    await t("Timestamps: a planted row is neither shown nor packaged, and does not keep a real timestamp out", async () => {
      const { evidenceStatus } = await import("../server/evidence/status.js"); const { buildPackage } = await import("../server/evidence/package.js"); s3.state.pageSize = 1000;
      await write(); const cp = (await c.query("SELECT seq::int AS seq, hash FROM lt.ledger_checkpoints WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1", [T])).rows[0];
      await withTenant("app", T, (x) => x.query("INSERT INTO lt.evidence_timestamps (tenant_id, seq, hash, provider, gen_time, serial, response) VALUES ($1, $2, $3, 'DigiCert', '2019-01-01', '1', 'x')", [T, cp.seq, cp.hash]));
      assert.equal((await evidenceStatus(T)).checkpoints[0].timestamp, null); assert.ok(!JSON.stringify((await buildPackage(T)).manifest).includes("2019"));
      assert.equal(await A.archiveTimestamps(T), 0); assert.equal(await A.stampNewest(T, { force: true }), 1); assert.equal(await A.stampNewest(T, { force: true }), 0); assert.equal(await A.archiveTimestamps(T), 1);
      const s = await evidenceStatus(T); assert.equal(s.checkpoints[0].seq, cp.seq); assert.ok(new Date(s.checkpoints[0].timestamp.at) > Date.now() - 600_000); assert.equal(new Set(s.checkpoints.map((x) => x.seq)).size, s.checkpoints.length);
      const m = (await buildPackage(T)).manifest; assert.equal(m.lastSequence, cp.seq); assert.equal(m.timestamp.provider, authority.provider.name); assert.ok(!m.timestamp.time.startsWith("2019")); assert.equal(s.pending.timestamps, 0);
    });
  } finally {
    await c.end(); for (const r of ["app", "ingest", "ops"]) await (await pool(r)).end().catch(() => {}); await s3.close(); await authority.close();
  }
}
await tsa.close(); await forger.close(); rmSync(dir, { recursive: true, force: true });
let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg.slice(0, 300)}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} third-review tests passed`);
process.exit(fail ? 1 : 0);
