// Preview self-test checks for the "signin" track. See server/selftest/index.js for the contract.
import { randomUUID } from "node:crypto";
import { ROLE_NAMES } from "../db.js";

const TABLES = ["signin_attempts", "signin_people", "access_changes", "access_reviews", "access_review_entries", "access_review_decisions", "access_review_completions"];
const HASH = "repeat('a', 32)";

export default async function checks({ check, c, as, attempt, inRollback }) {
  const sfx = randomUUID().slice(0, 8); const A = `st_rev_a_${sfx}`, B = `st_rev_b_${sfx}`;
  const tenants = async () => { await as(c, "owner", null); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'selftest'),($2,'selftest')", [A, B]); };
  const session = (tenant, user, role = "underwriter") => attempt(c, `INSERT INTO lt.auth_sessions (token_hash, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, expires_at)
    VALUES (encode(sha256(gen_random_uuid()::text::bytea), 'hex'), $1, gen_random_uuid(), $2, 'Self-test', $3, false, 'oidc', now(), now() + interval '1 hour')`, [tenant, user, role]);
  const change = (tenant, user, action, by = "SSO-BOSS") => attempt(c, "INSERT INTO lt.access_changes (tenant_id, is_demo, user_id, user_name, role, action, note_enc, by_id, by_name, by_role) VALUES ($1,false,$2,'x','underwriter',$3,'v1.x',$4,'x','system_admin')", [tenant, user, action, by]);
  const review = async (tenant, users) => {
    const { id } = (await c.query("INSERT INTO lt.access_reviews (tenant_id, is_demo, period, role_sources, started_by, started_name, started_role) VALUES ($1,false,'2026-Q4','[]','SSO-BOSS','x','system_admin') RETURNING id", [tenant])).rows[0]; const entries = {};
    for (const u of users) entries[u] = (await c.query("INSERT INTO lt.access_review_entries (tenant_id, review_id, user_id, user_name, role) VALUES ($1,$2,$3,'x','underwriter') RETURNING id", [tenant, id, u])).rows[0].id;
    return { id, entries };
  };
  const decide = (tenant, r, user, by) => attempt(c, "INSERT INTO lt.access_review_decisions (entry_id, tenant_id, review_id, decision, note_enc, by_id, by_name, by_role) VALUES ($1,$2,$3,'confirmed','v1.x',$4,'x','system_admin')", [r.entries[user], tenant, r.id, by]);
  const complete = (tenant, r) => attempt(c, "INSERT INTO lt.access_review_completions (review_id, tenant_id, by_id, by_name, by_role, content_sha256) VALUES ($1,$2,'SSO-BOSS','x','system_admin',repeat('0',64))", [r.id, tenant]);

  await check("Sign-in monitoring: only lt_auth reaches the records, each institution sees its own, and unattributed attempts stay apart", () => inRollback(c, async () => {
    const forced = (await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'lt'::regnamespace AND relname = ANY($1) AND relrowsecurity AND relforcerowsecurity", [TABLES])).rows[0].n;
    await tenants(); const reach = [];
    for (const role of Object.values(ROLE_NAMES).filter((r) => r !== "lt_auth")) { await as(c, role, A); for (const t of TABLES) if ((await attempt(c, `SELECT 1 FROM lt.${t}`)).ok) reach.push(`${role}:${t}`); }
    for (const t of [A, B, null]) { await as(c, "lt_auth", t); await c.query(`INSERT INTO lt.signin_attempts (tenant_id, outcome, reason, method, is_demo, ip_hash, agent_hash) VALUES ($1,'failure','selftest','oidc',false,${HASH},${HASH})`, [t]); }
    await as(c, "lt_auth", A); const seen = (await c.query("SELECT DISTINCT tenant_id FROM lt.signin_attempts")).rows.map((r) => r.tenant_id);
    await as(c, "lt_auth", null); const none = (await c.query("SELECT count(*) FILTER (WHERE tenant_id IS NOT NULL)::int AS n FROM lt.signin_attempts")).rows[0].n;
    await as(c, "lt_auth", A); const cross = await change(B, "SSO-X", "removed");
    return { ok: forced === TABLES.length && !reach.length && seen.join() === A && none === 0 && cross.code === "42501", detail: `forced RLS on ${forced}/${TABLES.length}; other roles: ${reach.join(", ") || "no access"}; A sees only A: ${seen.join() === A}; attributed rows visible without a tenant: ${none}; A changing B's access: ${cross.code ?? "allowed"}` };
  }));
  await check("Access: a removed person cannot get a session until restored, in that institution only", () => inRollback(c, async () => {
    await tenants(); await as(c, "lt_auth", A);
    const before = await session(A, "SSO-LEAVER"); await change(A, "SSO-LEAVER", "removed"); const during = await session(A, "SSO-LEAVER");
    await as(c, "lt_auth", B); const elsewhere = await session(B, "SSO-LEAVER"); await as(c, "lt_auth", A);
    const self = await change(A, "SSO-LEAVER", "restored", "SSO-LEAVER"); await change(A, "SSO-LEAVER", "restored"); const after = await session(A, "SSO-LEAVER");
    return { ok: before.ok && during.code === "LT001" && elsewhere.ok && !self.ok && after.ok, detail: `before: ${before.ok}; while removed: ${during.ok ? "allowed" : during.code}; other institution: ${elsewhere.ok}; restoring oneself: ${self.ok ? "allowed" : "refused"}; after restore: ${after.ok}` };
  }));
  await check("Access review: no self-review, no completion with open entries, one at a time, and nothing changes afterwards", () => inRollback(c, async () => {
    await tenants(); await as(c, "lt_auth", A); await session(A, "SSO-ONE"); await session(A, "SSO-BOSS"); const r = await review(A, ["SSO-ONE", "SSO-BOSS"]);
    const second = await attempt(c, "INSERT INTO lt.access_reviews (tenant_id, is_demo, period, role_sources, started_by, started_name, started_role) VALUES ($1,false,'2026-Q4','[]','x','x','x')", [A]);
    const self = await decide(A, r, "SSO-BOSS", "SSO-BOSS"); await decide(A, r, "SSO-ONE", "SSO-BOSS"); const early = await complete(A, r); await decide(A, r, "SSO-BOSS", "SSO-ONE"); const done = await complete(A, r);
    const late = await attempt(c, "INSERT INTO lt.access_review_entries (tenant_id, review_id, user_id, user_name, role) VALUES ($1,$2,'SSO-LATE','x','underwriter')", [A, r.id]);
    await as(c, "owner", A); const edit = await attempt(c, "UPDATE lt.access_review_decisions SET decision = 'removed' WHERE review_id = $1", [r.id]);
    return { ok: second.code === "LT002" && self.code === "LT005" && early.code === "LT006" && done.ok && late.code === "LT003" && !edit.ok, detail: `second open review: ${second.code ?? "allowed"}; self: ${self.code ?? "allowed"}; early completion: ${early.code ?? "allowed"}; completion: ${done.ok}; entry added later: ${late.code ?? "allowed"}; owner editing a decision: ${edit.ok ? "allowed" : "refused"}` };
  }));
  await check("Access review: a new person or a changed role in mid-review stops completion until it is listed and decided", () => inRollback(c, async () => {
    await tenants(); await as(c, "lt_auth", A); await session(A, "SSO-ONE"); await session(A, "SSO-BOSS"); const r = await review(A, ["SSO-ONE", "SSO-BOSS"]);
    await decide(A, r, "SSO-ONE", "SSO-BOSS"); await decide(A, r, "SSO-BOSS", "SSO-ONE"); await session(A, "SSO-NEW"); await session(A, "SSO-ONE", "external_examiner");
    const stopped = await complete(A, r); const drift = (await c.query("SELECT user_id, change, role FROM lt.access_review_drift($1) ORDER BY 1", [r.id])).rows.map((x) => `${x.user_id} ${x.change} ${x.role}`).join(", ");
    const added = (await c.query("INSERT INTO lt.access_review_entries (tenant_id, review_id, user_id, user_name, role, revision, change) SELECT $2, $1, user_id, user_name, role, revision, change FROM lt.access_review_drift($1) RETURNING id, user_id", [r.id, A])).rows;
    const undecided = await complete(A, r); const now = { id: r.id, entries: Object.fromEntries(added.map((x) => [x.user_id, x.id])) }; const old = await decide(A, r, "SSO-ONE", "SSO-BOSS");
    for (const u of ["SSO-ONE", "SSO-NEW"]) await decide(A, now, u, "SSO-BOSS"); const done = await complete(A, r); const compared = (await c.query("SELECT compared FROM lt.access_review_completions WHERE review_id = $1", [r.id])).rows[0]?.compared;
    return { ok: stopped.code === "LT007" && drift === "SSO-NEW new_person underwriter, SSO-ONE role_changed external_examiner" && undecided.code === "LT006" && old.code === "LT008" && done.ok && compared === true, detail: `completion with changes: ${stopped.code ?? "allowed"} (${drift}); before deciding them: ${undecided.code ?? "allowed"}; deciding on the replaced entry: ${old.code ?? "allowed"}; then: ${done.ok}, compared: ${compared}` };
  }));
  await check("Sign-in monitoring: attempts cannot be edited or deleted outside retention, and demo sign-ins carry no signals", () => inRollback(c, async () => {
    await tenants(); await as(c, "lt_auth", A);
    await c.query(`INSERT INTO lt.signin_attempts (tenant_id, at, outcome, reason, method, is_demo, ip_hash, agent_hash) VALUES ($1, now(), 'failure','selftest','oidc',false,${HASH},${HASH}), ($1, now() - interval '181 days','failure','selftest','oidc',false,${HASH},${HASH})`, [A]);
    const purged = (await c.query("SELECT lt.purge_signin_attempts('selftest') AS n")).rows[0].n;
    const demo = await attempt(c, `INSERT INTO lt.signin_attempts (tenant_id, outcome, reason, method, is_demo, user_id, ip_hash, agent_hash, signals) VALUES ($1,'success','ok','demo',true,'EMP-101',${HASH},${HASH},'{unusual_hour}')`, [A]);
    await as(c, "owner", A); const edit = await attempt(c, "UPDATE lt.signin_attempts SET outcome = 'success'"); const del = await attempt(c, "DELETE FROM lt.signin_attempts");
    return { ok: purged === 1 && !demo.ok && !edit.ok && !del.ok, detail: `purged ${purged} of 2; demo with a signal: ${demo.ok ? "allowed" : "refused"}; owner edit: ${edit.ok ? "allowed" : "refused"}; owner delete: ${del.ok ? "allowed" : "refused"}` };
  }));
}
