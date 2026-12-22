// The container entry point used by infra/aws, and a few properties of the Terraform files that must not drift.
// No database, Docker or AWS needed. `terraform validate` runs in .github/workflows/terraform.yml.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { compileSource, findFunction, handle, trustOnlyLoadBalancer } from "../infra/container/server.mjs";
import { clientIp } from "../server/http.js";

let passed = 0;
const test = async (name, fn) => { try { await fn(); passed++; } catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; } };
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

await test("a caller cannot forge its address through forwarding headers", () => {
  const headers = { "x-forwarded-for": "6.6.6.6, 203.0.113.9", "x-real-ip": "6.6.6.7", "x-vercel-forwarded-for": "6.6.6.8", "x-vercel-id": "forged-id" };
  trustOnlyLoadBalancer(headers);
  assert.equal(clientIp({ headers }), "203.0.113.9");
  assert.equal(headers["x-vercel-id"], undefined);
});
await test("vercel.json patterns match as on Vercel, and unknown syntax is refused", () => {
  assert.ok(compileSource("/(.*)").test("/anything/at/all"));
  assert.equal(compileSource("/api/v1/:name").exec("/api/v1/events").groups.name, "events");
  assert.ok(!compileSource("/api/v1/:name").test("/api/v1/a/b"));
  assert.ok(!compileSource("/a.b").test("/axb"));
  const rest = compileSource("/v1/:rest*");
  assert.deepEqual(["/v1", "/v1/a", "/v1/a/b", "/v10", "/v10/a", "/x/v1/a"].map((p) => rest.exec(p)?.groups.rest ?? (rest.test(p) ? "" : null)), ["", "a", "a/b", null, null, null]);
  for (const r of JSON.parse(read("vercel.json")).rewrites) compileSource(r.source);
  for (const bad of ["/x/:path*/y", "/x/:path+", "/(a|b)", "/x?"]) assert.throws(() => compileSource(bad), /not supported/);
});
await test("every function in api/ is reachable, and nothing outside it is", () => {
  const walk = (d) => readdirSync(new URL("../" + d, import.meta.url), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(d + "/" + e.name) : [d + "/" + e.name]));
  for (const f of walk("api").filter((x) => x.endsWith(".js"))) assert.ok(findFunction("/" + f.replace(/\.js$/, "").replace(/\[(\w+)\]/g, "$1"))?.file, f);
  for (const bad of ["/api/", "/api/../server/keys", "/api/%2e%2e/server/keys", "/api/health.js", "/api/nope", "/api/encompass"]) assert.equal(findFunction(bad), null, bad);
});
await test("the server answers health checks, sets the Vercel headers and does not leak files", async () => {
  const server = createServer(handle); await new Promise((r) => server.listen(0, r));
  const { port } = server.address();
  // Raw sockets: fetch() would tidy the path before sending it.
  const get = (path) => new Promise((ok, no) => { const s = connect(port, "127.0.0.1", () => s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)); let b = ""; s.on("data", (d) => (b += d)); s.on("end", () => ok(b)); s.on("error", no); });
  try {
    assert.match(await get("/healthz"), /^HTTP\/1\.1 200[\s\S]*ok$/);
    const schema = await get("/api/schema");
    assert.match(schema, /^HTTP\/1\.1 200/);
    assert.match(await get("/v1/openapi.json"), /^HTTP\/1\.1 200[\s\S]*"openapi":"3\.1\.0"/, "rewritten to the public API");
    assert.match(await get("/v1/nope/x"), /^HTTP\/1\.1 404[\s\S]*"code":"not_found"/, "the public API sees the original path");
    for (const h of JSON.parse(read("vercel.json")).headers[0].headers) assert.ok(schema.toLowerCase().includes(`\r\n${h.key}: ${h.value}\r\n`.toLowerCase()), h.key); // header names are case-insensitive
    for (const p of ["/../package.json", "/..%2fpackage.json", "/%2e%2e/server/keys.js", "/%2fetc/passwd", "/server/keys.js"]) assert.match(await get(p), /^HTTP\/1\.1 404/, p);
    for (const p of ["/%zz", "/%00"]) assert.match(await get(p), /^HTTP\/1\.1 400/, p);
  } finally { server.close(); }
});
await test("the job runner refuses anything that is not a job", () => {
  for (const j of ["nope", "../health", ""]) assert.equal(spawnSync(process.execPath, ["infra/container/server.mjs", "--job", j]).status, 1, j);
});
await test("Terraform: jobs match vercel.json, versions are pinned, no account IDs or real secrets", () => {
  const app = read("infra/aws/modules/platform/app.tf");
  for (const c of JSON.parse(read("vercel.json")).crons) assert.match(app, new RegExp(`^\\s+${c.path.split("/").pop()}\\s+= \\{ when =`, "m"), c.path);
  const walk = (d) => readdirSync(new URL("../" + d + "/", import.meta.url), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === ".terraform" ? [] : walk(d + "/" + e.name)) : [d + "/" + e.name]));
  const files = walk("infra/aws").filter((f) => /\.(tf|example)$/.test(f));
  assert.ok(files.length > 20);
  for (const f of files) {
    const s = read(f);
    assert.doesNotMatch(s, /\b\d{12}\b|AKIA[0-9A-Z]{16}/, `${f} contains an account ID or access key`);
    if (f.endsWith("versions.tf")) assert.match(s, /version = "\d+\.\d+\.\d+"/, f);
  }
  assert.doesNotMatch(app, /DB_OWNER_PASSWORD\s*=\s*"[^$]/);
});
await test("Terraform and the evidence code agree: settings, permissions on that bucket only, compliance mode by default", async () => {
  const { archiveConfig } = await import("../server/evidence/archive.js"); const at = (f) => read("infra/aws/modules/platform/" + f);
  const block = /var\.evidence_copies \? \{([\s\S]*?)\} : \{\}/.exec(at("app.tf"))[1]; const names = [...block.matchAll(/^\s+(LT_[A-Z_]+)\s+=/gm)].map((m) => m[1]).sort();
  assert.deepEqual(names, ["LT_EVIDENCE_BUCKET", "LT_EVIDENCE_LOCK_MODE", "LT_EVIDENCE_REGION", "LT_EVIDENCE_RETENTION_DAYS"]);
  const env = { LT_EVIDENCE_BUCKET: "lendtrace-dev-evidence-x", LT_EVIDENCE_REGION: "us-east-1", LT_EVIDENCE_LOCK_MODE: "COMPLIANCE", LT_EVIDENCE_RETENTION_DAYS: "1", VERCEL_ENV: "production" };
  assert.equal(archiveConfig(env).state, "invalid", "no role, no key"); assert.equal(archiveConfig({ ...env, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/00000000-0000-0000-0000-000000000000" }).state, "ready");
  const role = /data "aws_iam_policy_document" "app" \{([\s\S]*?)\n\}\n/.exec(at("iam.tf"))[1]; const lists = (k) => [...role.matchAll(new RegExp(`^    ${k}\\s+= \\[(.*)\\]`, "gm"))].map((m) => m[1]);
  assert.deepEqual(lists("actions"), ['"s3:PutObject", "s3:PutObjectRetention"', '"s3:ListBucketVersions"', '"kms:GenerateDataKey"']); assert.deepEqual(lists("resources").slice(0, 2), ['"${aws_s3_bucket.evidence.arn}/*"', "aws_s3_bucket.evidence.arn"]);
  assert.match(at("variables.tf"), /variable "evidence_lock_mode" \{[^}]*default\s+= "COMPLIANCE"/); assert.match(read("infra/aws/environments/production/main.tf"), /evidence_copies\s+= false/, "switched on only after the period is confirmed");
  assert.match(read("infra/container/Dockerfile"), /public\/verify-evidence\.sh \.\/public\/verify-evidence\.sh/);
});
console.log(`${passed}/7 infrastructure checks passed`);
