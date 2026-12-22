// Preview self-test checks for documents prepared in the background. See server/selftest/index.js for the contract.
import { randomUUID } from "node:crypto";
import { ROLE_NAMES, withRole } from "../db.js";

export default async function checks({ check, c, as, attempt, inRollback }) {
  const sfx = randomUUID().slice(0, 8); const A = `st_doc_a_${sfx}`; const B = `st_doc_b_${sfx}`;
  const setup = async () => { await as(c, "owner", null); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'selftest'),($2,'selftest')", [A, B]); };
  const add = async (tenant, expires = "1 hour", created = "0 seconds") => {
    await as(c, "lt_docs", tenant);
    return (await c.query(`INSERT INTO lt.document_jobs (tenant_id, requested_by, requested_name, requested_role, is_demo, kind, subject, fingerprint, created_at, expires_at)
      VALUES ($1,'EMP-1','Self-test','risk_manager',false,'report','board', encode(sha256(gen_random_uuid()::text::bytea),'hex'), now() - $3::interval, now() - $3::interval + $2::interval) RETURNING id`, [tenant, expires, created])).rows[0].id;
  };
  await check("Documents: lt_docs reaches its three tables and no lending, session or ledger data; no other role reaches them", () => inRollback(c, async () => {
    const u = await withRole("docs", async (x) => (await x.query("SELECT current_user AS u")).rows[0].u);
    const reach = (await c.query("SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'lt'::regnamespace AND c.relkind = 'r' AND has_any_column_privilege('lt_docs', c.oid, 'SELECT, INSERT, UPDATE') ORDER BY 1")).rows.map((r) => r.relname);
    const others = []; for (const role of Object.values(ROLE_NAMES).filter((r) => r !== "lt_docs")) for (const t of ["document_jobs", "document_contents", "document_downloads"]) if ((await c.query("SELECT has_any_column_privilege($1, 'lt.' || $2, 'SELECT, INSERT, UPDATE') AS y", [role, t])).rows[0].y) others.push(`${role} ${t}`);
    const del = (await c.query("SELECT has_table_privilege('lt_docs', 'lt.document_contents', 'DELETE') OR has_table_privilege('lt_docs', 'lt.document_jobs', 'DELETE') AS y")).rows[0].y;
    return { ok: u === "lt_docs" && reach.join() === "document_contents,document_downloads,document_jobs" && !others.length && !del, detail: `${u} reaches ${reach.join(", ")}; other roles: ${others.join(", ") || "none"}; direct delete: ${del}` };
  }));
  await check("Documents: isolated between tenants; a request cannot be rewritten or revived", () => inRollback(c, async () => {
    await setup(); const a = await add(A); await add(B); await as(c, "lt_docs", A);
    const seen = (await c.query("SELECT DISTINCT tenant_id FROM lt.document_jobs")).rows.map((r) => r.tenant_id).join();
    const other = await attempt(c, "INSERT INTO lt.document_contents (job_id, tenant_id, body_enc) VALUES ($1,$2, repeat('x',40)::bytea)", [a, B]);
    const role = await attempt(c, "UPDATE lt.document_jobs SET requested_role = 'compliance_officer' WHERE id = $1", [a]);
    await c.query("UPDATE lt.document_jobs SET status = 'failed', error_code = 'error' WHERE id = $1", [a]);
    const again = await attempt(c, "UPDATE lt.document_jobs SET status = 'processing' WHERE id = $1", [a]);
    return { ok: seen === A && !other.ok && !role.ok && !again.ok, detail: `visible tenants: ${seen === A ? "own only" : seen}; writing to another tenant: ${other.ok ? "allowed" : other.code}; changing the role: ${role.ok ? "allowed" : role.code}; restarting a failed job: ${again.ok ? "allowed" : "refused"}` };
  }));
  await check("Documents: expiry deletes the file, keeps live ones, and cannot be longer than a day", () => inRollback(c, async () => {
    await setup(); const live = await add(A); const old = await add(A, "1 hour", "2 hours"); const long = await attempt(c, "INSERT INTO lt.document_jobs (tenant_id, requested_by, requested_name, requested_role, is_demo, kind, subject, fingerprint, expires_at) VALUES ($1,'E','E','risk_manager',false,'report','board',repeat('a',64), now() + interval '25 hours')", [A]);
    for (const id of [live, old]) await c.query("INSERT INTO lt.document_contents (job_id, tenant_id, body_enc) VALUES ($1,$2, repeat('x',40)::bytea)", [id, A]);
    const n = (await c.query("SELECT lt.expire_documents() AS n")).rows[0].n; const left = (await c.query("SELECT job_id FROM lt.document_contents")).rows.map((r) => r.job_id).join(); const st = (await c.query("SELECT status FROM lt.document_jobs WHERE id = $1", [old])).rows[0].status;
    return { ok: n === 1 && left === live && st === "expired" && !long.ok, detail: `files deleted: ${n}; live file kept: ${left === live}; expired job: ${st}; 25-hour lifetime: ${long.ok ? "allowed" : "refused"}` };
  }));
}
