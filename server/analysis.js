// Fair-lending regression runs: create, list, read and reproduce. Called by api/data.js (op=analysis).
//   GET  part=list                 saved runs, newest first
//   GET  part=run&id=<run_no>      one run with its results
//   GET  part=reproduce&id=<run_no> recomputes the run from the stored parameters and compares (stores nothing)
//   POST { params }                computes and saves a run. Empty params mean the standard set.
// api/data.js has checked the request's origin (requireSameOrigin) and read the session; the person, role and institution
// come from that session. A run records the workspace position it was computed at (epoch and last recorded action), because
// recorded actions change decisions; reproducing it rebuilds the records as they stood at that position.
// Access: viewing needs the aggregate fair-lending permission, creating needs manage_fairness (src/data/stats/access.ts).
// Loan facts are read as lt_app and monitoring data as lt_fairlending, both through server/dataset.js. Runs are written
// as lt_app through lt.record_analysis_run only. A run stores aggregates; no loan-level value leaves this module.
import { createHmac } from "node:crypto";
import { withTenant as realWithTenant } from "./db.js";
import { HttpError, clientIp, readRawBody, requireJsonContentType, strictJsonParse } from "./http.js";
import { deriveKey, sha256Hex } from "./keys.js";
import { log } from "./log.js";
import * as domain from "./generated/domain.mjs";

const MAX_BODY = 8 * 1024;
export const SAVES_PER_DAY = 40; // per address: saved runs are evidence and can never be deleted
export const SNAPSHOT_KEY_ID = "as1";
const RUNTIME = `node ${process.versions.node}, v8 ${process.versions.v8}`.slice(0, 80);

/**
 * Fingerprint of the data a run used: the seeded dataset's digest plus every selected row, group membership included.
 * Keyed (HMAC), because a plain hash of a small selection would let a reader who knows the loan facts test guesses
 * about an applicant's group until the hash matches.
 */
export function snapshotOf(datasetDigest, rows) {
  const mac = createHmac("sha256", deriveKey("analysis-snapshot:" + SNAPSHOT_KEY_ID));
  mac.update(domain.canonical({ datasetDigest, fields: domain.ROW_FIELDS, rows: rows.length }) + "\n");
  for (const r of rows) mac.update(domain.canonical(domain.rowValues(r)) + "\n");
  return mac.digest("hex");
}

/** Runs the models on one state of the records. */
async function computeOn(dataset, tenant, params, digest, state, mon) {
  const rows = domain.selectRows(state.loans.map((l) => domain.toRow(l, mon.get(l.id))), params);
  if ((await dataset.meta(tenant)).digest !== digest) return null; // reseeded while reading
  const results = domain.canonical(domain.runAnalysis(rows, params));
  return { datasetDigest: digest, snapshotHash: snapshotOf(digest, rows), rowsSelected: rows.length, results, resultsHash: sha256Hex(results), methodVersion: domain.METHOD_VERSION };
}

/** Where the workspace stands: its epoch, the last recorded action, and how many applications actions have changed. */
export function positionOf(entry) {
  const s = entry.state, base = entry.base ?? s; const last = s.journal?.at(-1);
  return { epoch: entry.epoch || 1, seq: entry.seq ?? 0, action: entry.seq ? last?.id ?? null : null, decisions: s === base ? 0 : s.loans.filter((l) => base.loanById.get(l.id) !== l).length };
}

/** Runs the models on the records as they stand now. Refuses to mix two versions of the dataset. */
export async function compute(dataset, tenant, params) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const entry = await dataset.state(tenant); const out = await computeOn(dataset, tenant, params, entry.digest, entry.state, await dataset.monitoring(tenant));
    if (out) return { ...out, workspace: positionOf(entry) };
  }
  throw new HttpError(409, "dataset_changed", "The dataset changed while the analysis was running. Try again.");
}

const COLS = "run_no, method_version, params, params_sha256, dataset_digest, snapshot_hash, snapshot_key_id, rows_selected, results, results_sha256, runtime, created_by, created_role, identity_source, created_at, design, workspace_epoch, workspace_seq, workspace_action, workspace_decisions";
const header = (r) => ({
  runNo: r.run_no, methodVersion: r.method_version, params: JSON.parse(r.params), paramsHash: r.params_sha256, datasetDigest: r.dataset_digest, snapshotHash: r.snapshot_hash,
  rowsSelected: r.rows_selected, resultsHash: r.results_sha256, runtime: r.runtime, createdBy: r.created_by, createdRole: r.created_role, identitySource: r.identity_source, createdAt: r.created_at,
  design: r.design, workspace: { epoch: r.workspace_epoch, seq: r.workspace_seq, action: r.workspace_action, decisions: r.workspace_decisions },
});
const summary = (r) => { const x = JSON.parse(r.results); return { ...header(r), family: x.family, differences: x.models.reduce((s, m) => s + m.comparisons.filter((c) => c.signal === "difference").length, 0) }; };

