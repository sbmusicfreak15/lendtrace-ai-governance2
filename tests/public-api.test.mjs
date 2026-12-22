// Public API (/v1): the OpenAPI document, the implementation, and the two against each other.
// Part 1 needs no database. Part 2 runs the real handlers over HTTP against a local Postgres in throwaway tenants
// (their ledgers are append-only, so they stay in the test database); it is skipped without a local DATABASE_URL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { Validator } from "@seriousme/openapi-schema-validator";

process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789";
process.env.LT_ENCOMPASS_MODE ||= "mock";
process.env.LT_ENCOMPASS_ENABLED ||= "true";

const { openapi, SCOPES_BY_ROLE } = await import("../shared/openapi.js");
const { ROUTES, createHandler, parseTarget, API_LIMITS } = await import("../server/publicApi.js");
const { rejectDuplicateKeys, HttpError } = await import("../server/http.js");
const { canonicalHash, isRfc3339, strictErrors, validateBatch } = await import("../server/ingest.js");
const { sha256Hex } = await import("../server/keys.js");
const { setLogSink } = await import("../server/log.js");
const { discardLedgers } = await import("./helpers/ledger.mjs");
const { createLocalServer, rewrite } = await import("../scripts/local-server.mjs");

const logs = []; setLogSink((l) => logs.push(l));
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message.slice(0, 1200)]); } }

// ---------------------------------------------------------------- the document as a test oracle
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(openapi, "openapi", undefined, false);
const deref = (o) => (o?.$ref ? o.$ref.slice(2).split("/").reduce((x, k) => x[k], openapi) : o);
const compiled = new Map();
const check = (schema, value, what) => {
  const abs = JSON.parse(JSON.stringify(schema).replaceAll('"#/', '"openapi#/')); const key = JSON.stringify(abs);
  if (!compiled.has(key)) compiled.set(key, ajv.compile(abs));
  const v = compiled.get(key);
  assert.ok(v(value), `${what}: ${ajv.errorsText(v.errors).slice(0, 600)}`);
};
const operations = Object.entries(openapi.paths).flatMap(([path, item]) => Object.entries(item).map(([method, op]) => ({ key: `${method.toUpperCase()} ${path}`, method: method.toUpperCase(), path, op })));
const opFor = (method, pathname) => {
  const segs = pathname.replace(/^\/api\/schema$/, "/v1/schema").replace(/^\/api\/v1/, "/v1").split("/");
  return operations.find((o) => o.method === method && o.path.split("/").length === segs.length && o.path.split("/").every((s, i) => s.startsWith("{") || s === segs[i]));
};
const seen = new Set();
/** Fails unless the document describes this exact response: status, headers and body. */
function conforms(method, pathname, res) {
  const o = opFor(method, pathname); const what = `${method} ${pathname} ${res.status}`;
  assert.match(res.headers["content-type"], /^application\/json/);
  if (!o) { assert.ok([404, 405].includes(res.status), what + " is not in the document"); check({ $ref: "#/components/schemas/Error" }, res.body, what); return; }
  const doc = deref(o.op.responses[String(res.status)]);
  assert.ok(doc, `${what}: status is not documented`);
  check(doc.content["application/json"].schema, res.body, what);
  for (const [name, hd] of Object.entries(doc.headers ?? {})) {
    if (deref(hd).required) assert.ok(res.headers[name] != null, `${what}: header ${name} is missing`);
    if (res.headers[name] != null && deref(hd).schema.type === "integer") assert.match(res.headers[name], /^\d+$/);
  }
  if (res.status >= 400) assert.equal(res.body.error.requestId, res.headers["x-request-id"]);
  seen.add(`${o.key} ${res.status}`);
}

