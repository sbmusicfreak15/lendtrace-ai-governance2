// Preview self-test checks for saved fair-lending regression runs. See server/selftest/index.js for the contract.
// Runs are append-only, so every write here happens inside a rolled-back transaction.
import { makeAnalysis } from "../analysis.js";
import { makeDataset } from "../dataset.js";
import { withTenant } from "../db.js";
import { sha256Hex } from "../keys.js";
import * as domain from "../generated/domain.mjs";

const RECORD = "SELECT * FROM lt.record_analysis_run($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)";
const args = (over = {}) => { const a = { method: "selftest-1", params: '{"a":1}', digest: "0".repeat(64), snapshot: "1".repeat(64), key: "as1", rows: 1, results: '{"b":0.10}', runtime: "selftest", by: "selftest", role: "compliance_officer", source: "demo", design: "exploratory", epoch: 1, seq: 0, action: null, decisions: 0, ...over }; return Object.values(a); };

export default async function checks({ check, c, as, attempt, inRollback }) {
  await check("Analysis runs: tenant-scoped with forced RLS; a tenant cannot read or write another's runs", () => inRollback(c, async () => {
    const [t] = (await c.query("SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE oid = 'lt.analysis_runs'::regclass")).rows;
    await as(c, "lt_app", "crfcu"); const [w] = (await c.query(RECORD, args())).rows;
    const own = (await c.query("SELECT count(*)::int AS n FROM lt.analysis_runs WHERE method_version = 'selftest-1'")).rows[0].n;
    await as(c, "lt_app", "hcb"); const other = (await c.query("SELECT count(*)::int AS n FROM lt.analysis_runs WHERE tenant_id = 'crfcu'")).rows[0].n;
    await as(c, "lt_app", null); const none = (await c.query("SELECT count(*)::int AS n FROM lt.analysis_runs")).rows[0].n; const noTenant = await attempt(c, RECORD, args());
    return { ok: t.on && t.forced && own === 1 && other === 0 && none === 0 && !noTenant.ok && w.out_results_sha256 === sha256Hex('{"b":0.10}'), detail: `RLS enabled=${t.on} forced=${t.forced}; own rows ${own}, visible to the other tenant ${other}, with no tenant ${none}; write with no tenant: ${noTenant.ok ? "allowed" : "refused"}` };
  }));
  await check("Analysis runs: append-only, one write path, no access for the monitoring and ingest roles", () => inRollback(c, async () => {
    await as(c, "lt_app", "crfcu"); await c.query(RECORD, args());
    const out = {}; const no = async (name, sql, p) => { out[name] = await attempt(c, sql, p); };
    await no("app insert", "INSERT INTO lt.analysis_runs SELECT * FROM lt.analysis_runs WHERE false"); await no("app update", "UPDATE lt.analysis_runs SET created_by = 'x'"); await no("app delete", "DELETE FROM lt.analysis_runs");
    await no("invalid JSON", RECORD, args({ results: "{" })); await no("bad digest", RECORD, args({ digest: "x" })); await no("unknown workspace position", RECORD, args({ epoch: 999, seq: 1, action: "JA-00001-E999" })); await no("invented design", RECORD, args({ design: "approved" })); await no("oversized", RECORD, args({ results: JSON.stringify("x".repeat(200_001)) }));
    for (const r of ["lt_fairlending", "lt_ingest"]) { await as(c, r, "crfcu"); await no(r + " read", "SELECT count(*) FROM lt.analysis_runs"); await no(r + " write", RECORD, args()); }
    await as(c, "owner", "crfcu"); await no("owner update", "UPDATE lt.analysis_runs SET created_by = 'x'"); await no("owner delete", "DELETE FROM lt.analysis_runs"); await no("owner truncate", "TRUNCATE lt.analysis_runs");
    const allowed = Object.entries(out).filter(([, r]) => r.ok).map(([k]) => k);
    return { ok: allowed.length === 0, detail: `${Object.keys(out).length} forbidden operations tried; allowed: ${allowed.join(", ") || "none"}` };
  }));
  await check("Analysis runs: a saved run reproduces exactly from the database and holds no loan-level data", () => inRollback(c, async () => {
    // Reads use real lt_app / lt_fairlending logins; saved runs go through the rolled-back connection as lt_app.
    const dataset = makeDataset({ domain, withTenant }); const onC = async (role, tenant, fn) => { await as(c, "lt_" + role, tenant); return fn(c); };
    const h = makeAnalysis({ dataset, withTenant: onC }); const body = Buffer.from(JSON.stringify({ params: { attributes: ["cohort"] } }));
    const ctx = { tenant: "crfcu", role: "compliance_officer", user: "EMP-302", isDemo: true, params: {} };
    const [st, saved] = await h(ctx, { method: "POST", headers: { host: "selftest", origin: "https://selftest", "content-type": "application/json" }, rawBody: body });
    if (st !== 201) return { ok: false, detail: `save returned ${st} ${saved.error}` };
    const id = String(saved.run.runNo); const [, r] = await h({ ...ctx, part: "reproduce", params: { id } }, { method: "GET", headers: {} });
    const [denied] = await h({ ...ctx, role: "underwriter", part: "run", params: { id } }, { method: "GET", headers: {} });
    const text = (await c.query("SELECT params || results AS x FROM lt.analysis_runs WHERE run_no = $1", [saved.run.runNo])).rows[0].x;
    const leak = /(LN|HB|BR)-[A-Z0-9]{4,}/.test(text);
    return { ok: r.status === "reproduced" && denied === 403 && !leak, detail: `${saved.run.rowsSelected} applications, ${saved.run.results.family.tested} comparisons, ${text.length} bytes stored; workspace ${saved.run.workspace.epoch}, action ${saved.run.workspace.seq}; second computation: ${r.status}${r.reasons?.length ? ` (${r.reasons.join(", ")})` : ""}; underwriter: ${denied}; application ids in the record: ${leak ? "yes" : "none"}` };
  }));
}
