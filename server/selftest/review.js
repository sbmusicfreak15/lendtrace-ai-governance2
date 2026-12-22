// Checks added by the independent security review (migration 010).
export default async ({ check, c }) => {
  await check("Functions in schema lt: none executable by PUBLIC; every SECURITY DEFINER function searches pg_temp last", async () => {
    const { rows } = await c.query(`SELECT p.proname, p.prosecdef, p.proconfig,
        EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_exec
      FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = 'lt' AND p.prokind = 'f'`);
    const open = rows.filter((r) => r.public_exec).map((r) => r.proname);
    const unsafe = rows.filter((r) => r.prosecdef && !(r.proconfig ?? []).some((x) => /^search_path=.+, pg_temp$/.test(x))).map((r) => r.proname);
    return { ok: rows.length > 0 && !open.length && !unsafe.length, detail: `${rows.length} functions; executable by PUBLIC: ${open.join(", ") || "none"}; unsafe search_path: ${unsafe.join(", ") || "none"}` };
  });
  await check("Runtime roles cannot create temporary objects", async () => {
    const { rows } = await c.query("SELECT r, has_database_privilege(r, current_database(), 'TEMP') AS temp FROM unnest(ARRAY['lt_app','lt_ingest','lt_fairlending']) AS r");
    return { ok: rows.every((r) => !r.temp), detail: rows.map((r) => `${r.r}: ${r.temp ? "TEMP" : "no TEMP"}`).join(", ") };
  });
};
