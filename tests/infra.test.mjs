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
  const rest = compileSource("/v1/:p*"); assert.equal(rest.exec("/v1/events/a").groups.p, "events/a"); assert.ok(rest.test("/v1")); assert.ok(!rest.test("/v1x"));
  for (const bad of ["/x/:path*/y", "/(a|b)", "/x?"]) assert.throws(() => compileSource(bad), /not supported/);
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
    for (const h of JSON.parse(read("vercel.json")).headers[0].headers) assert.ok(schema.includes(`${h.key}: ${h.value}`), h.key);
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
console.log(`${passed}/6 infrastructure checks passed`);