await t("OpenAPI: valid against the official OpenAPI 3.1 schema", async () => {
  const v = new Validator(); const r = await v.validate(structuredClone(openapi));
  assert.ok(r.valid, JSON.stringify(r.errors)?.slice(0, 800)); assert.equal(v.version, "3.1");
  const broken = structuredClone(openapi); delete broken.info.title;
  assert.equal((await new Validator().validate(broken)).valid, false, "the validator rejects a broken document");
});
await t("OpenAPI: docs/openapi.json is the current document", () => {
  assert.deepEqual(JSON.parse(readFileSync("docs/openapi.json", "utf8")), JSON.parse(JSON.stringify(openapi)), "run node scripts/build-openapi.mjs");
});
await t("OpenAPI: every example matches its schema", () => {
  let n = 0;
  const media = (m, what) => { const x = m?.["application/json"]; if (x?.example !== undefined) { check(x.schema, x.example, what); n++; } };
  for (const { key, op } of operations) {
    media(op.requestBody?.content, key + " request");
    for (const [s, r] of Object.entries(op.responses)) media(deref(r).content, `${key} ${s} example`);
    for (const p of op.parameters ?? []) if (p.example !== undefined) { check(p.schema, p.example, `${key} ${p.name}`); n++; }
  }
  assert.ok(n > 60, `${n} examples`);
});
await t("OpenAPI and implementation list the same operations, scopes and query parameters", () => {
  assert.deepEqual(ROUTES.map((r) => `${r.method} ${r.path}`).sort(), operations.map((o) => o.key).sort());
  for (const r of ROUTES) {
    const { op } = operations.find((o) => o.key === `${r.method} ${r.path}`);
    assert.equal(op["x-required-scope"] ?? null, r.public ? null : r.scope ?? "none", r.path);
    assert.deepEqual(op.security, r.public ? [] : [{ apiKey: [] }]);
    assert.deepEqual((op.parameters ?? []).filter((p) => p.in === "query").map((p) => p.name).sort(), [...(r.query ?? [])].sort(), r.path);
    assert.deepEqual((op.parameters ?? []).filter((p) => p.in === "path").map((p) => p.name), [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
  }
});

// ---------------------------------------------------------------- parsing
await t("Routing: the original and the rewritten URL reach the same route; ids are decoded once", () => {
  const segs = (u) => parseTarget(u).segments;
  assert.deepEqual(segs("/v1/events?limit=5"), ["events"]); assert.deepEqual(segs("/api/v1/events"), ["events"]);
  assert.deepEqual(segs("/api/v1?lt_path=events&limit=5"), ["events"]); assert.deepEqual(segs("/api/schema"), ["schema"]);
  assert.deepEqual(segs("/v1/subjects/a%2Fb%2541/evidence"), ["subjects", "a/b%41", "evidence"]);
  assert.deepEqual(segs("/v1/key?lt_path=keys"), ["key"], "the path wins over the parameter");
  assert.throws(() => segs("/v1/events/%E0%A4%A"), (e) => e.code === "invalid_path");
  const rules = JSON.parse(readFileSync("vercel.json", "utf8")).rewrites;
  assert.equal(rewrite("/v1/events/x", rules), "/api/v1?lt_path=events/x"); assert.equal(rewrite("/api/schema", rules), "/api/v1?lt_path=schema"); assert.equal(rewrite("/v10/x", rules), null);
});
await t("Strict JSON: repeated keys are refused at any depth, equal keys in different objects are not", () => {
  const dup = (s) => { JSON.parse(s); try { rejectDuplicateKeys(s); return false; } catch (e) { assert.ok(e instanceof HttpError); return true; } };
  assert.ok(dup('{"a":1,"a":2}')); assert.ok(dup('{"x":[{"b":1,"\\u0062":2}]}')); assert.ok(dup('{"a":{"c":[1,2]},"d":0,"a":[]}')); assert.ok(dup('{"q\\"":1,"q\\"":1}'));
  assert.ok(!dup('{"a":{"a":1},"b":[{"a":1},{"a":2}],"c":"a\\":\\"a","d":["a","a",{"a":"\\\\"}]}')); assert.ok(!dup('[{},{"a":[]},[]]'));
});
await t("Strict events: unknown fields, wrong types, blank or long values and impossible dates are refused", () => {
  const good = { eventId: "E1", eventType: "final_decision", occurredAt: "2026-11-30T18:22:00+05:30", sourceSystem: "LOS", sourceRecordId: "1", actor: "a", actorRole: "u", department: "d", loanId: "L1", finalDecision: "declined", reasonCodes: ["R1"] };
  const first = (o) => validateBatch([{ ...good, ...o }], { strict: true }).rejected[0]?.errors[0]?.field;
  assert.equal(first({}), undefined);
  assert.equal(first({ ssn: "x" }), "ssn"); assert.equal(first({ actor: 5 }), "actor"); assert.equal(first({ actor: " " }), "actor"); assert.equal(first({ actor: "x".repeat(201) }), "actor");
  assert.equal(first({ reasonCodes: "R1;R2" }), "reasonCodes"); assert.equal(first({ confidence: "0.9" }), "confidence"); assert.equal(first({ confidence: 0.9 }), "confidenceDefinition");
  assert.equal(first({ occurredAt: "2026-11-30" }), "occurredAt"); assert.equal(first({ actor: "a\u0000b" }), "actor"); assert.equal(first({ reasonCodes: ["\ud800"] }), "reasonCodes");
  assert.equal(validateBatch([{ ...good, sourceSystem: "a\u0000" }]).rejected.length, 1, "the older endpoint also refuses text Postgres cannot store");
  assert.equal(strictErrors(null).length, 1); assert.equal(validateBatch([null, [], 5], { strict: true }).rejected.length, 3);
  assert.ok(isRfc3339("2024-02-29T00:00:00Z")); for (const s of ["2026-02-29T00:00:00Z", "2026-02-30T00:00:00Z", "2026-01-01T24:00:00Z", "2026-01-01T00:00:00", "2026-01-01 00:00:00Z"]) assert.ok(!isRfc3339(s), s);
  for (const e of [good, { ...good, ssn: "x" }, { ...good, actor: 5 }, { ...good, reasonCodes: "R1" }]) {
    let schemaOk = true; try { check({ $ref: "#/components/schemas/EventInput" }, e, ""); } catch { schemaOk = false; }
    assert.equal(schemaOk, strictErrors(e).length === 0, "document and validator agree");
  }
});

// ---------------------------------------------------------------- handler with fakes
const SECRET = "ab".repeat(32);
const token = (role) => `lt_${{ integration: "000000000001", reader: "000000000002", system_admin: "000000000003", gone: "000000000004" }[role]}_${SECRET}`;
function fakeStore(over = {}) {
  const calls = [];
  const row = (role, id) => ({ key_id: randomUUID(), tenant_id: "t_a", secret_hash: sha256Hex(SECRET), role, revoked: id === 4, is_demo: false, family_id: randomUUID(), label: "x", rate_limit_per_minute: null, created_at: new Date(), expires_at: null, last_used_at: new Date(), rotated: false });
  return { calls,
    lookupKey: async (p) => ({ "000000000001": row("integration"), "000000000002": row("reader"), "000000000003": row("system_admin"), "000000000004": row("reader", 4) })[p] ?? null,
    take: async (b, limit) => ({ allowed: true, limit, remaining: limit - 1, resetSeconds: 60 }), touchKey: async () => {}, auditNoTenant: async (r) => calls.push(["audit", null, r]), auditTenant: async (x, r) => calls.push(["audit", x, r]),
    ...Object.fromEntries(["ingest", "listEvents", "getEvent", "verification", "checkpoint", "evidence", "connector"].map((k) => [k, async () => { calls.push([k]); throw new Error("reached " + k); }])), ...over };
}
async function call(store, method, url, { key, headers = {}, body } = {}) {
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.raw = b; } };
  const req = { method, url, headers: { ...(key ? { authorization: "Bearer " + key } : {}), ...headers }, rawBody: Buffer.from(body ?? "") };
  await createHandler({ store, keyAdminHandler: async () => { store.calls.push(["keys"]); throw new Error("reached keys"); } })(req, res);
  const out = { status: res.statusCode, headers: res.headers, body: JSON.parse(res.raw) };
  conforms(method, url.split("?")[0], out);
  return out;
}
const concrete = (path) => path.replace("{eventId}", "api:x").replace("{subjectRef}", "S1").replace("{keyId}", randomUUID());
await t("Scopes: every role on every route, and nothing runs without a valid key", async () => {
  let n = 0;
  for (const r of ROUTES.filter((x) => !x.public)) {
    const url = concrete(r.path); const reached = async (o) => { const s = fakeStore(); const x = await call(s, r.method, url, { headers: { "content-type": "application/json" }, body: '{"events":[{}]}', ...o }); return { ...x, ran: s.calls.some(([k]) => k !== "audit") }; };
    for (const role of Object.keys(SCOPES_BY_ROLE)) {
      const x = await reached({ key: token(role) }); const allowed = !r.scope || SCOPES_BY_ROLE[role].includes(r.scope); n++;
      if (allowed) assert.notEqual(x.status, 403, `${role} ${r.path}`); else { assert.equal(x.status, 403, `${role} ${r.path}`); assert.equal(x.body.error.code, "insufficient_scope"); assert.ok(!x.ran); }
    }
    for (const key of [undefined, "lt_x", `lt_ffffffffffff_${SECRET}`, token("reader").slice(0, -1) + "0", token("gone")]) { const x = await reached({ key }); assert.equal(x.status, 401); assert.ok(!x.ran); assert.ok(x.headers["www-authenticate"]); }
    assert.equal((await reached({ headers: { cookie: "session=" + token("system_admin"), "x-lt-role": "system_admin", "x-lendtrace-role": "system_admin" } })).status, 401, "cookies and demo role headers do not authenticate");
  }
  assert.equal(n, 36);
  assert.deepEqual([SCOPES_BY_ROLE.integration, SCOPES_BY_ROLE.reader.includes("events:write"), SCOPES_BY_ROLE.reader.includes("keys:admin")], [["events:write"], false, false]);
});
await t("Errors: unknown paths, wrong methods, failures and an unreachable database all use one shape", async () => {
  assert.equal((await call(fakeStore(), "GET", "/v1/nope")).body.error.code, "not_found"); assert.equal((await call(fakeStore(), "GET", "/v1")).status, 404);
  const m = await call(fakeStore(), "DELETE", "/v1/events"); assert.equal(m.status, 405); assert.equal(m.headers.allow, "POST, GET");
  for (const r of ROUTES.filter((x) => !x.public)) {
    const boom = async (err) => { const s = fakeStore({ take: async () => { throw err; } }); return call(s, r.method, concrete(r.path), { key: token("system_admin") }); };
    const x = await boom(new Error("secret detail postgres://u:p@h/db")); assert.equal(x.status, 500); assert.ok(!JSON.stringify(x.body).includes("secret detail"));
    const y = await boom(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })); assert.equal(y.status, 503); assert.equal(y.headers["retry-after"], "5");
  }
  assert.ok(!logs.some((l) => l.includes("u:p@h")), "connection strings are redacted from logs");
  for (const p of ["/v1/schema", "/v1/openapi.json"]) { const s = fakeStore({ take: async () => { throw new Error("no database"); } }); assert.equal((await call(s, "GET", p)).status, 200, "public documents need no database"); assert.equal((await call(s, "GET", p + "?x=1")).status, 400); }
});

