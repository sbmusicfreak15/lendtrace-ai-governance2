// Preview self-test checks for strong MFA and passkeys (009_mfa.sql). See server/selftest/index.js for the contract.
import { randomBytes, randomUUID } from "node:crypto";
import { ROLE_NAMES } from "../db.js";
import { sha256Hex } from "../keys.js";
import { needsStrongMfa } from "../mfa.js";
import * as domain from "../generated/domain.mjs";

const TABLES = ["passkey_users", "passkey_credentials", "passkey_invitations", "webauthn_challenges", "passkey_throttle"];

export default async function checks({ check, c, as, attempt, inRollback }) {
  const sfx = randomUUID().slice(0, 8); const A = `st_mfa_a_${sfx}`; const B = `st_mfa_b_${sfx}`;
  const setup = async () => { await as(c, "owner", null); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'selftest'),($2,'selftest')", [A, B]); };
  const token = () => randomBytes(32).toString("base64url");
  /** A person with one passkey and one open invitation, written as lt_auth. */
  const person = async (tenant) => {
    await as(c, "lt_auth", tenant);
    const user = "PK-" + randomBytes(10).toString("hex").toUpperCase(); const cred = token(); const invite = token();
    await c.query("INSERT INTO lt.passkey_users (user_id, tenant_id, user_name, role, user_handle, created_by) VALUES ($1,$2,'Self-test','underwriter',$3,'selftest')", [user, tenant, token()]);
    const { id } = (await c.query("INSERT INTO lt.passkey_credentials (tenant_id, user_id, credential_id, public_key, device_type, backed_up, label) VALUES ($1,$2,$3,'\\x00','singleDevice',false,'Self-test') RETURNING id", [tenant, user, cred])).rows[0];
    const inv = (await c.query("INSERT INTO lt.passkey_invitations (tenant_id, user_id, token_hash, kind, created_by) VALUES ($1,$2,$3,'recovery','selftest') RETURNING id", [tenant, user, sha256Hex(invite)])).rows[0].id;
    return { user, cred, id, invite, inv };
  };
  /** Rows visible to lt_auth before the tenant is known, with one lookup setting. */
  const blind = async (table, setting, value) => {
    await as(c, "lt_auth", null); await c.query("SELECT set_config($1, $2, true)", [setting, value]);
    const n = (await c.query(`SELECT count(*)::int AS n FROM lt.${table}`)).rows[0].n; await c.query("SELECT set_config($1, '', true)", [setting]); return n;
  };

  await check("Strong MFA: the database and the application list the same privileged roles", async () => {
    const db = (await c.query("SELECT lt.strong_mfa_roles() AS r")).rows[0].r.sort().join(); const app = domain.ROLES.map((r) => r.id).filter(needsStrongMfa).sort().join();
    return { ok: db === app, detail: `database: ${db}; application: ${app}` };
  });
  await check("Strong MFA: a privileged session without proof is refused, and proof cannot be added later", () => inRollback(c, async () => {
    await setup(); await as(c, "lt_auth", A);
    const add = (role, strong, method = "oidc") => attempt(c, `INSERT INTO lt.auth_sessions (token_hash, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, expires_at, strong_mfa) VALUES ($1,$2,gen_random_uuid(),'EMP-701','x',$3,false,$4,now(),now() + interval '1 hour',$5)`, [sha256Hex(token()), A, role, method, strong]);
    const refused = []; for (const r of domain.ROLES.filter((x) => needsStrongMfa(x.id))) refused.push(!(await add(r.id, false)).ok);
    const good = await add("system_admin", true); const plain = await add("underwriter", false); const weakKey = await add("underwriter", false, "passkey");
    const later = await attempt(c, "UPDATE lt.auth_sessions SET strong_mfa = true");
    return { ok: refused.every(Boolean) && good.ok && plain.ok && !weakKey.ok && !later.ok, detail: `refused without proof: ${refused.filter(Boolean).length}/${refused.length}; with proof: ${good.ok}; underwriter: ${plain.ok}; adding proof later: ${later.ok ? "allowed" : later.code}` };
  }));
  await check("Passkeys: forced row-level security, and no access for any role but lt_auth", () => inRollback(c, async () => {
    const rls = (await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'lt'::regnamespace AND relname = ANY($1) AND relrowsecurity AND relforcerowsecurity", [TABLES])).rows[0].n;
    const got = []; for (const role of Object.values(ROLE_NAMES).filter((r) => r !== "lt_auth")) { await as(c, role, "crfcu"); for (const t of TABLES) if ((await attempt(c, `SELECT 1 FROM lt.${t}`)).ok) got.push(`${role} reads ${t}`); }
    await as(c, "lt_auth", "crfcu"); const hash = await attempt(c, "SELECT token_hash FROM lt.passkey_invitations"); const del = []; for (const t of TABLES.slice(0, 3)) if ((await attempt(c, `DELETE FROM lt.${t}`)).ok) del.push(t);
    return { ok: rls === TABLES.length && got.length === 0 && !hash.ok && del.length === 0, detail: `forced RLS on ${rls}/${TABLES.length}; other roles: ${got.join(", ") || "no access"}; reading invitation hashes: ${hash.ok ? "allowed" : hash.code}; deletable: ${del.join(", ") || "none"}` };
  }));
  await check("Passkeys: isolated between tenants; before sign-in only the presented passkey or invitation is visible", () => inRollback(c, async () => {
    await setup(); const a = await person(A); const b = await person(B);
    await as(c, "lt_auth", A); const other = (await c.query("SELECT (SELECT count(*) FROM lt.passkey_users WHERE tenant_id = $1) + (SELECT count(*) FROM lt.passkey_credentials WHERE tenant_id = $1) + (SELECT count(*) FROM lt.passkey_invitations WHERE tenant_id = $1) AS n", [B])).rows[0].n;
    const cross = await attempt(c, "INSERT INTO lt.passkey_credentials (tenant_id, user_id, credential_id, public_key, device_type, backed_up, label) VALUES ($1,$2,$3,'\\x00','singleDevice',false,'x')", [A, b.user, token()]);
    const seen = [await blind("passkey_credentials", "lt.credential_id", a.cred), await blind("passkey_credentials", "lt.credential_id", ""), await blind("passkey_invitations", "lt.invitation_hash", sha256Hex(b.invite)), await blind("passkey_invitations", "lt.invitation_hash", ""), await blind("passkey_users", "lt.credential_id", a.cred)];
    return { ok: Number(other) === 0 && !cross.ok && seen.join() === "1,0,1,0,0", detail: `tenant A sees ${other} of B's rows; a passkey for B's person in A: ${cross.ok ? "allowed" : cross.code}; visible by passkey, none, invitation, none, people: ${seen.join(", ")}` };
  }));
  await check("Passkeys: a removed passkey and a used invitation stay that way; keys and roles cannot be changed", () => inRollback(c, async () => {
    await setup(); const p = await person(A); await as(c, "lt_auth", A);
    const long = await attempt(c, "INSERT INTO lt.passkey_invitations (tenant_id, user_id, token_hash, kind, created_by, expires_at) VALUES ($1,$2,$3,'first','x', now() + interval '2 hours')", [A, p.user, sha256Hex(token())]);
    const second = await attempt(c, "INSERT INTO lt.passkey_invitations (tenant_id, user_id, token_hash, kind, created_by) VALUES ($1,$2,$3,'first','x')", [A, p.user, sha256Hex(token())]);
    await c.query("UPDATE lt.passkey_invitations SET used_at = now() WHERE id = $1", [p.inv]); await c.query("UPDATE lt.passkey_credentials SET removed_at = now(), removed_reason = 'removed_by_user' WHERE id = $1", [p.id]);
    const undo = [await attempt(c, "UPDATE lt.passkey_invitations SET used_at = NULL WHERE id = $1", [p.inv]), await attempt(c, "UPDATE lt.passkey_credentials SET removed_at = NULL, removed_reason = NULL WHERE id = $1", [p.id]), 
      await attempt(c, "UPDATE lt.passkey_credentials SET public_key = '\\x01'"), await attempt(c, "UPDATE lt.passkey_users SET role = 'system_admin'"), await attempt(c, "UPDATE lt.passkey_invitations SET expires_at = now() + interval '1 day'")];
    const gone = [await blind("passkey_credentials", "lt.credential_id", p.cred), await blind("passkey_invitations", "lt.invitation_hash", sha256Hex(p.invite))];
    return { ok: !long.ok && !second.ok && undo.every((u) => !u.ok) && gone.join() === "0,0", detail: `2-hour invitation: ${long.ok ? "allowed" : "refused"}; second open invitation: ${second.ok ? "allowed" : "refused"}; undo or edit refused: ${undo.filter((u) => !u.ok).length}/${undo.length}; still found by passkey, invitation: ${gone.join(", ")}` };
  }));
  await check("Passkeys: a privileged invitation works only after a second person confirms it, for an hour", () => inRollback(c, async () => {
    await setup(); const p = await person(A); await as(c, "lt_auth", A); const boss = "PK-" + randomBytes(10).toString("hex").toUpperCase();
    await c.query("INSERT INTO lt.passkey_users (user_id, tenant_id, user_name, role, user_handle, created_by) VALUES ($1,$2,'Self-test','system_admin',$3,'selftest')", [boss, A, token()]);
    // needs_confirmation = false is sent on purpose: the database decides.
    const { id, needs_confirmation: needs } = (await c.query("INSERT INTO lt.passkey_invitations (tenant_id, user_id, token_hash, kind, created_by, needs_confirmation) VALUES ($1,$2,$3,'first','selftest',false) RETURNING id, needs_confirmation", [A, boss, sha256Hex(token())])).rows[0];
    const confirm = (by) => attempt(c, "UPDATE lt.passkey_invitations SET confirmed_at = now(), confirmed_by = $2, expires_at = now() + interval '60 minutes' WHERE id = $1", [id, by]); const use = () => attempt(c, "UPDATE lt.passkey_invitations SET used_at = now() WHERE id = $1", [id]);
    const early = await use(); const self = await confirm("selftest"); const invitee = await confirm(boss); const other = await confirm(p.user); const longer = await attempt(c, "UPDATE lt.passkey_invitations SET expires_at = now() + interval '61 minutes' WHERE id = $1", [id]); const used = await use();
    return { ok: needs === true && !early.ok && !self.ok && !invitee.ok && other.ok && !longer.ok && used.ok, detail: `needs confirmation: ${needs}; used before: ${early.ok ? "allowed" : "refused"}; confirmed by the inviter: ${self.ok ? "allowed" : "refused"}, by the invited person: ${invitee.ok ? "allowed" : "refused"}, by another: ${other.ok}; extended: ${longer.ok ? "allowed" : "refused"}; used after: ${used.ok}` };
  }));
  await check("Passkeys: a person whose access was removed gets no session, passkey or invitation", () => inRollback(c, async () => {
    await setup(); const p = await person(A); await as(c, "lt_auth", A); await c.query("UPDATE lt.passkey_invitations SET cancelled_at = now() WHERE id = $1", [p.inv]);
    await c.query("INSERT INTO lt.access_changes (tenant_id, is_demo, user_id, user_name, role, action, note_enc, by_id, by_name, by_role) VALUES ($1,false,$2,'x','underwriter','removed','v1.x','selftest','x','system_admin')", [A, p.user]);
    const tries = [await attempt(c, "INSERT INTO lt.auth_sessions (token_hash, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, expires_at, strong_mfa) VALUES ($1,$2,gen_random_uuid(),$3,'x','underwriter',false,'passkey',now(),now() + interval '1 hour',true)", [sha256Hex(token()), A, p.user]),
      await attempt(c, "INSERT INTO lt.passkey_credentials (tenant_id, user_id, credential_id, public_key, device_type, backed_up, label) VALUES ($1,$2,$3,'\\x00','singleDevice',false,'x')", [A, p.user, token()]), await attempt(c, "INSERT INTO lt.passkey_invitations (tenant_id, user_id, token_hash, kind, created_by) VALUES ($1,$2,$3,'recovery','selftest')", [A, p.user, sha256Hex(token())])];
    return { ok: tries.every((x) => !x.ok && x.code === "LT001"), detail: `session, passkey, invitation: ${tries.map((x) => (x.ok ? "allowed" : x.code)).join(", ")}` };
  }));
  await check("Passkeys: a challenge is found only by its own value and used once", () => inRollback(c, async () => {
    await as(c, "lt_auth", null); const h = [token(), token()].map(sha256Hex);
    for (const x of h) await c.query("INSERT INTO lt.webauthn_challenges (challenge_hash, browser_hash, purpose) VALUES ($1,$2,'signin')", [x, sha256Hex("browser")]);
    const live = "FROM lt.webauthn_challenges WHERE expires_at > now()"; const none = (await c.query(`SELECT 1 ${live}`)).rowCount; await c.query("SELECT set_config('lt.challenge_hash', $1, true)", [h[0]]);
    const first = (await c.query(`DELETE ${live}`)).rowCount; const again = (await c.query(`DELETE ${live}`)).rowCount;
    return { ok: none === 0 && first === 1 && again === 0, detail: `visible without its value: ${none}; used: ${first}; used again: ${again}` };
  }));
}