/** Leaf-by-leaf comparison of two result documents: how many values differ and by how much at most. */
export function compareResults(a, b) {
  let differing = 0, maxRelative = 0; const paths = [];
  const walk = (x, y, path) => {
    if (x && y && typeof x === "object" && typeof y === "object") { for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], path ? `${path}.${k}` : k); return; }
    if (Object.is(x, y)) return;
    differing++; if (paths.length < 10) paths.push(path);
    if (typeof x === "number" && typeof y === "number") maxRelative = Math.max(maxRelative, Math.abs(x - y) / Math.max(Math.abs(x), Math.abs(y)));
    else maxRelative = Infinity;
  };
  walk(a, b, ""); return { differing, maxRelative: Number.isFinite(maxRelative) ? maxRelative : null, paths };
}

export function makeAnalysis({ dataset, withTenant = realWithTenant, limiter }) {
  const read = (tenant, sql, params = []) => withTenant("app", tenant, async (c) => (await c.query(sql, params)).rows);
  async function load(tenant, id) {
    if (!/^[1-9]\d{0,8}$/.test(String(id ?? ""))) throw new HttpError(400, "invalid_run", "id must be a run number");
    const [r] = await read(tenant, `SELECT ${COLS} FROM lt.analysis_runs WHERE run_no = $1`, [Number(id)]);
    if (!r) throw new HttpError(404, "not_found", "No such run");
    return r;
  }
  const throttle = async (req) => { if (limiter && !(await limiter("analysis:" + clientIp(req), 30, 300))) throw new HttpError(429, "rate_limited", "Too many analyses in a short time. Wait a few minutes."); };

  /**
   * Which runs a role without loan-level monitoring data may read the results of. Rounding is not enough: from two runs one
   * decision apart, the estimate that moved still names the applicant's group. So the rules of the Fair Lending page apply:
   * decisions as last loaded, and only selections from the fixed safe tables. Returns run header => reason or null.
   */
  async function withheldFor(tenant, role) {
    if (domain.accessFor(role).prot) return () => null;
    const entry = await dataset.state(tenant); const base = domain.withMonitoring(entry.base ?? entry.state, await dataset.monitoring(tenant)); const known = new Map();
    const unsafe = (f, attr) => { const k = JSON.stringify([attr, f]); if (!known.has(k)) known.set(k, domain.aggregateSelectionIssue(base, { product: f.product ?? undefined, branch: f.branch ?? undefined, from: f.from ?? undefined, to: f.to ?? undefined }, attr, "denial") !== null); return known.get(k); };
    return (h) => {
      if (h.workspace.decisions > 0) return "recorded_decisions";
      const f = h.params.filters ?? {}; if (!Object.values(f).some(Boolean)) return null;
      return h.datasetDigest !== entry.digest || h.params.attributes.some((x) => unsafe(f, x)) ? "selection" : null;
    };
  }

  async function list(tenant, role) {
    const rows = await read(tenant, `SELECT ${COLS} FROM lt.analysis_runs ORDER BY run_no DESC LIMIT 50`);
    const [{ n }] = await read(tenant, "SELECT count(*)::int AS n FROM lt.analysis_runs");
    const withheld = await withheldFor(tenant, role);
    return { runs: rows.map(summary).map((r) => { const why = withheld(r); return why ? { ...r, family: null, differences: null, withheld: why } : r; }), total: n };
  }

  async function reproduce(tenant, id) {
    const r = await load(tenant, id); const valid = domain.normalizeParams(JSON.parse(r.params)); const h = header(r);
    if (valid.error) throw new HttpError(409, "params_not_supported", "This run's parameters are not accepted by the current method version.");
    const stored = sha256Hex(r.results) === r.results_sha256 && sha256Hex(r.params) === r.params_sha256;
    const { entry, state, monitoring, problem } = await dataset.stateAt(tenant, { digest: r.dataset_digest, epoch: h.workspace.epoch, seq: h.workspace.seq });
    const now = problem ? null : await computeOn(dataset, tenant, valid.params, r.dataset_digest, state, monitoring);
    if (!problem && !now) throw new HttpError(409, "dataset_changed", "The dataset changed while the analysis was running. Try again.");
    const live = positionOf(entry);
    const checks = { stored, dataset: problem !== "dataset_replaced", workspace: problem !== "actions_missing", method: domain.METHOD_VERSION === r.method_version,
      snapshot: now ? r.snapshot_key_id === SNAPSHOT_KEY_ID && now.snapshotHash === r.snapshot_hash : null, results: now ? now.resultsHash === r.results_sha256 : null };
    const reasons = problem ? [problem] : [];
    if (!stored) reasons.push("record_altered");
    if (now && !checks.snapshot) {
      // Same seed, same actions, different rows: say which part of the evidence no longer holds.
      const ledger = h.workspace.seq ? await dataset.databaseVerification(tenant) : { ok: true };
      reasons.push(!ledger.ok ? "actions_altered" : checks.results ? "fingerprint_key" : "records_altered");
    }
    if (now && !checks.results && checks.snapshot) reasons.push(checks.method ? "computation" : "method_version");
    return {
      runNo: r.run_no, status: checks.results && checks.snapshot && stored ? "reproduced" : "differs", checks, reasons, workspace: h.workspace,
      // How far the live records have moved on since the run. This does not affect the comparison.
      since: { reset: live.epoch !== h.workspace.epoch, actions: live.epoch === h.workspace.epoch ? live.seq - h.workspace.seq : null },
      resultsHash: { saved: r.results_sha256, recomputed: now?.resultsHash ?? null }, methodVersion: { saved: r.method_version, current: domain.METHOD_VERSION },
      difference: !now || checks.results ? null : compareResults(JSON.parse(r.results), JSON.parse(now.results)), checkedAt: new Date().toISOString(),
    };
  }

  async function create({ tenant, role, user, isDemo }, body) {
    if (Array.isArray(body) || Object.keys(body).some((k) => k !== "params")) throw new HttpError(400, "invalid_request", "Body must be { params }");
    const v = domain.normalizeParams(body.params ?? {}); if (v.error) throw new HttpError(400, "invalid_params", v.error);
    const out = await compute(dataset, tenant, v.params);
    const w = out.workspace;
    return withTenant("app", tenant, async (c) => {
      const [saved] = (await c.query("SELECT * FROM lt.record_analysis_run($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)",
        [out.methodVersion, domain.canonical(v.params), out.datasetDigest, out.snapshotHash, SNAPSHOT_KEY_ID, out.rowsSelected, out.results, RUNTIME, String(user).slice(0, 80), role, isDemo ? "demo" : "session", domain.designOf(v.params), w.epoch, w.seq, w.action, w.decisions])).rows;
      if (saved.out_results_sha256 !== out.resultsHash) throw new Error("stored results hash does not match");
      const [r] = (await c.query(`SELECT ${COLS} FROM lt.analysis_runs WHERE run_no = $1`, [saved.out_run_no])).rows;
      return { run: { ...header(r), results: JSON.parse(r.results) } };
    });
  }

  /** Returns [status, body]. ctx = { tenant, role, user, isDemo, part, params }, all but part and params from the session. */
  return async function handle(ctx, req) {
    try {
      const a = domain.analysisAccess(ctx.role);
      if (!a.view) return [403, { error: "forbidden", reason: "Fair lending analytics are restricted for this role." }];
      if (req.method === "POST") {
        if (!a.create) return [403, { error: "forbidden", reason: "Saving an analysis requires the fairness management permission." }];
        requireJsonContentType(req);
        const body = strictJsonParse(await readRawBody(req, MAX_BODY), { maxDepth: 5 });
        await throttle(req);
        if (limiter && !(await limiter("analysis-save:" + clientIp(req), SAVES_PER_DAY, 86_400))) throw new HttpError(429, "rate_limited", "This address has saved the maximum number of analyses for today. Saved runs are kept permanently, so their number is limited.");
        const out = await create(ctx, body);
        log("info", "analysis run saved", { tenant: ctx.tenant, runNo: out.run.runNo, role: ctx.role });
        return [201, out];
      }
      switch (ctx.part) {
        case "list": return [200, { ...(await list(ctx.tenant, ctx.role)), access: a }];
        case "run": {
          const r = await load(ctx.tenant, ctx.params.id); const results = JSON.parse(r.results);
          const h = header(r), why = (await withheldFor(ctx.tenant, ctx.role))(h);
          if (why) return [200, { run: { ...h, results: null, withheld: why } }];
          return [200, { run: { ...h, ...(domain.accessFor(ctx.role).prot ? { results } : { results: domain.aggregateResults(results), groupCountsWithheld: true }) } }];
        }
        case "reproduce": {
          await throttle(req); const out = await reproduce(ctx.tenant, ctx.params.id);
          // Which figures moved, and by how much, could point to one applicant's group.
          return [200, domain.accessFor(ctx.role).prot ? out : { ...out, difference: null, resultsHash: null }];
        }
        default: return [400, { error: "unknown_part" }];
      }
    } catch (e) {
      if (e instanceof HttpError) return [e.status, { error: e.code, reason: e.message }];
      throw e;
    }
  };
}
