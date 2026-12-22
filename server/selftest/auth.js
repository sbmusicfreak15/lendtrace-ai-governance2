// Preview self-test checks for sign-in, sessions and the admin audit trail. See server/selftest/index.js for the contract.
import { randomBytes, randomUUID } from "node:crypto";
import { withRole } from "../db.js";
import { sha256Hex } from "../keys.js";
import { ROLE_NAMES } from "../db.js";

const COLS = "(token_hash, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, started_at, last_seen_at, expires_at)";

export default async function checks({ check, c, as, attempt, inRollback }) {
  const sfx = randomUUID().slice(0, 8); const A = `st_auth_a_${sfx}`; const B = `st_auth_b_${sfx}`;
  const setup = async () => { await as(c, "owner", null); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'selftest'),($2,'selftest')", [A, B]); };
  /** Adds a session as lt_auth. seen / started: how long ago. Returns its token. */
  const add = async (tenant, { seen = "0 seconds", started = "0 seconds" } = {}) => {
    const token = randomBytes(32).toString("base64url");
    await as(c, "lt_auth", tenant);
    const { id } = (await c.query(`INSERT INTO lt.auth_sessions ${COLS} VALUES ($1,$2,gen_random_uuid(),'EMP-101','Self-test','underwriter',false,'oidc',now(), now() - $3::interval, now() - $4::interval, now() - $3::interval + interval '8 hours') RETURNING id`,
      [sha256Hex(token), tenant, started, seen])).rows[0];
    return { token, id };
  };
  /** Looks a token up exactly as sign-in does: no tenant, only the hash. */
  const lookup = async (token) => {
    await as(c, "lt_auth", null);
    await c.query("SELECT set_config('lt.session_hash', $1, true)", [token ? sha256Hex(token) : ""]);
    const r = (await c.query("SELECT id, tenant_id FROM lt.auth_sessions")).rows;
    await c.query("SELECT set_config('lt.session_hash', '', true)");
    return r;
  };

  await check("Sign-in: lt_auth logs in without elevated attributes and cannot read lending, ledger or dataset tables", async () => {
    const r = await withRole("auth", async (x) => (await x.query("SELECT current_user AS u, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb FROM pg_roles r WHERE r.rolname = current_user")).rows[0]);
    const extra = (await c.query(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'lt'::regnamespace AND c.relkind = 'r' AND has_any_column_privilege('lt_auth', c.oid, 'SELECT, INSERT, UPDATE')
      AND (c.relname LIKE 'ds\\_%' OR c.relname IN ('ledger_events','ledger_checkpoints','monitoring_data','reviewer_notes','api_keys','connector_jobs','webhook_receipts','ingest_audit'))`)).rows.map((x) => x.relname);
    return { ok: r.u === "lt_auth" && !r.rolsuper && !r.rolbypassrls && !r.rolcreaterole && !r.rolcreatedb && extra.length === 0, detail: `connected as ${r.u}; lending or ledger tables it can reach: ${extra.join(", ") || "none"}` };
  });
  await check("Sessions: only lt_auth can read or change them; the token hash cannot be read back", () => inRollback(c, async () => {
    const got = [];
    for (const role of Object.values(ROLE_NAMES).filter((r) => r !== "lt_auth")) {
      await as(c, role, "crfcu");
      for (const t of ["auth_sessions", "auth_flows"]) if ((await attempt(c, `SELECT 1 FROM lt.${t}`)).ok) got.push(`${role} reads ${t}`);
      if ((await attempt(c, "DELETE FROM lt.auth_sessions")).ok) got.push(`${role} deletes`);
    }
    await as(c, "lt_auth", "crfcu");
    const hash = await attempt(c, "SELECT token_hash FROM lt.auth_sessions");
    return { ok: got.length === 0 && !hash.ok && hash.code === "42501", detail: `other roles: ${got.join(", ") || "no access"}; lt_auth reading token_hash: ${hash.ok ? "allowed" : hash.code}` };
  }));
  await check("Sessions: isolated between tenants; without a token or tenant none are visible", () => inRollback(c, async () => {
    await setup(); const a = await add(A); await add(B);
    await as(c, "lt_auth", A);
    const seen = (await c.query("SELECT DISTINCT tenant_id FROM lt.auth_sessions")).rows.map((r) => r.tenant_id);
    const cross = (await c.query("UPDATE lt.auth_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_admin' WHERE tenant_id = $1", [B])).rowCount;
    const insert = await attempt(c, `INSERT INTO lt.auth_sessions ${COLS} VALUES (repeat('b',64),$1,gen_random_uuid(),'EMP-101','x','underwriter',false,'oidc',now(),now(),now(),now() + interval '1 hour')`, [B]);
    const none = (await lookup(null)).length; const byToken = await lookup(a.token);
    return { ok: seen.join() === A && cross === 0 && !insert.ok && none === 0 && byToken.length === 1 && byToken[0].id === a.id, detail: `tenant A sees only A: ${seen.join() === A}; ending B's sessions changed ${cross}; creating one in B: ${insert.ok ? "allowed" : insert.code}; no token: ${none} visible; own token: ${byToken.length} visible` };
  }));
  await check("Sessions: the token is not stored in clear", () => inRollback(c, async () => {
    await setup(); const a = await add(A); await as(c, "owner", A);
    const row = JSON.stringify((await c.query("SELECT to_jsonb(s) AS j FROM lt.auth_sessions s WHERE id = $1", [a.id])).rows[0].j);
    return { ok: !row.includes(a.token) && row.includes(sha256Hex(a.token)), detail: "the stored row holds the SHA-256 of the token and not the token" };
  }));
  await check("Sessions: expired, idle and revoked sessions are refused by the database, and stay refused", () => inRollback(c, async () => {
    await setup();
    const live = await add(A, { seen: "14 minutes", started: "7 hours" }); const idle = await add(A, { seen: "16 minutes", started: "1 hour" }); const old = await add(A, { seen: "1 minute", started: "8 hours 1 minute" }); const gone = await add(A);
    await as(c, "lt_auth", A);
    await c.query("UPDATE lt.auth_sessions SET revoked_at = now(), revoked_reason = 'signed_out' WHERE id = $1", [gone.id]);
    const undo = await attempt(c, "UPDATE lt.auth_sessions SET revoked_at = NULL, revoked_reason = NULL WHERE id = $1", [gone.id]);
    const role = await attempt(c, "UPDATE lt.auth_sessions SET role = 'system_admin' WHERE id = $1", [live.id]);
    const longer = await attempt(c, "UPDATE lt.auth_sessions SET elevated_until = now() + interval '2 hours' WHERE id = $1", [live.id]);
    const n = []; for (const s of [live, idle, old, gone]) n.push((await lookup(s.token)).length);
    return { ok: n.join() === "1,0,0,0" && !undo.ok && !role.ok && !longer.ok, detail: `found: live ${n[0]}, idle 16 min ${n[1]}, over 8 h ${n[2]}, revoked ${n[3]}; un-revoking: ${undo.ok ? "allowed" : "refused"}; changing role: ${role.ok ? "allowed" : "refused"}; 2-hour elevation: ${longer.ok ? "allowed" : "refused"}` };
  }));
  await check("Sessions: a demo session cannot be created outside the synthetic tenants", () => inRollback(c, async () => {
    await setup(); await as(c, "lt_auth", A);
    const r = await attempt(c, `INSERT INTO lt.auth_sessions ${COLS} VALUES (repeat('c',64),$1,gen_random_uuid(),'EMP-101','x','underwriter',true,'demo',now(),now(),now(),now() + interval '1 hour')`, [A]);
    return { ok: !r.ok && /demo_tenants_only/.test(r.message), detail: r.ok ? "allowed" : r.message };
  }));
  await check("Sign-in attempts: one is found only by its own state, once", () => inRollback(c, async () => {
    await as(c, "lt_auth", null);
    const h = (x) => sha256Hex(x + sfx);
    for (const s of ["one", "two"]) await c.query("INSERT INTO lt.auth_flows (state_hash, browser_hash, nonce_enc, verifier_enc, return_to) VALUES ($1,$2,'v1.x','v1.x','/')", [h(s), h("browser")]);
    const blind = (await c.query("SELECT 1 FROM lt.auth_flows WHERE expires_at > now()")).rowCount;
    await c.query("SELECT set_config('lt.flow_hash', $1, true)", [h("one")]);
    const del = "DELETE FROM lt.auth_flows WHERE expires_at > now()"; const first = (await c.query(del)).rowCount; const second = (await c.query(del)).rowCount;
    return { ok: blind === 0 && first === 1 && second === 0, detail: `visible without a state: ${blind}; used: ${first}; used again: ${second}` };
  }));
  await check("Admin audit: append-only, tenant-scoped, no UPDATE or DELETE for any runtime role", () => inRollback(c, async () => {
    await setup(); const ins = "INSERT INTO lt.admin_audit (tenant_id, actor_id, actor_role, action, outcome) VALUES ($1,'EMP-701','system_admin','selftest.write','allowed')";
    await as(c, "lt_auth", A); await c.query(ins, [A]); const other = await attempt(c, ins, [B]);
    const allowed = [];
    for (const role of Object.values(ROLE_NAMES)) for (const p of ["UPDATE", "DELETE", "TRUNCATE"]) if ((await c.query("SELECT has_table_privilege($1, 'lt.admin_audit', $2) AS y", [role, p])).rows[0].y) allowed.push(`${role} ${p}`);
    await as(c, "owner", A);
    const tries = [await attempt(c, "UPDATE lt.admin_audit SET outcome = 'refused' WHERE tenant_id = $1", [A]), await attempt(c, "DELETE FROM lt.admin_audit WHERE tenant_id = $1", [A]), await attempt(c, "TRUNCATE lt.admin_audit")];
    await as(c, "lt_app", B); const seen = (await c.query("SELECT count(*)::int AS n FROM lt.admin_audit")).rows[0].n;
    return { ok: !other.ok && allowed.length === 0 && tries.every((t) => !t.ok && /append-only/.test(t.message)) && seen === 0, detail: `runtime grants: ${allowed.join(", ") || "none"}; owner update, delete, truncate: ${tries.map((t) => (t.ok ? "allowed" : "rejected")).join(", ")}; writing for another tenant: ${other.ok ? "allowed" : other.code}; another tenant sees ${seen}` };
  }));
}
