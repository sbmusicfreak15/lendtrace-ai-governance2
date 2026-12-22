// Checks added by the independent security reviews (migrations 010 and 016).
import { randomUUID } from "node:crypto";
export default async ({ check, c, as, attempt, inRollback }) => {
  await check("Functions in schema lt: none executable by PUBLIC; every SECURITY DEFINER function searches pg_temp last", async () => {
    const { rows } = await c.query(`SELECT p.proname, p.prosecdef, p.proconfig,
        EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_exec
      FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = 'lt' AND p.prokind = 'f'`);
    const open = rows.filter((r) => r.public_exec).map((r) => r.proname);
    const unsafe = rows.filter((r) => r.prosecdef && !(r.proconfig ?? []).some((x) => /^search_path=.+, pg_temp$/.test(x))).map((r) => r.proname);
    return { ok: rows.length > 0 && !open.length && !unsafe.length, detail: `${rows.length} functions; executable by PUBLIC: ${open.join(", ") || "none"}; unsafe search_path: ${unsafe.join(", ") || "none"}` };
  });
  await check("Runtime roles cannot create temporary objects", async () => {
    const { rows } = await c.query("SELECT rolname AS r, has_database_privilege(oid, current_database(), 'TEMP') AS temp FROM pg_roles WHERE rolname LIKE 'lt\\_%' ORDER BY 1");
    return { ok: rows.length >= 5 && rows.every((r) => !r.temp), detail: rows.map((r) => `${r.r}: ${r.temp ? "TEMP" : "no TEMP"}`).join(", ") };
  });
  await check("Event hash version 2 covers recorded_at; verification in ranges agrees with the whole chain", () => inRollback(c, async () => {
    const T = `st_h_${randomUUID().slice(0, 8)}`; await as(c, "owner", null); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'selftest')", [T]);
    await as(c, "lt_ingest", T); for (let i = 1; i <= 4; i++) await c.query("SELECT * FROM lt.append_event($1, 'human_review', now(), 'selftest', NULL, '{}')", ["h" + i]);
    await as(c, "lt_app", T);
    const one = async (sql, p = []) => (await c.query(sql, p)).rows[0]; const full = await one("SELECT * FROM lt.verify_chain()");
    const a = await one("SELECT * FROM lt.verify_range(0, repeat('0', 64), 4, 3)"); const b = await one("SELECT * FROM lt.verify_range($1, $2, 4, 3)", [a.last_seq, a.last_hash]);
    const v = (await one("SELECT min(hash_version) AS v FROM lt.ledger_events")).v;
    await as(c, "owner", T); await c.query("ALTER TABLE lt.ledger_events DISABLE TRIGGER ledger_no_mutation"); await c.query("UPDATE lt.ledger_events SET recorded_at = recorded_at - interval '1 hour' WHERE tenant_id = $1 AND seq = 2", [T]);
    await as(c, "lt_app", T); const moved = await one("SELECT * FROM lt.verify_chain()");
    return { ok: v === 2 && full.ok && a.ok && b.ok && b.last_hash === full.head_hash && !moved.ok && Number(moved.first_bad_seq) === 2, detail: `version ${v}; chain ok ${full.ok}; ranges end at the same hash ${b.last_hash === full.head_hash}; changed recording time found at ${moved.first_bad_seq}` };
  }));
  await check("Audit rows without an institution: purged after their period through one function, never readable by lt_app", () => inRollback(c, async () => {
    const tag = "selftest-" + randomUUID().slice(0, 8); await as(c, "owner", null);
    await c.query("INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, actor, at) VALUES (NULL, 'api', 'rejected', 'x', $1, now() - interval '9 years'), (NULL, 'api', 'rejected', 'x', $1, now())", [tag]);
    await as(c, "lt_app", null); const seen = (await c.query("SELECT count(*)::int AS n FROM lt.ingest_audit")).rows[0].n; const direct = await attempt(c, "DELETE FROM lt.ingest_audit");
    const purged = (await c.query("SELECT lt.purge_unassigned_audit('selftest') AS n")).rows[0].n;
    return { ok: seen === 0 && !direct.ok && purged >= 1, detail: `readable: ${seen}; direct delete: ${direct.ok ? "allowed" : "refused"}; purged: ${purged}` };
  }));
};
