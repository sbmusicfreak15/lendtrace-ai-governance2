// Preview self-test checks for the "publicApi" track. See server/selftest/index.js for the contract.
// Database checks roll back. The last check uses real logins: it commits one synthetic event to the demo tenant's ledger
// (like the connector's end-to-end check) and removes the API keys and idempotency records it created.
import { randomBytes, randomUUID } from "node:crypto";
import { withRole } from "../db.js";
import { sha256Hex } from "../keys.js";
import { createKey, revokeKey, rotateKey } from "../apiKeysAdmin.js";
import { createHandler } from "../publicApi.js";

async function call(method, url, { key, body, headers = {} } = {}) {
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.text = b; } };
  await createHandler()({ method, url, headers: { "x-real-ip": "selftest", ...(key ? { authorization: "Bearer " + key } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers }, rawBody: Buffer.from(body ? JSON.stringify(body) : "") }, res);
  return { status: res.statusCode, headers: res.headers, text: res.text, body: JSON.parse(res.text) };
}

export default async function checks({ check, c, as, attempt, inRollback }) {
  const sfx = randomUUID().slice(0, 8); const A = `st_pa_${sfx}`, B = `st_pb_${sfx}`;
  const tenants = async () => { await as(c, "owner", null); await c.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'selftest A'),($2,'selftest B')", [A, B]); };
  const one = async (sql, p) => (await c.query(sql, p)).rows[0];
  const prefix = () => randomBytes(6).toString("hex");

  await check("Public API: no function in schema lt can be executed by PUBLIC", async () => {
    const r = (await c.query("SELECT p.proname FROM pg_proc p WHERE p.pronamespace = 'lt'::regnamespace AND EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')")).rows.map((x) => x.proname);
    return { ok: r.length === 0, detail: `executable by PUBLIC: ${r.join(", ") || "none"}` };
  });
  await check("Public API: role lt_keys logs in, has no elevated attributes and can only administer keys", async () => {
    const r = await withRole("keys", async (x) => (await x.query("SELECT current_user AS u, r.rolsuper, r.rolbypassrls, r.rolcreaterole FROM pg_roles r WHERE r.rolname = current_user")).rows[0]);
    const readable = (await c.query("SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'lt'::regnamespace AND c.relkind IN ('r','v') AND (has_table_privilege('lt_keys', c.oid, 'SELECT, UPDATE, DELETE') OR (c.relname <> 'admin_audit' AND has_table_privilege('lt_keys', c.oid, 'INSERT')))")).rows;
    const others = (await one("SELECT count(*)::int AS n FROM unnest(ARRAY['lt_app','lt_ingest','lt_fairlending']) r WHERE has_function_privilege(r, 'lt.keys_list()', 'EXECUTE')")).n;
    return { ok: r.u === "lt_keys" && !r.rolsuper && !r.rolbypassrls && !r.rolcreaterole && readable.length === 0 && others === 0, detail: `${r.u}: tables it can use, apart from adding admin audit entries: ${readable.length}; other runtime roles that can administer keys: ${others}` };
  });
  await check("Public API: rotation overlaps, a retired key reads as revoked, and another tenant cannot rotate or revoke", () => inRollback(c, async () => {
    await tenants(); await as(c, "lt_keys", A);
    const p = [prefix(), prefix(), prefix()]; const h = sha256Hex("x");
    const k = await one("SELECT * FROM lt.keys_create($1,$2,'reader','selftest',NULL,NULL,'selftest')", [p[0], h]);
    await as(c, "lt_keys", B);
    const crossRotate = await one("SELECT outcome FROM lt.keys_rotate($1,$2,$3,60,'selftest')", [k.out_key_id, prefix(), h]); const crossRevoke = await one("SELECT lt.keys_revoke($1,'selftest') AS o", [k.out_key_id]); const seen = (await c.query("SELECT * FROM lt.keys_list()")).rows.length;
    await as(c, "lt_keys", A);
    const n = await one("SELECT * FROM lt.keys_rotate($1,$2,$3,3600,'selftest')", [k.out_key_id, p[1], h]);
    const revoked = async (x) => { await as(c, "lt_ingest", null); return (await one("SELECT revoked FROM lt.auth_api_key($1)", [x])).revoked; };
    const during = [await revoked(p[0]), await revoked(p[1])];
    await as(c, "lt_keys", A); await c.query("SELECT * FROM lt.keys_rotate($1,$2,$3,0,'selftest')", [n.out_key_id, p[2], h]);
    const after = [await revoked(p[1]), await revoked(p[2])];
    return { ok: crossRotate.outcome === "not_found" && crossRevoke.o === "not_found" && seen === 0 && during.join() === "false,false" && after.join() === "true,false", detail: `other tenant: rotate ${crossRotate.outcome}, revoke ${crossRevoke.o}, keys visible ${seen}; during overlap both work: ${during.every((x) => !x)}; after a zero overlap old revoked=${after[0]}, new revoked=${after[1]}` };
  }));
  await check("Public API: idempotency records are tenant-scoped, expire, and are readable only through their functions", () => inRollback(c, async () => {
    await tenants(); const fam = randomUUID(); const h = sha256Hex("key");
    await as(c, "lt_ingest", A); await c.query("SELECT lt.idempotency_complete($1,$2,$2,202,'{}',60)", [fam, h]);
    const found = async () => (await c.query("SELECT * FROM lt.idempotency_begin($1,$2)", [fam, h])).rows.length;
    const own = await found(); const direct = await attempt(c, "SELECT * FROM lt.idempotency_records");
    await as(c, "lt_ingest", B); const other = await found();
    await as(c, "owner", A); await c.query("UPDATE lt.idempotency_records SET expires_at = now() - interval '1 second' WHERE tenant_id = $1", [A]);
    await as(c, "lt_ingest", A); const expired = await found(); await as(c, "lt_app", A); const purged = (await one("SELECT lt.purge_idempotency() AS n")).n;
    const f = await one("SELECT relrowsecurity AND relforcerowsecurity AS on FROM pg_class WHERE oid = 'lt.idempotency_records'::regclass");
    return { ok: own === 1 && other === 0 && expired === 0 && purged === 1 && !direct.ok && f.on, detail: `own tenant ${own}, other tenant ${other}, after expiry ${expired}, purged ${purged}; direct read: ${direct.ok ? "allowed" : direct.code}; RLS forced: ${f.on}` };
  }));
  await check("Public API end to end: parallel retries write once; roles and other tenants are refused; the chain verifies", async () => {
    const admin = (tenant) => ({ tenant, role: "system_admin", user: "selftest" }); const made = [];
    const mk = async (tenant, role) => { const k = await createKey(admin(tenant), { role, label: "selftest " + sfx }); made.push([tenant, k.key.keyId]); return k; };
    try {
      const writer = await mk("crfcu", "integration"), reader = await mk("crfcu", "reader"), stranger = await mk("hcb", "reader");
      const body = { events: [{ eventId: "SELFTEST-" + sfx, eventType: "human_review", occurredAt: new Date(Date.now() - 1000).toISOString(), sourceSystem: "LendTrace self-test", sourceRecordId: sfx, actor: "selftest", actorRole: "system", department: "Self-test", loanId: "ST-" + sfx }] };
      const headers = { "idempotency-key": sfx };
      const rs = await Promise.all(Array.from({ length: 5 }, () => call("POST", "/v1/events", { key: writer.secret, body, headers })));
      const id = encodeURIComponent(rs[0].body.results?.accepted[0].id ?? "none");
      const s = async (...a) => (await call(...a)).status;
      const changed = await s("POST", "/v1/events", { key: writer.secret, headers, body: { events: [{ ...body.events[0], actor: "other" }] } });
      const got = await s("GET", "/v1/events/" + id, { key: reader.secret }); const cross = await s("GET", "/v1/events/" + id, { key: stranger.secret }); const role = await s("GET", "/v1/events/" + id, { key: writer.secret });
      const v = (await call("GET", "/v1/chain/verification", { key: reader.secret })).body.verification;
      const rot = await rotateKey(admin("crfcu"), reader.key.keyId, { overlapSeconds: 0 }); made.push(["crfcu", rot.key.keyId]);
      const old = await s("GET", "/v1/key", { key: reader.secret }), fresh = await s("GET", "/v1/key", { key: rot.secret });
      await revokeKey(admin("crfcu"), rot.key.keyId); const gone = await s("GET", "/v1/key", { key: rot.secret });
      const same = new Set(rs.map((r) => r.text)).size; const once = rs.filter((r) => r.headers["idempotency-replayed"] === "false").length;
      const ok = rs.every((r) => r.status === 202) && same === 1 && once === 1 && [changed, got, cross, role, old, fresh, gone].join() === "409,200,404,403,401,200,401" && v?.ok === true;
      return { ok, detail: `5 parallel sends: ${once} write, ${same} distinct response; changed body ${changed}; reader ${got}; other tenant ${cross}; wrong role ${role}; rotated-out key ${old}, successor ${fresh}, revoked ${gone}; chain ok ${v?.ok}` };
    } finally {
      const ids = made.map(([, id]) => id);
      await c.query("BEGIN");
      const fams = (await c.query("SELECT DISTINCT family_id FROM lt.api_keys WHERE id = ANY($1)", [ids])).rows.map((r) => r.family_id);
      await as(c, "owner", "crfcu"); await c.query("DELETE FROM lt.idempotency_records WHERE tenant_id = 'crfcu' AND key_family = ANY($1)", [fams]);
      await c.query("DELETE FROM lt.api_keys WHERE family_id = ANY($1)", [fams]); await c.query("COMMIT");
    }
  });
}
