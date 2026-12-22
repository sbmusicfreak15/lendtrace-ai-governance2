// API key administration from a signed-in session (/api/auth?op=api-key-…): who may, what is recorded, what is refused.
// The same operations with an API key are covered by tests/public-api.test.mjs. Needs a local database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Browser, startApp } from "./helpers/app.mjs";
let host = ""; try { host = new URL(process.env.DATABASE_URL).hostname; } catch { /* not configured */ }
if (!["localhost", "127.0.0.1", "::1"].includes(host)) { console.log("SKIP  API key administration by session (no local DATABASE_URL)"); process.exit(0); }
const { ownerClient, setTenant, withTenant } = await import("../server/db.js");
const { createSession } = await import("../server/session.js");

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); } }
const owner = await ownerClient(); const sfx = randomUUID().slice(0, 8); const A = `pt_ka_${sfx}`, B = `pt_kb_${sfx}`;
await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'key test A'),($2,'key test B')", [A, B]);
const app = await startApp({ LT_DEMO_MODE: "on", LT_ENCOMPASS_MODE: "mock", LT_ENCOMPASS_ENABLED: "true", LT_WEBAUTHN_RP_ID: "localhost", LT_WEBAUTHN_ORIGIN: "http://localhost:4173" });
const signIn = async (tenant, role, { elevate = true } = {}) => {
  const b = new Browser(app); const { token } = await createSession({ tenant, role, user: "EMP-" + role.slice(0, 6), userName: "Test " + role, isDemo: false, authMethod: "passkey", strongMfa: true });
  b.jar.set("lt_session_dev", token); if (elevate) await b.post("elevate", { reason: "Key administration test run" }); return b;
};
const audit = async (tenant) => { await owner.query("BEGIN"); await setTenant(owner, tenant); const r = (await owner.query("SELECT action, target, outcome, detail, reason_enc, actor_id FROM lt.admin_audit WHERE tenant_id = $1 ORDER BY id", [tenant])).rows; await owner.query("ROLLBACK"); return r; };
const v1 = (key, path = "/v1/key") => fetch(app.origin + path, { headers: { authorization: "Bearer " + key } });

try {
  const admin = await signIn(A, "system_admin");
  await t("Create, use, rotate and revoke a key; the secret appears once and never in the audit trail", async () => {
    const c = await admin.post("api-key-create", { role: "reader", label: "Reporting", expiresInDays: 30 }); assert.equal(c.status, 201, c.text); assert.match(c.body.secret, /^lt_[0-9a-f]{12}_[0-9a-f]{64}$/);
    const who = await (await v1(c.body.secret)).json(); assert.deepEqual([who.tenant, who.role], [A, "reader"]);
    const r = await admin.post("api-key-rotate", { keyId: c.body.key.keyId, overlapSeconds: 0 }); assert.equal(r.status, 201, r.text); assert.equal((await v1(c.body.secret)).status, 401); assert.equal((await v1(r.body.secret)).status, 200);
    const x = await admin.post("api-key-revoke", { keyId: r.body.key.keyId }); assert.equal(x.body.key.revokedBy, "session:EMP-system"); assert.equal((await v1(r.body.secret)).status, 401);
    const list = await admin.get("api-keys"); assert.equal(list.body.keys.length, 2); assert.ok(!list.text.includes(c.body.secret.split("_")[2]) && !/hash/i.test(list.text));
    const rows = (await audit(A)).filter((e) => e.action.startsWith("api_key.")); assert.deepEqual(rows.map((e) => [e.action, e.outcome]), [["api_key.create", "allowed"], ["api_key.rotate", "allowed"], ["api_key.revoke", "allowed"]]);
    assert.equal(rows[0].target, c.body.key.prefix); const all = JSON.stringify(await audit(A)); for (const s of [c, r]) assert.ok(!all.includes(s.body.secret.split("_")[2]));
  });
  await t("Without administrator access, or without the role, nothing happens and the attempt is recorded", async () => {
    const before = (await admin.get("api-keys")).body.keys.length; const plain = await signIn(A, "system_admin", { elevate: false });
    for (const r of [await plain.get("api-keys"), await plain.post("api-key-create", { role: "reader", label: "x" })]) { assert.equal(r.status, 403); assert.equal(r.body.error, "elevation_required"); }
    for (const role of ["compliance_officer", "risk_manager", "internal_auditor"]) { const r = await (await signIn(A, role)).post("api-key-create", { role: "system_admin", label: "x" }); assert.equal(r.status, 403); assert.equal(r.body.error, "forbidden"); }
    assert.equal((await admin.get("api-keys")).body.keys.length, before);
    assert.equal((await audit(A)).filter((e) => e.action === "api_key.create" && e.outcome === "refused").length, 4);
  });
  await t("Another institution's administrator sees and changes nothing", async () => {
    const c = await admin.post("api-key-create", { role: "reader", label: "A only" }); const other = await signIn(B, "system_admin");
    assert.deepEqual((await other.get("api-keys")).body.keys, []); for (const op of ["api-key-rotate", "api-key-revoke"]) assert.equal((await other.post(op, { keyId: c.body.key.keyId })).status, 404, op);
    const named = await other.post("api-key-create", { role: "reader", label: "x", tenant: A }); assert.equal(named.status, 400); assert.equal((await v1(c.body.secret)).status, 200);
  });
  await t("Requests from another site, without our header or with bad input are refused with a readable message", async () => {
    const body = { role: "reader", label: "x" };
    for (const headers of [{ origin: "https://evil.example" }, { "x-lt-request": null }]) assert.equal((await admin.post("api-key-create", body, { headers })).status, 403, JSON.stringify(headers));
    const bad = await admin.post("api-key-create", { role: "owner", label: "" }); assert.equal(bad.status, 400); assert.match(bad.body.message, /role: Must be one of/); assert.match(bad.body.message, /label:/);
    assert.equal((await admin.post("api-key-revoke", {})).status, 400); assert.equal((await admin.post("api-key-revoke", { keyId: "x" })).status, 404);
  });
  await t("/v1 ignores a session cookie, however privileged", async () => {
    assert.equal((await admin.fetch("/v1/keys")).status, 401); assert.equal((await admin.fetch("/v1/keys", { method: "POST", body: { role: "reader", label: "x" } })).status, 401);
  });
  await t("Role lt_keys can add audit entries for its tenant and nothing more", async () => {
    const denied = async (sql, p) => { try { await withTenant("keys", A, (c) => c.query(sql, p)); return false; } catch (e) { return e.code === "42501"; } };
    const ins = "INSERT INTO lt.admin_audit (tenant_id, actor_id, actor_role, action, outcome) VALUES ($1, 'x', 'x', 'api_key.test', 'allowed')";
    assert.ok(await denied(ins, [B]), "another tenant"); for (const sql of ["SELECT * FROM lt.admin_audit", "DELETE FROM lt.admin_audit", "UPDATE lt.admin_audit SET outcome = 'refused'", "SELECT * FROM lt.auth_sessions"]) assert.ok(await denied(sql), sql);
  });
} finally { await app.stop(); await owner.end(); }

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} session key administration tests passed`);
process.exit(fail ? 1 : 0);
