// Reads the synthetic dataset from Postgres for the read-only API.
//   * Every query runs inside withTenant("app", tenant): role lt_app, lt.tenant_id set for the transaction,
//     row-level security on every lt.ds_* table.
//   * Protected-class monitoring data is read only through withTenant("fairlending", ...) (role lt_fairlending,
//     which can read lt.ds_monitoring and nothing else) and only for views and roles that need it.
//   * A warm function instance keeps the built state per tenant, keyed by the seed digest in lt.ds_meta;
//     a new seed (different digest) invalidates it on the next request.
// The cached state holds an index of the AI events (no payloads); full event records are fetched per request.
import { withTenant as realWithTenant } from "./db.js";

const EVENT_PAGE = 4000;
const LOAN_PAGE = 2000;
export const PAGE_SIZES = Object.freeze({ events: EVENT_PAGE, loans: LOAN_PAGE });

const VERIFICATION_TTL_MS = 60_000; // a repeated "Run verification" re-reads the stored records at most this often
const cache = new Map(); // tenant -> { digest, state, monitoring?, verification? }

export class DatasetError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

const num = (v) => (v == null ? undefined : Number(v));
const opt = (v) => (v == null ? undefined : v);

export function makeDataset({ withTenant = realWithTenant, domain }) {
  const app = (tenant, fn) => withTenant("app", tenant, fn);
  const rows = async (tenant, sql, params = []) => app(tenant, async (c) => (await c.query(sql, params)).rows);

  async function meta(tenant) {
    const [m] = await rows(tenant, "SELECT generator_version, content_sha256, counts, seeded_at FROM lt.ds_meta");
    if (!m) throw new DatasetError(503, "dataset_not_seeded", "The synthetic dataset has not been seeded for this tenant");
    return { generatorVersion: m.generator_version, digest: m.content_sha256, counts: typeof m.counts === "string" ? JSON.parse(m.counts) : m.counts, seededAt: m.seeded_at };
  }

  async function reference(tenant) {
    const ref = await rows(tenant, "SELECT kind, doc FROM lt.ds_reference ORDER BY kind, ord");
    const of = (k) => ref.filter((r) => r.kind === k).map((r) => r.doc);
    return {
      aiSystems: of("ai_system"), vendors: of("vendor"), policyVersions: of("policy_version"), integrations: of("integration"),
      examPackages: of("exam_package"), importBatches: of("import_batch"), activity: of("activity"),
      thresholds: of("thresholds")[0] ?? {}, tamperedIds: of("meta")[0]?.tamperedIds ?? [],
    };
  }
  const docs = (tenant, table) => rows(tenant, `SELECT doc FROM lt.${table} ORDER BY ord`).then((r) => r.map((x) => x.doc));
  const loansPage = async (tenant, limit, offset) => (await rows(tenant,
    `SELECT a.doc AS a, d.doc AS d FROM lt.ds_applications a JOIN lt.ds_decisions d ON d.tenant_id = a.tenant_id AND d.loan_id = a.loan_id
     ORDER BY a.ord LIMIT $1 OFFSET $2`, [limit, offset])).map((r) => domain.joinLoan(r.a, r.d));
  const eventIndex = async (tenant) => (await rows(tenant,
    `SELECT seq, event_id, event_type, (doc->>'at')::float8 AS at, loan_id, case_id, department, branch, system_id, provider, model_version, provenance, coverage
     FROM lt.ds_ai_events ORDER BY seq`)).map((r) => ({
    inst: tenant, id: r.event_id, seq: Number(r.seq), type: r.event_type, at: Number(r.at), loanId: opt(r.loan_id), caseId: opt(r.case_id),
    department: r.department, branch: opt(r.branch), systemId: opt(r.system_id), provider: opt(r.provider), modelVersion: opt(r.model_version),
    provenance: r.provenance, coverage: r.coverage,
  }));

  // Concurrent requests for the same work share one run. Without this, a few simultaneous visitors on a cold instance
  // each loaded the whole dataset and exhausted the three-connection pool.
  const running = new Map();
  const once = (key, fn) => {
    if (!running.has(key)) running.set(key, fn().finally(() => running.delete(key)));
    return running.get(key);
  };

  /** The tenant's state for server views (cached per seed digest). */
  const state = (tenant) => once("state:" + tenant, () => loadState(tenant));
  async function loadState(tenant) {
    const m = await meta(tenant);
    const hit = cache.get(tenant);
    if (hit && hit.digest === m.digest) return hit;
    const [ref, loans, overrides, notices, alerts, complaints, incidents, events] = await Promise.all([
      reference(tenant), loansPage(tenant, 100000, 0), docs(tenant, "ds_overrides"), docs(tenant, "ds_notices"),
      docs(tenant, "ds_alerts"), docs(tenant, "ds_complaints"), docs(tenant, "ds_incidents"), eventIndex(tenant),
    ]);
    const s = domain.stateFromBase({ inst: tenant, loans, overrides, notices, events, alerts, complaints, incidents, ...ref }, true);
    const entry = { digest: m.digest, meta: m, state: s };
    cache.set(tenant, entry);
    return entry;
  }

  /** loanId -> monitoring info, via the fair-lending role only. */
  async function monitoring(tenant) {
    const entry = await state(tenant);
    if (!entry.monitoring) {
      const r = await withTenant("fairlending", tenant, async (c) => (await c.query("SELECT loan_id, cohort, age_band, sex FROM lt.ds_monitoring")).rows);
      entry.monitoring = new Map(r.map((x) => [x.loan_id, { cohort: x.cohort, ageBand: x.age_band, sex: x.sex }]));
    }
    return entry.monitoring;
  }

  const eventDocs = (tenant, where, params) => rows(tenant, `SELECT doc FROM lt.ds_ai_events WHERE ${where} ORDER BY seq`, params).then((r) => r.map((x) => x.doc));

  async function eventsForLoan(tenant, loanId) { return eventDocs(tenant, "loan_id = $1", [loanId]); }

  async function event(tenant, eventId) {
    const [e] = await eventDocs(tenant, "event_id = $1", [eventId]);
    if (!e) return null;
    const related = await rows(tenant,
      `SELECT doc FROM lt.ds_ai_events WHERE event_id <> $1 AND (($2::text IS NOT NULL AND loan_id = $2) OR doc->>'corrects' = $1 OR event_id = $3) ORDER BY seq LIMIT 20`,
      [eventId, e.loanId ?? null, e.corrects ?? null]);
    return { event: e, related: related.map((r) => r.doc) };
  }

  /** Filtered, paged ledger listing (newest first). */
  async function ledgerQuery(tenant, f, { limit, offset }) {
    const where = []; const params = [];
    const add = (sql, v) => { params.push(v); where.push(sql.replaceAll("?", "$" + params.length)); };
    if (f.from) add("occurred_at >= to_timestamp(?::double precision / 1000.0)", f.from);
    if (f.type) add("event_type = ?", f.type);
    if (f.system) add("system_id = ?", f.system);
    if (f.provenance) add("provenance = ?", f.provenance);
    if (f.dept) add("department = ?", f.dept);
    if (f.flag) add("doc->'riskFlags' @> to_jsonb(ARRAY[?::text])", f.flag);
    if (f.ai) where.push("system_id IS NOT NULL");
    if (f.q) {
      const like = "%" + f.q.toLowerCase().replace(/[\\%_]/g, (ch) => "\\" + ch) + "%";
      params.push(like); const p = "$" + params.length;
      params.push(domain.actorIdsMatching(f.q)); const ids = "$" + params.length;
      where.push(`(lower(event_id) LIKE ${p} OR lower(coalesce(loan_id, '')) LIKE ${p} OR lower(coalesce(case_id, '')) LIKE ${p} OR lower(doc->>'summary') LIKE ${p} OR lower(doc->>'actor') LIKE ${p} OR doc->>'actor' = ANY(${ids}::text[]))`);
    }
    params.push(limit); const lim = "$" + params.length; params.push(offset); const off = "$" + params.length;
    const r = await rows(tenant, `SELECT doc, count(*) OVER () AS total FROM lt.ds_ai_events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seq DESC LIMIT ${lim} OFFSET ${off}`, params);
    return { total: r.length ? Number(r[0].total) : 0, events: r.map((x) => x.doc) };
  }

  async function ledgerHead(tenant) {
    const [h] = await rows(tenant, "SELECT seq, hash FROM lt.ds_ai_events ORDER BY seq DESC LIMIT 1");
    return h ? { count: Number(h.seq), headHash: h.hash } : { count: 0, headHash: "0".repeat(64) };
  }

  /**
   * Recomputes every stored event hash and chain link from the records as they are now. The result is reused for a
   * minute, not for the life of the instance, so an alteration cannot hide behind an earlier clean result. The number
   * of records is compared with the count recorded at seeding: the chain alone cannot show that its end was removed.
   */
  const verification = (tenant) => once("verify:" + tenant, async () => {
    const entry = await state(tenant);
    if (!entry.verification || Date.now() - entry.verification.at >= VERIFICATION_TTL_MS) {
      const { count } = await ledgerHead(tenant);
      const all = [];
      for (let lo = 1; lo <= count; lo += EVENT_PAGE) all.push(...await eventDocs(tenant, "seq BETWEEN $1 AND $2", [lo, lo + EVENT_PAGE - 1]));
      const v = domain.verifyEvents(all);
      const expected = entry.meta.counts.ds_ai_events;
      if (expected != null && all.length !== expected) v.failures.push({ id: `${all.length} of ${expected} records`, seq: all.length + 1, kind: "record_count_mismatch" });
      entry.verification = { ...v, at: Date.now() };
    }
    return entry.verification;
  });

  // ---------- snapshot parts for the browser store (actions stay in the browser journal until Day 3)
  async function snapshotCore(tenant) {
    const m = await meta(tenant);
    const [ref, alerts, complaints, incidents] = await Promise.all([reference(tenant), docs(tenant, "ds_alerts"), docs(tenant, "ds_complaints"), docs(tenant, "ds_incidents")]);
    const loans = m.counts.ds_applications ?? 0; const events = m.counts.ds_ai_events ?? 0;
    return { digest: m.digest, generatorVersion: m.generatorVersion, seededAt: m.seededAt, counts: m.counts, ...ref, alerts, complaints, incidents,
      pages: { loans: Math.ceil(loans / LOAN_PAGE), events: Math.ceil(events / EVENT_PAGE), loanPageSize: LOAN_PAGE, eventPageSize: EVENT_PAGE } };
  }
  const snapshotLoans = (tenant, page) => loansPage(tenant, LOAN_PAGE, page * LOAN_PAGE);
  async function snapshotRecords(tenant) {
    const [overrides, notices] = await Promise.all([docs(tenant, "ds_overrides"), docs(tenant, "ds_notices")]);
    return { overrides, notices };
  }
  const snapshotEvents = (tenant, page) => eventDocs(tenant, "seq BETWEEN $1 AND $2", [page * EVENT_PAGE + 1, (page + 1) * EVENT_PAGE]);
  async function snapshotMonitoring(tenant) {
    const m = await monitoring(tenant);
    return Array.from(m, ([id, v]) => [id, v.cohort, v.ageBand, v.sex]);
  }

  return { meta, state, monitoring, eventsForLoan, event, ledgerQuery, ledgerHead, verification, snapshotCore, snapshotLoans, snapshotRecords, snapshotEvents, snapshotMonitoring, _cache: cache };
}

export const _internal = { num };