// ================================================================ part 2: real database, real HTTP
let dbHost = ""; try { dbHost = new URL(process.env.DATABASE_URL).hostname; } catch { /* not configured */ }
const local = ["localhost", "127.0.0.1", "::1"].includes(dbHost);
if (!local) console.log(`SKIP  database tests (${dbHost ? "DATABASE_URL is not a local database" : "no DATABASE_URL"})`);
else {
  seen.clear(); // count only what really came over HTTP from here on
  const { ownerClient, withTenant, withRole, setTenant } = await import("../server/db.js");
  const { verifyAndCheckpoint } = await import("../server/store.js");
  const { settled } = await import("../server/evidence/anchor.js"); const { appendEvents } = await import("../server/store.js");
  const { purgeIdempotency } = await import("../server/publicApiStore.js");
  const owner = await ownerClient();
  const asTenant = async (tenant, sql, params) => { await owner.query("BEGIN"); try { await setTenant(owner, tenant); const r = await owner.query(sql, params); await owner.query("COMMIT"); return r.rows; } catch (e) { await owner.query("ROLLBACK"); throw e; } };
  const servers = await Promise.all([false, true].map((rewriteUrl) => new Promise((ok) => { const s = createLocalServer({ rewriteUrl }); s.listen(0, "127.0.0.1", () => ok(s)); })));
  const [base, baseRewritten] = servers.map((s) => `http://127.0.0.1:${s.address().port}`);
  const sfx = randomUUID().slice(0, 8); const A = `pt_a_${sfx}`, B = `pt_b_${sfx}`, C = `pt_c_${sfx}`;
  const ip = "test-" + sfx;
  await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'public API test A'),($2,'public API test B'),($3,'public API test C')", [A, B, C]);
  const adminKey = {}; for (const x of [A, B, C]) adminKey[x] = (await owner.query("SELECT lt.create_api_key($1,'system_admin','test admin') AS k", [x])).rows[0].k;

  async function api(method, path, { key, body, raw, headers = {}, from = base, ip: addr = ip } = {}) {
    const r = await fetch(from + path, { method, headers: { "x-real-ip": addr, ...(key ? { authorization: "Bearer " + key } : {}), ...(body !== undefined || raw !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)), ...(raw instanceof ReadableStream ? { duplex: "half" } : {}) });
    const text = await r.text(); const out = { status: r.status, headers: Object.fromEntries(r.headers), text, body: JSON.parse(text) };
    conforms(method, path.split("?")[0], out);
    if (r.ok && body !== undefined && !out.body.rejected) { const o = opFor(method, path); check(o.op.requestBody.content["application/json"].schema, body, "accepted request"); }
    return out;
  }
  const newKey = async (tenant, role, extra = {}) => { const r = await api("POST", "/v1/keys", { key: adminKey[tenant], body: { role, label: "test " + role, ...extra } }); assert.equal(r.status, 201, r.text); return { ...r.body.key, secret: r.body.secret }; };
  const ev = (id, o = {}) => ({ eventId: id, eventType: "final_decision", occurredAt: "2026-11-30T18:22:00Z", sourceSystem: "LOS", sourceRecordId: "FD-" + id, actor: "EMP-101", actorRole: "underwriter", department: "Consumer Lending", loanId: "LN-T-1", finalDecision: "declined", reasonCodes: ["R01"], ...o });
  const send = (key, events, o = {}) => api("POST", "/v1/events", { key, body: { events }, ...o });
  const count = async (tenant) => Number((await asTenant(tenant, "SELECT count(*) AS n FROM lt.ledger_events WHERE tenant_id = $1", [tenant]))[0].n);
  // Fixed windows: start limit tests with enough of the minute left.
  const freshWindow = async (need = 12) => { const left = 60 - (Date.now() / 1000) % 60; if (left < need) await sleep(left * 1000 + 300); };

  try {
    const writeA = await newKey(A, "integration"); const readA = await newKey(A, "reader");
    const writeB = await newKey(B, "integration"); const readB = await newKey(B, "reader");

    await t("API: ingest, get and list events; free text is neither returned nor stored in the clear", async () => {
      const r = await send(writeA.secret, [ev("E1", { summary: "Free text about the applicant" }), ev("E2", { loanId: "LN/T 2+ü" }), { ...ev("E3"), finalDecision: "maybe" }]);
      assert.equal(r.status, 202); assert.deepEqual([r.body.received, r.body.appended, r.body.duplicates, r.body.rejected], [3, 2, 0, 1]);
      assert.deepEqual(r.body.results.accepted.map((x) => [x.index, x.sourceEventId, x.sequence, x.duplicate, x.matchesStored]), [[0, "E1", 1, false, true], [1, "E2", 2, false, true]]);
      assert.equal(r.body.results.rejected[0].index, 2);
      const one = await api("GET", "/v1/events/" + encodeURIComponent(r.body.results.accepted[0].id), { key: readA.secret });
      assert.equal(one.body.event.hash, r.body.results.accepted[0].hash); assert.deepEqual(one.body.event.encryptedFields, ["summary"]); assert.ok(!/Free text|summaryEnc/.test(one.text));
      assert.equal(one.body.event.payload.eventId, "E1");
      const stored = JSON.stringify(await asTenant(A, "SELECT payload FROM lt.ledger_events WHERE tenant_id = $1", [A])); assert.ok(!stored.includes("Free text"));
      const list = await api("GET", "/v1/events?subjectRef=" + encodeURIComponent("LN/T 2+ü"), { key: readA.secret }); assert.deepEqual(list.body.events.map((e) => e.sequence), [2]);
      const again = await send(writeA.secret, [ev("E1"), ev("E2", { loanId: "LN/T 2+ü", finalDecision: "approved" })]);
      assert.deepEqual([again.body.appended, again.body.duplicates], [0, 2]); assert.deepEqual(again.body.results.accepted.map((x) => x.matchesStored), [true, false], "a repeat with other content is flagged"); assert.equal(await count(A), 2);
    });
    await t("API: works when the platform passes the rewritten URL, under /api/v1, and /api/schema is unchanged", async () => {
      for (const from of [base, baseRewritten]) {
        assert.equal((await api("GET", "/v1/key", { key: readA.secret, from })).body.tenant, A);
        assert.equal((await api("GET", "/api/v1/events?limit=1&order=asc", { key: readA.secret, from })).body.events.length, 1);
        assert.equal((await api("GET", "/api/schema", { from })).body.schema, "lendtrace.event.v1");
        assert.deepEqual((await api("GET", "/v1/openapi.json", { from })).body, JSON.parse(JSON.stringify(openapi)));
      }
    });
    await t("API: /api/ingest still accepts the same keys and shares the ledger and its duplicate detection", async () => {
      const r = await fetch(base + "/api/ingest", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + writeA.secret, "x-real-ip": ip }, body: JSON.stringify({ events: [ev("E1"), ev("OLD1")] }) });
      const b = await r.json(); assert.equal(r.status, 202); assert.deepEqual([b.accepted, b.duplicates, b.persisted, b.tenant], [1, 1, true, A]);
      assert.equal((await fetch(base + "/api/ingest", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + readA.secret, "x-real-ip": ip }, body: "{}" })).status, 403);
    });

    await t("Requests: body, header and parameter rules (400, 413, 415, 422)", async () => {
      const code = async (p, status) => { const r = await p; assert.equal(r.status, status, r.text); return r.body.error.code; };
      const post = (raw, o) => api("POST", "/v1/events", { key: writeA.secret, raw, ...o }); const n = await count(A);
      assert.equal(await code(post("{"), 400), "invalid_json"); assert.equal(await code(post('{"events":[],"events":[{}]}'), 400), "duplicate_key"); assert.equal(await code(post('{"events":[{"__proto__":1}]}'), 400), "forbidden_key");
      assert.equal(await code(post(Buffer.from([0x7b, 0xff, 0x7d])), 400), "invalid_encoding"); assert.equal(await code(post("[".repeat(20) + "]".repeat(20)), 400), "too_deep");
      for (const b of ["[]", "{}", '{"events":[]}', '{"events":{}}', '{"events":[{}],"x":1}', "[{}]"]) assert.equal(await code(post(b), 400), "invalid_request", b);
      const other = await post(JSON.stringify({ tenant: B, events: [ev("X")] })); assert.equal(other.status, 400); assert.match(other.body.error.details[0].message, /set by your API key/);
      assert.equal(await code(post("{}", { headers: { "content-type": "text/plain" } }), 415), "unsupported_media_type");
      assert.equal(await code(post(JSON.stringify({ events: Array.from({ length: 501 }, () => ({})) })), 413), "too_many_events"); assert.equal(await code(post('{"events":["' + "x".repeat(530_000) + '"]}'), 413), "payload_too_large");
      const chunked = new ReadableStream({ start(c) { for (let i = 0; i < 60; i++) c.enqueue(Buffer.alloc(10_000, 120)); c.close(); } }); assert.equal(await code(post(chunked), 413), "payload_too_large", "without a Content-Length too");
      const all = await post(JSON.stringify({ events: [{ ...ev("Z"), ssn: "1" }, null] })); assert.equal(all.status, 422); assert.deepEqual(all.body.error.details.map((d) => d.index), [0, 1]);
      assert.equal(await code(send(writeA.secret, [ev("Z", { actor: "a\u0000" })]), 422), "all_events_rejected");
      assert.equal(await code(send(writeA.secret, [ev("Z")], { headers: { "idempotency-key": "has space" } }), 400), "invalid_idempotency_key");
      assert.equal(await count(A), n, "nothing was stored by any of these");
      for (const q of ["limit=0", "limit=101", "limit=x", "limit=5&limit=6", "order=up", "type=nope", "source=x", "occurredFrom=2026-01-01", "occurredTo=2026-02-30T00:00:00Z", "subjectRef=", "subjectRef=%00", "foo=1", "cursor=abc"]) assert.equal((await api("GET", "/v1/events?" + q, { key: readA.secret })).status, 400, q);
      assert.equal((await api("GET", "/v1/events?occurredFrom=2026-11-30T18:22:00%2B23:59", { key: readA.secret })).status, 200, "extreme offsets are converted, not passed to the database");
      for (const id of ["%00", "x".repeat(300), "nope", "%27%3B--"]) assert.equal((await api("GET", "/v1/events/" + id, { key: readA.secret })).status, 404);
    });

    await t("Pagination: pages stay complete and ordered while events are being added", async () => {
      for (let i = 0; i < 3; i++) await send(writeA.secret, Array.from({ length: 20 }, (_, j) => ev(`P${i}-${j}`, { loanId: "LN-P" })));
      const start = await count(A); let added = 0; let stop = false;
      const writer = (async () => { while (!stop) { await Promise.all([0, 1].map(() => send(writeA.secret, [ev(`W${added++}`, { loanId: "LN-P" })]))); await sleep(15); } })();
      const walk = async (q, until) => { const got = []; let cursor = null; for (let i = 0; i < 60; i++) { const r = await api("GET", `/v1/events?limit=9${q}${cursor ? "&cursor=" + cursor : ""}`, { key: adminKey[A] }); assert.equal(r.status, 200, r.text); got.push(...r.body.events.map((e) => e.sequence)); cursor = r.body.page.nextCursor; if (until(r.body.page, got)) return { got, cursor, page: r.body.page }; } throw new Error("did not finish"); };
      const desc = await walk("", (p) => !p.hasMore); const asc = await walk("&order=asc", (p, got) => got.length >= start);
      stop = true; await writer; const end = await count(A);
      assert.ok(added > 4 && end > start, `${added} concurrent writes`);
      assert.deepEqual(desc.got, Array.from({ length: desc.got[0] }, (_, i) => desc.got[0] - i), "newest first: no gap, no repeat, ends at 1"); assert.equal(desc.cursor, null);
      assert.deepEqual(asc.got, asc.got.map((_, i) => i + 1), "oldest first: 1, 2, 3 …");
      // Resume from the last position and catch up; then poll with the final cursor.
      let cursor = asc.cursor; const tail = []; for (;;) { const r = await api("GET", `/v1/events?limit=100&order=asc&cursor=${cursor}`, { key: adminKey[A] }); tail.push(...r.body.events.map((e) => e.sequence)); cursor = r.body.page.nextCursor; if (!r.body.page.hasMore) break; }
      assert.deepEqual([...asc.got, ...tail], Array.from({ length: end }, (_, i) => i + 1));
      const idle = await api("GET", `/v1/events?limit=100&order=asc&cursor=${cursor}`, { key: adminKey[A] }); assert.deepEqual([idle.body.events.length, idle.body.page.nextCursor], [0, cursor]);
      await send(writeA.secret, [ev("AFTER")]); assert.deepEqual((await api("GET", `/v1/events?order=asc&cursor=${cursor}`, { key: adminKey[A] })).body.events.map((e) => e.sequence), [end + 1]);
      const first = await api("GET", "/v1/events?limit=5&subjectRef=LN-P", { key: readA.secret }); const c = first.body.page.nextCursor;
      assert.equal((await api("GET", `/v1/events?limit=50&subjectRef=LN-P&cursor=${c}`, { key: readA.secret })).status, 200, "the page size may change");
      for (const q of [`cursor=${c}`, `subjectRef=LN-P&order=asc&cursor=${c}`, `subjectRef=LN-P&cursor=${Number(c.split(".")[0]) + 5}.${c.split(".")[1]}`]) assert.equal((await api("GET", "/v1/events?" + q, { key: readA.secret })).body.error.code, "invalid_cursor", q);
    });

    await t("Idempotency: a repeat returns the original response; another body is a 409; failures are not remembered", async () => {
      const headers = { "idempotency-key": "key-1" }; const n = await count(A);
      const a = await send(writeA.secret, [ev("I1")], { headers }); const b = await send(writeA.secret, [ev("I1")], { headers });
      assert.equal(a.status, 202); assert.equal(b.status, 202); assert.equal(a.text, b.text); assert.deepEqual([a.headers["idempotency-replayed"], b.headers["idempotency-replayed"]], ["false", "true"]); assert.notEqual(a.headers["x-request-id"], b.headers["x-request-id"]);
      const reordered = JSON.stringify({ events: [Object.fromEntries(Object.entries(ev("I1")).reverse())] }, null, 2); assert.equal((await api("POST", "/v1/events", { key: writeA.secret, raw: reordered, headers })).text, a.text, "key order and whitespace do not matter");
      const c = await send(writeA.secret, [ev("I2")], { headers }); assert.equal(c.status, 409); assert.equal(c.body.error.code, "idempotency_key_reused"); assert.equal((await send(writeA.secret, [{}], { headers })).status, 409);
      assert.equal(await count(A), n + 1);
      const h2 = { "idempotency-key": "key-2" }; assert.equal((await send(writeA.secret, [{}], { headers: h2 })).status, 422); assert.equal((await send(writeA.secret, [ev("I3")], { headers: h2 })).status, 202, "a rejected request does not use up the key");
      const other = await newKey(A, "integration"); assert.equal((await send(other.secret, [ev("I4")], { headers })).body.appended, 1, "another integration's keys are separate");
      const rows = await asTenant(A, "SELECT key_hash, response_body FROM lt.idempotency_records WHERE tenant_id = $1", [A]); assert.equal(rows.length, 3); assert.ok(!JSON.stringify(rows).includes("key-1"));
    });
    await t("Idempotency: 20 parallel identical requests write once and get one answer", async () => {
      const headers = { "idempotency-key": randomUUID() }; const events = [ev("PAR1"), ev("PAR2")]; const n = await count(A);
      const rs = await Promise.all(Array.from({ length: 20 }, () => send(adminKey[A], events, { headers })));
      assert.ok(rs.every((r) => r.status === 202), rs.map((r) => r.status).join()); assert.equal(new Set(rs.map((r) => r.text)).size, 1);
      assert.equal(rs.filter((r) => r.headers["idempotency-replayed"] === "false").length, 1); assert.equal(rs[0].body.appended, 2); assert.equal(await count(A), n + 2);
    });
    await t("Idempotency: parallel requests with one key and different bodies: one wins, the others get 409", async () => {
      const headers = { "idempotency-key": randomUUID() }; const n = await count(A);
      const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => send(adminKey[A], [ev("RACE" + (i % 4))], { headers })));
      const won = rs.filter((r) => r.status === 202); assert.equal(won.length, 3); assert.equal(new Set(won.map((r) => r.text)).size, 1); assert.equal(rs.filter((r) => r.status === 409).length, 9); assert.equal(await count(A), n + 1);
    });
    await t("Idempotency: records expire, are replaced and are purged for their own tenant only", async () => {
      const headers = { "idempotency-key": "expiring" }; await send(writeB.secret, [ev("X1")], { headers }); await send(writeA.secret, [ev("X1")], { headers });
      for (const x of [A, B]) await asTenant(x, "UPDATE lt.idempotency_records SET expires_at = now() - interval '1 second' WHERE tenant_id = $1", [x]);
      const r = await send(writeA.secret, [ev("X2")], { headers }); assert.deepEqual([r.status, r.body.appended], [202, 1], "after expiry the key is free again");
      const left = async (x) => (await asTenant(x, "SELECT count(*)::int AS n FROM lt.idempotency_records WHERE tenant_id = $1 AND expires_at < now()", [x]))[0].n;
      assert.equal(await left(A), 0, "a write clears expired records"); assert.equal(await left(B), 1, "but not another tenant's"); assert.equal(await purgeIdempotency(B), 1); assert.equal(await left(B), 0);
      const [{ hours }] = await asTenant(A, "SELECT extract(epoch FROM max(expires_at - created_at)) / 3600 AS hours FROM lt.idempotency_records WHERE tenant_id = $1", [A]); assert.equal(Number(hours), 24);
    });

    await t("Tenants: another institution's key gets nothing on any route", async () => {
      const covered = new Set(); const asB = async (method, path, o) => { const r = await api(method, path, { key: adminKey[B], ...o }); covered.add(opFor(method, path.split("?")[0]).key); assert.ok(!r.text.includes(A), `${path} mentions the other tenant`); return r; };
      const mine = await api("GET", "/v1/events?limit=2", { key: readA.secret }); const id = encodeURIComponent(mine.body.events[0].id);
      const ownKeys = (await api("GET", "/v1/keys", { key: adminKey[A] })).body.keys; const nB = await count(B);
      assert.equal((await asB("GET", "/v1/key")).body.tenant, B);
      const list = await asB("GET", "/v1/events?limit=100"); assert.equal(list.body.events.length, nB); assert.equal((await asB("GET", "/v1/events?subjectRef=LN-P")).body.events.length, 0);
      assert.equal((await asB("GET", `/v1/events?limit=2&cursor=${mine.body.page.nextCursor}`)).body.error.code, "invalid_cursor");
      assert.equal((await asB("GET", "/v1/events/" + id)).status, 404); assert.equal((await asB("GET", "/v1/subjects/LN-P/evidence")).status, 404);
      const missing = await asB("GET", "/v1/subjects/never-seen/evidence"); const theirs = await asB("GET", "/v1/subjects/LN-P/evidence"); assert.equal(missing.body.error.message, theirs.body.error.message, "the answer does not reveal that it exists elsewhere");
      assert.equal((await asB("GET", "/v1/chain/verification")).body.verification.eventsChecked, nB); assert.equal((await asB("GET", "/v1/chain/checkpoint")).body.headSequence, nB);
      assert.equal((await asB("GET", "/v1/connector")).body.receipts.count, 0);
      const same = await asB("POST", "/v1/events", { body: { events: [ev("E1")] }, headers: { "idempotency-key": "key-1" } }); assert.deepEqual([same.body.appended, same.headers["idempotency-replayed"]], [1, "false"], "same event id and idempotency key, separate institution");
      const keysB = (await asB("GET", "/v1/keys")).body.keys; assert.ok(!keysB.some((k) => ownKeys.some((o) => o.keyId === k.keyId)));
      for (const a of ["rotate", "revoke"]) assert.equal((await asB("POST", `/v1/keys/${readA.keyId}/${a}`, { body: {} })).status, 404);
      assert.equal((await asB("POST", "/v1/keys", { body: { role: "reader", label: "x", tenant: A } })).status, 400);
      const made = await asB("POST", "/v1/keys", { body: { role: "reader", label: "x" } }); assert.equal((await api("GET", "/v1/key", { key: made.body.secret })).body.tenant, B);
      assert.equal((await api("GET", "/v1/key", { key: readA.secret })).status, 200, "A's key was not touched"); assert.equal((await api("GET", "/v1/keys", { key: adminKey[A] })).body.keys.length, ownKeys.length);
      assert.deepEqual([...covered].sort(), ROUTES.filter((r) => !r.public).map((r) => `${r.method} ${r.path}`).sort(), "every authenticated route was tried");
    });
    await t("Database: key and idempotency functions are limited to their roles", async () => {
      const denied = async (role, sql) => { try { await withTenant(role, A, (c) => c.query(sql)); return false; } catch (e) { return e.code === "42501"; } };
      for (const role of ["app", "ingest", "fairlending", "keys"]) { assert.ok(await denied(role, "SELECT * FROM lt.api_keys"), role); assert.ok(await denied(role, "SELECT * FROM lt.idempotency_records"), role); }
      for (const role of ["app", "ingest", "fairlending"]) assert.ok(await denied(role, "SELECT * FROM lt.keys_list()"), role + " cannot administer keys");
      for (const sql of ["SELECT * FROM lt.ledger_events", "SELECT * FROM lt.auth_api_key_v1('x')", "SELECT lt.create_api_key('x','reader','x')", "SELECT * FROM lt.ingest_audit", "SELECT * FROM lt.tenants"]) assert.ok(await denied("keys", sql), "lt_keys: " + sql);
      await assert.rejects(withRole("keys", (c) => c.query("SELECT * FROM lt.keys_list()")), /no tenant context/);
    });

    await t("Integrity: verification, checkpoints and the evidence package agree; a changed row is reported", async () => {
      const k = await newKey(C, "integration"); const none = await api("GET", "/v1/chain/checkpoint", { key: adminKey[C] });
      assert.deepEqual(none.body, { checkpoint: null, checkpoints: { count: 0, all: true, failedCount: 0, failed: [], reviewedCount: 0, reviewed: [] }, headSequence: 0, eventsSinceCheckpoint: 0 });
      await send(k.secret, [ev("C1", { loanId: "LN-C" }), ev("C2", { loanId: "LN-C" }), ev("C3")]); await settled();
      const signed = await api("GET", "/v1/chain/checkpoint", { key: adminKey[C] }); assert.deepEqual([signed.body.checkpoint?.sequence, signed.body.eventsSinceCheckpoint], [3, 0], "a write through /v1 is signed in the background");
      await withTenant("ingest", C, (c) => appendEvents(c, [{ eventId: "api:C4", eventType: "final_decision", occurredAt: "2026-11-30T18:22:00Z", source: "api", subjectRef: "LN-C", payload: { finalDecision: "declined" } }])); // as if the background work were cut off
      const cp = await api("GET", "/v1/chain/checkpoint", { key: adminKey[C] }); assert.deepEqual([cp.body.checkpoint.sequence, cp.body.checkpoint.signatureValid, cp.body.checkpoint.matchesChain, cp.body.eventsSinceCheckpoint], [3, true, true, 1]);
      const v = await api("GET", "/v1/chain/verification", { key: adminKey[C] }); assert.deepEqual([v.body.verification.ok, v.body.verification.eventsChecked], [true, 4]);
      const p = await api("GET", "/v1/subjects/LN-C/evidence", { key: adminKey[C] }); assert.deepEqual(p.body.package.events.map((e) => e.sequence), [1, 2, 4]); assert.equal(p.body.package.integrity.verification.ok, true); assert.equal(p.body.sha256, canonicalHash(p.body.package));
      await asTenant(C, "INSERT INTO lt.legal_holds (tenant_id, subject_ref, reason, created_by) VALUES ($1,'LN-C','test','test')", [C]);
      const p2 = await api("GET", "/v1/subjects/LN-C/evidence", { key: adminKey[C] }); assert.equal(p2.body.package.legalHold.active, true); assert.ok(p2.body.package.auditTrail.some((a) => a.reason === "evidence package exported"), "the first export is on record");
      await owner.query("BEGIN"); await setTenant(owner, C); await owner.query("ALTER TABLE lt.ledger_events DISABLE TRIGGER ledger_no_mutation"); await owner.query("UPDATE lt.ledger_events SET payload = payload || '{\"finalDecision\":\"approved\"}' WHERE tenant_id = $1 AND seq = 2", [C]); await owner.query("ALTER TABLE lt.ledger_events ENABLE TRIGGER ledger_no_mutation"); await owner.query("COMMIT");
      const bad = await api("GET", "/v1/chain/verification", { key: adminKey[C] }); assert.equal(bad.status, 200); assert.deepEqual([bad.body.verification.ok, bad.body.verification.firstBadSequence], [false, 2]);
      const p3 = await api("GET", "/v1/subjects/LN-C/evidence", { key: adminKey[C] }); assert.equal(p3.body.package.integrity.verification.ok, false); assert.equal(p3.body.package.events.length, 3, "events after the break are still listed");
    });

    await t("Integrity: a failed checkpoint fails verification until it is reviewed, and a review stops counting if the chain changes again", async () => {
      const D = `pt_d_${sfx}`; await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'public API test D')", [D]); const admin = (await owner.query("SELECT lt.create_api_key($1,'system_admin','test') AS k", [D])).rows[0].k;
      const { execFile } = await import("node:child_process"); const resign = () => new Promise((ok) => execFile(process.execPath, ["scripts/ops-checkpoint.mjs", D, "test investigation closed"], (e, out, err) => ok({ code: e?.code ?? 0, out, err })));
      const cut = (from) => owner.query("BEGIN").then(() => setTenant(owner, D)).then(() => owner.query("ALTER TABLE lt.ledger_events DISABLE TRIGGER USER")).then(() => owner.query("DELETE FROM lt.ledger_events WHERE tenant_id = $1 AND seq >= $2", [D, from])).then(() => owner.query("ALTER TABLE lt.ledger_events ENABLE TRIGGER USER")).then(() => owner.query("COMMIT"));
      const state = async () => { const v = (await api("GET", "/v1/chain/verification", { key: admin })).body; return [v.verification.ok, v.checkpoints.failed, v.checkpoints.reviewed]; };
      await send(admin, [1, 2, 3, 4].map((i) => ev("D" + i))); await settled(); assert.deepEqual(await state(), [true, [], []]);
      await cut(3); await send(admin, [5, 6, 7].map((i) => ev("D" + i))); await settled();
      assert.deepEqual(await state(), [false, [4], []], "the chain verifies, but events that were signed are gone"); assert.equal((await verifyAndCheckpoint(D, { write: true })).wroteCheckpoint, null);
      await assert.rejects(withTenant("app", D, (c) => c.query("INSERT INTO lt.ledger_checkpoint_reviews (tenant_id, checkpoint_id, replaced_by, reason, mac) SELECT $1, min(id), max(id) + 1, 'forged', repeat('0', 64) FROM lt.ledger_checkpoints", [D])), (e) => e.code === "42501", "the application cannot review");
      const r = await resign(); assert.equal(r.code, 0, r.err); assert.match(r.out, /closed 1 failed/); assert.deepEqual(await state(), [true, [], [4]]);
      await send(admin, [ev("D8")]); await settled(); assert.equal((await api("GET", "/v1/chain/checkpoint", { key: admin })).body.checkpoint.sequence, 6, "checkpoints continue");
      // The owner without the MAC key cannot forge a review, and a later rewrite undoes the real one.
      await cut(5); assert.deepEqual((await state()).slice(0, 2), [false, [4, 5, 6]]);
      await asTenant(D, "INSERT INTO lt.ledger_checkpoint_reviews (tenant_id, checkpoint_id, replaced_by, reason, mac) SELECT $1, min(id), max(id), 'forged', repeat('0', 64) FROM lt.ledger_checkpoints WHERE tenant_id = $1", [D]); assert.equal((await state())[0], false);
    });

    await t("Keys: rotation overlaps, then the old key stops everywhere; expiry, revocation and last use", async () => {
      const k = await newKey(A, "integration", { rateLimitPerMinute: 50, expiresInDays: 30 }); assert.equal(k.lastUsedAt, null);
      const r = await api("POST", `/v1/keys/${k.keyId}/rotate`, { key: adminKey[A], body: { overlapSeconds: 2 } }); assert.equal(r.status, 201);
      const n = { ...r.body.key, secret: r.body.secret }; assert.deepEqual([n.role, n.label, n.rateLimitPerMinute, n.rotatedFrom, r.body.previousKey.status, r.body.previousKey.rotatedTo], [k.role, k.label, 50, k.keyId, "retiring", n.keyId]); assert.notEqual(n.secret, k.secret);
      assert.ok(Math.abs(new Date(n.expiresAt) - Date.now() - 30 * 86400_000) < 60_000, "the successor gets the same lifetime");
      const old = await api("GET", "/v1/key", { key: k.secret }); assert.equal(old.status, 200); assert.equal(old.body.rotated, true); assert.equal((await api("GET", "/v1/key", { key: n.secret })).body.rotated, false);
      assert.equal((await api("POST", `/v1/keys/${k.keyId}/rotate`, { key: adminKey[A], body: {} })).body.error.code, "key_already_rotated");
      await sleep(2200);
      const gone = await api("GET", "/v1/key", { key: k.secret }); assert.equal(gone.status, 401); assert.equal(gone.body.error.code, "credential_revoked");
      assert.equal((await fetch(base + "/api/ingest", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + k.secret, "x-real-ip": ip }, body: JSON.stringify({ events: [ev("GONE")] }) })).status, 401, "the older endpoint honours expiry too");
      assert.equal((await send(n.secret, [ev("NEW")])).status, 202);
      const listed = (await api("GET", "/v1/keys", { key: adminKey[A] })).body.keys; assert.equal(listed.find((x) => x.keyId === k.keyId).status, "expired"); assert.ok(listed.find((x) => x.keyId === n.keyId).lastUsedAt);
      const v = await api("POST", `/v1/keys/${n.keyId}/revoke`, { key: adminKey[A] }); assert.equal(v.body.key.status, "revoked"); assert.match(v.body.key.revokedBy, /^key:/); assert.equal((await api("GET", "/v1/key", { key: n.secret })).status, 401);
      assert.equal((await api("POST", `/v1/keys/${n.keyId}/revoke`, { key: adminKey[A], body: {} })).status, 200, "revoking twice is harmless"); assert.equal((await api("POST", `/v1/keys/${n.keyId}/rotate`, { key: adminKey[A], body: {} })).body.error.code, "key_not_active");
      const z = await newKey(A, "reader"); await api("POST", `/v1/keys/${z.keyId}/rotate`, { key: adminKey[A], body: { overlapSeconds: 0 } }); assert.equal((await api("GET", "/v1/key", { key: z.secret })).status, 401, "overlap 0 stops the old key at once");
      const race = await newKey(A, "reader"); const rr = await Promise.all([1, 2, 3].map(() => api("POST", `/v1/keys/${race.keyId}/rotate`, { key: adminKey[A], body: {} }))); assert.deepEqual(rr.map((x) => x.status).sort(), [201, 409, 409], "parallel rotations issue one successor");
    });
    await t("Keys: invalid requests, the active-key limit, and no secret in the database, logs or lists", async () => {
      const post = (path, o) => api("POST", path, { key: adminKey[B], ...o });
      for (const body of [{}, { role: "owner", label: "x" }, { role: "reader", label: " " }, { role: "reader", label: "a\nb" }, { role: "reader", label: "x", rateLimitPerMinute: 0 }, { role: "reader", label: "x", expiresInDays: 1.5 }, { role: "reader", label: "x", tenant_id: A }]) assert.equal((await post("/v1/keys", { body })).status, 400, JSON.stringify(body));
      assert.equal((await post("/v1/keys", { body: { role: "reader", label: "x" }, headers: { "idempotency-key": "a" } })).body.error.code, "idempotency_not_supported");
      for (const p of ["/v1/keys", `/v1/keys/${readB.keyId}/rotate`, `/v1/keys/${readB.keyId}/revoke`]) { assert.equal((await post(p, { raw: "x".repeat(5000) })).status, 413); assert.equal((await post(p, { raw: "{}", headers: { "content-type": "text/plain" } })).status, 415); }
      for (const o of [-1, 604801, "60", 1.5]) assert.equal((await post(`/v1/keys/${readB.keyId}/rotate`, { body: { overlapSeconds: o } })).status, 400);
      assert.equal((await post("/v1/keys/not-a-uuid/revoke", { body: {} })).status, 404); assert.equal((await post(`/v1/keys/${readB.keyId}/revoke`, { body: { why: "x" } })).status, 400);
      const active = (await api("GET", "/v1/keys", { key: adminKey[B] })).body.keys.filter((k) => ["active", "retiring"].includes(k.status)).length;
      for (let i = active; i < 50; i++) await owner.query("SELECT lt.create_api_key($1,'reader','filler')", [B]);
      assert.equal((await post("/v1/keys", { body: { role: "reader", label: "x" } })).body.error.code, "key_limit_reached");
      const secrets = [writeA, readA, writeB, readB].map((k) => k.secret.split("_")[2]);
      const dump = JSON.stringify([(await owner.query("SELECT * FROM lt.api_keys")).rows, await asTenant(A, "SELECT * FROM lt.ingest_audit"), await asTenant(B, "SELECT * FROM lt.ingest_audit"), await asTenant(A, "SELECT * FROM lt.idempotency_records")]) + logs.join("\n") + (await api("GET", "/v1/keys", { key: adminKey[A] })).text;
      assert.ok(secrets.every((s) => !dump.includes(s)));
      const trail = (await asTenant(A, "SELECT reason, actor FROM lt.ingest_audit WHERE tenant_id = $1 AND channel = 'admin'", [A])).map((r) => r.reason); for (const x of ["created", "rotated", "revoked"]) assert.ok(trail.includes("API key " + x));
    });

    await t("Actions people took in the app are listed with their hashes, without what was written", async () => {
      const ev = { id: "EV-APP-" + sfx, type: "user_action", at: Date.now(), summary: "Typed: a private note about a complaint", caseId: "CMP-1" };
      await asTenant(B, "SELECT * FROM lt.append_event_core($1, 'user_action', now(), 'app', 'CMP-1', $2)", [ev.id, JSON.stringify({ action: { id: "JA-1", type: "complaint.note", user: "EMP-301" }, event: ev })]);
      const one = await api("GET", "/v1/events/" + ev.id, { key: readB.secret }); assert.equal(one.status, 200, one.text); assert.equal(one.body.event.source, "app"); assert.deepEqual(one.body.event.payload, { action: { id: "JA-1", type: "complaint.note", user: "EMP-301" }, contentWithheld: true });
      const list = await api("GET", "/v1/events?source=app&type=user_action", { key: readB.secret }); assert.equal(list.status, 200, list.text); assert.equal(list.body.events?.length ?? list.body.data?.length, 1);
      for (const path of ["/v1/events?limit=100", "/v1/subjects/CMP-1/evidence"]) { const r = await api("GET", path, { key: readB.secret }); assert.equal(r.status, 200, r.text); assert.ok(!r.text.includes("private note"), path); }
    });

    await t("Rate limits: per key with headers and Retry-After, shared across rotation, per IP, and stricter for costly reads", async () => {
      await freshWindow(); const k = await newKey(A, "reader", { rateLimitPerMinute: 3 }); const got = [];
      for (let i = 0; i < 3; i++) got.push(await api("GET", "/v1/key", { key: k.secret }));
      assert.deepEqual(got.map((r) => [r.status, r.headers["ratelimit-limit"], r.headers["ratelimit-remaining"]]), [[200, "3", "2"], [200, "3", "1"], [200, "3", "0"]]);
      const over = await api("GET", "/v1/key", { key: k.secret }); assert.equal(over.status, 429); assert.equal(over.headers["retry-after"], over.headers["ratelimit-reset"]); assert.ok(Number(over.headers["retry-after"]) >= 1 && Number(over.headers["retry-after"]) <= 60);
      const rot = await api("POST", `/v1/keys/${k.keyId}/rotate`, { key: adminKey[A], body: {} }); assert.equal((await api("GET", "/v1/key", { key: rot.body.secret })).status, 429, "rotation does not reset the allowance");
      assert.equal((await api("GET", "/v1/key", { key: readA.secret })).status, 200, "other keys are unaffected");
      await freshWindow(); const heavy = await newKey(A, "reader"); const hs = []; for (let i = 0; i < 11; i++) hs.push((await api("GET", i % 2 ? "/v1/chain/verification" : "/v1/subjects/LN-P/evidence", { key: heavy.secret })).status);
      assert.deepEqual(hs, [...Array(10).fill(200), 429]); assert.equal((await api("GET", "/v1/events", { key: heavy.secret })).status, 200);
      await freshWindow(); await withRole("ingest", async (c) => { for (let i = 0; i < API_LIMITS.perIpPerMinute; i++) await c.query("SELECT lt.rate_limit_take($1,$2,60)", ["v1-ip:flood-" + sfx, API_LIMITS.perIpPerMinute]); });
      assert.equal((await api("GET", "/v1/key", { ip: "flood-" + sfx })).status, 429, "counted before the key is checked");
      // Every authenticated operation answers 429 in the documented shape.
      for (const r of ROUTES.filter((x) => !x.public)) assert.equal((await api(r.method, concrete(r.path), { key: readA.secret, ip: "flood-" + sfx, ...(r.method === "POST" ? { body: {} } : {}) })).status, 429);
    });

    await t("Example client: examples/ingest-event.mjs stores an event, reads it back and verifies the chain", async () => {
      const { execFile } = await import("node:child_process");
      const run = (env) => new Promise((ok) => execFile(process.execPath, ["examples/ingest-event.mjs"], { env: { PATH: process.env.PATH, LENDTRACE_URL: base, ...env } }, (e, out, err) => ok({ code: e?.code ?? 0, out, err })));
      const n = await count(A); const r = await run({ LENDTRACE_API_KEY: writeA.secret, LENDTRACE_READER_KEY: readA.secret });
      assert.equal(r.code, 0, r.err); assert.match(r.out, new RegExp(`sequence ${n + 1} \\(1 appended\\)`)); assert.match(r.out, new RegExp(`Chain verified: ${n + 1} events`)); assert.equal(await count(A), n + 1);
      const bad = await run({ LENDTRACE_API_KEY: readA.secret }); assert.equal(bad.code, 1); assert.match(bad.err, /403 insufficient_scope/);
    });

    await t("Conformance: every documented response except 500/503 was received over HTTP, and nothing undocumented", async () => {
      for (const r of ROUTES) { const url = concrete(r.path); const o = { key: adminKey[C], ...(r.method === "POST" ? { body: {} } : {}) }; await api("PUT", url, o); await api(r.method, url + "?unknown=1", o); if (!r.public) { await api(r.method, url, { ...o, key: undefined }); await api(r.method, url, { ...o, key: r.scope === "events:write" ? readA.secret : writeA.secret }); } }
      const want = operations.flatMap(({ key, op }) => Object.keys(op.responses).map((s) => `${key} ${s}`)); const never = want.filter((x) => !seen.has(x) && !/ 405$/.test(x));
      assert.deepEqual(never.filter((x) => !/ 50[03]$/.test(x)), [], "documented but never received");
      console.log(`      ${seen.size} operation/status pairs checked against the document; not received: ${never.length}`);
    });
  } finally {
    servers.forEach((s) => { s.close(); s.closeAllConnections(); });
    await owner.query("ROLLBACK"); await discardLedgers(owner, [C, `pt_d_${sfx}`]);
    await owner.end();
    const { pool } = await import("../server/db.js"); for (const r of ["app", "ingest", "fairlending", "keys"]) await (await pool(r)).end();
  }
}

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} public API tests passed`);
process.exit(fail ? 1 : 0);
