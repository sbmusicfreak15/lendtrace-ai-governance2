// Reads the synthetic dataset and the actions recorded over it from Postgres, for the server views.
//   * Every query runs inside withTenant("app", tenant): role lt_app, lt.tenant_id set for the transaction,
//     row-level security on every lt.ds_* table.
//   * Protected-class monitoring data is read only through withTenant("fairlending", ...) (role lt_fairlending,
//     which can read lt.ds_monitoring and nothing else) and only for views and roles that need it.
//   * A warm function instance keeps the built state per tenant. Its key is the seed digest, the workspace epoch and the
//     last action (lt.workspace_head(), one query per request). New actions are replayed over the cached state
//     (src/data/store.ts), so what another visitor did shows up on the next request, on every instance.
//   * States are never edited: replay works on a copy-on-write fork, so requests in flight keep a consistent view.
// The cached state holds an index of the AI events (no payloads); full event records are fetched per request:
// the seeded demo history from lt.ds_ai_events, user actions from lt.ledger_events (source 'app', current epoch).
import { withTenant as realWithTenant } from "./db.js";
import { log } from "./log.js";

const EVENT_PAGE = 4000;
const cache = new Map(); // tenant -> { digest, meta, base, epoch, seq, state, monitoring?, verification? }

export class DatasetError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

const opt = (v) => (v == null ? undefined : v);

const HEAD_SQL = "SELECT epoch, ledger_from, started_at, last_seq, digest FROM lt.workspace_head()";
const ACTIONS_SQL = "SELECT seq, action_id, type, actor_user, actor_role, floor(extract(epoch FROM at) * 1000)::float8 AS at_ms, payload FROM lt.actions WHERE epoch = $1 AND seq > $2 ORDER BY seq";
export const headFrom = (r) => ({ epoch: r.epoch, ledgerFrom: Number(r.ledger_from ?? 0), startedAt: r.started_at ?? null, seq: r.last_seq, digest: r.digest });

// lt.ledger_events rows that are user actions of one epoch, shaped like the ds_ai_events columns the queries use.
// "ok" recomputes the row's hash inside the database.
const APP_EVENTS = (from) => `(SELECT 1 AS part, seq AS chain_seq, event_id, event_type, occurred_at, payload->'event'->>'loanId' AS loan_id, payload->'event'->>'caseId' AS case_id,
    payload->'event'->>'department' AS department, payload->'event'->>'systemId' AS system_id, payload->'event'->>'provenance' AS provenance, payload->'event' AS doc, hash, prev_hash
  FROM lt.ledger_events WHERE source = 'app' AND payload ? 'event' AND seq > ${from})`;
const DEMO_EVENTS = `(SELECT 0 AS part, seq AS chain_seq, event_id, event_type, occurred_at, loan_id, case_id, department, system_id, provenance, doc, hash, prev_hash FROM lt.ds_ai_events)`;

export function makeDataset({ withTenant = realWithTenant, domain }) {
  const app = (tenant, fn) => withTenant("app", tenant, fn);
  const rows = async (tenant, sql, params = []) => app(tenant, async (c) => (await c.query(sql, params)).rows);

  const head = async (tenant) => headFrom((await rows(tenant, HEAD_SQL))[0]);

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
  const allLoans = async (tenant) => (await rows(tenant,
    `SELECT a.doc AS a, d.doc AS d FROM lt.ds_applications a JOIN lt.ds_decisions d ON d.tenant_id = a.tenant_id AND d.loan_id = a.loan_id
     ORDER BY a.ord`)).map((r) => domain.joinLoan(r.a, r.d));
  const eventIndex = async (tenant) => {
    const names = new Map(); const same = (v) => { if (v == null) return undefined; const k = names.get(v); if (k !== undefined) return k; names.set(v, v); return v; };
    return (await rows(tenant,
    `SELECT seq, event_id, event_type, (doc->>'at')::float8 AS at, loan_id, case_id, department, branch, system_id, provider, model_version, provenance, coverage, doc->>'sourceSystem' AS source_system
     FROM lt.ds_ai_events ORDER BY seq`)).map((r) => ({
      inst: tenant, id: r.event_id, seq: Number(r.seq), type: same(r.event_type), at: Number(r.at), loanId: same(r.loan_id), caseId: same(r.case_id),
      department: same(r.department), branch: same(r.branch), systemId: same(r.system_id), provider: same(r.provider), modelVersion: same(r.model_version),
      provenance: same(r.provenance), coverage: same(r.coverage), sourceSystem: same(r.source_system),
    }));
  };

  /** The seeded dataset as a state without any action (cached per seed digest; concurrent first requests share one load). */
  const loading = new Map();
  async function base(tenant, digest) {
    const hit = cache.get(tenant);
    if (hit && hit.digest === digest) return hit;
    const key = tenant + ":" + digest;
    if (!loading.has(key)) loading.set(key, (async () => {
      const m = await meta(tenant);
      const [ref, loans, overrides, notices, alerts, complaints, incidents, events] = await Promise.all([
        reference(tenant), allLoans(tenant), docs(tenant, "ds_overrides"), docs(tenant, "ds_notices"),
        docs(tenant, "ds_alerts"), docs(tenant, "ds_complaints"), docs(tenant, "ds_incidents"), eventIndex(tenant),
      ]);
      const s = domain.stateFromBase({ inst: tenant, loans, overrides, notices, events, alerts, complaints, incidents, ...ref });
      domain.refreshIntegrations(s);
      const entry = { digest: m.digest, meta: m, base: s, epoch: 0, seq: 0, ledgerFrom: 0, startedAt: null, state: s };
      cache.set(tenant, entry);
      return entry;
    })().finally(() => loading.delete(key)));
    return loading.get(key);
  }

  /**
   * Brings the cached state up to the given workspace position. readActions(epoch, afterSeq) returns the stored actions
   * after a sequence number; the write path passes its own locked transaction, reads use lt_app.
   */
  async function sync(tenant, h, readActions) {
    if (!h.digest) throw new DatasetError(503, "dataset_not_seeded", "The synthetic dataset has not been seeded for this tenant");
    const entry = await base(tenant, h.digest);
    if (entry.epoch === h.epoch && entry.seq >= h.seq) return entry; // current (or a newer action was already added here)
    const known = entry.epoch === h.epoch ? { state: entry.state, seq: entry.seq } : { state: entry.base, seq: 0 };
    const actions = h.seq > known.seq ? await readActions(h.epoch, known.seq) : [];
    const state = actions.length ? domain.replayActions(known.state, actions) : known.state;
    if (state.skipped.length > known.state.skipped.length) log("error", "stored actions could not be replayed", { tenant, epoch: h.epoch, count: state.skipped.length });
    const seq = actions.length ? actions[actions.length - 1].seq : known.seq;
    return remember(tenant, { ...entry, epoch: h.epoch, seq, ledgerFrom: h.ledgerFrom, startedAt: h.startedAt, state });
  }
  /** Keeps the newest position when requests finish out of order. */
  function remember(tenant, next) {
    const cur = cache.get(tenant);
    if (cur && cur.digest === next.digest) {
      next.monitoring ??= cur.monitoring; next.verification ??= cur.verification;
      if (cur.epoch > next.epoch || (cur.epoch === next.epoch && cur.seq > next.seq)) return next;
    }
    cache.set(tenant, next);
    return next;
  }

  /** The tenant's current state for server views: seeded dataset plus every action recorded in this epoch. */
  async function state(tenant) {
    return sync(tenant, await head(tenant), async (epoch, after) => (await rows(tenant, ACTIONS_SQL, [epoch, after])).map(domain.actionFromRow));
  }

  /**
   * The state as it stood at a recorded position: the seeded dataset plus that epoch's actions up to seq. Earlier epochs
   * stay stored after a reset, so an old position can be rebuilt for as long as the seeded dataset is the same.
   * Applications, decisions, actions and monitoring data are read from the database again, never taken from this instance's
   * memory, so a record altered in the database shows. Returns { state, monitoring } or { problem }.
   */
  async function stateAt(tenant, { digest, epoch, seq }) {
    const entry = await state(tenant);
    if (entry.digest !== digest) return { entry, problem: "dataset_replaced" };
    const list = seq ? (await rows(tenant, ACTIONS_SQL, [epoch, 0])).filter((r) => r.seq <= seq).map(domain.actionFromRow) : [];
    if (list.length !== seq) return { entry, problem: "actions_missing" };
    const [loans, monitoring] = await Promise.all([allLoans(tenant), readMonitoring(tenant)]);
    const base = { ...entry.base, loans, loanById: new Map(loans.map((l) => [l.id, l])) };
    return { entry, monitoring, state: list.length ? domain.replayActions(base, list) : base };
  }

  /** loanId -> monitoring info, via the fair-lending role only. */
  async function readMonitoring(tenant) {
    const r = await withTenant("fairlending", tenant, async (c) => (await c.query("SELECT loan_id, cohort, age_band, sex FROM lt.ds_monitoring")).rows);
    return new Map(r.map((x) => [x.loan_id, { cohort: x.cohort, ageBand: x.age_band, sex: x.sex }]));
  }
  async function monitoring(tenant) {
    const entry = cache.get(tenant) ?? await state(tenant);
    return (entry.monitoring ??= await readMonitoring(tenant));
  }

  const eventDocs = (tenant, where, params) => rows(tenant, `SELECT doc FROM lt.ds_ai_events WHERE ${where} ORDER BY seq`, params).then((r) => r.map((x) => x.doc));

  /** Rows of the two event sources as records for the UI: user actions carry their database hash and its check. */
  async function eventRecords(tenant, list) {
    const seqs = list.filter((r) => r.part === 1).map((r) => r.chain_seq);
    const ok = new Map(seqs.length ? (await rows(tenant,
      `SELECT seq, lt.event_hash(prev_hash, tenant_id, seq, event_id, event_type, occurred_at, source, subject_ref, payload) = hash AS ok FROM lt.ledger_events WHERE seq = ANY($1::bigint[])`, [seqs])).map((r) => [String(r.seq), r.ok]) : []);
    return list.map((r) => (r.part === 1 ? { ...r.doc, chain: "database", ledgerSeq: Number(r.chain_seq), hash: r.hash, prevHash: r.prev_hash, ok: ok.get(String(r.chain_seq)) === true } : r.doc));
  }
  const bothSources = (from) => `(${DEMO_EVENTS} UNION ALL ${APP_EVENTS(from)}) e`;
  const ledgerFrom = async (tenant) => (await head(tenant)).ledgerFrom;

  async function eventsForLoan(tenant, loanId) {
    return eventRecords(tenant, await rows(tenant, `SELECT part, chain_seq, doc, hash, prev_hash FROM ${bothSources("$2")} WHERE loan_id = $1 ORDER BY part, chain_seq`, [loanId, await ledgerFrom(tenant)]));
  }
  async function eventsForCase(tenant, caseId) {
    return eventRecords(tenant, await rows(tenant, `SELECT part, chain_seq, doc, hash, prev_hash FROM ${bothSources("$2")} WHERE case_id = $1 ORDER BY part DESC, chain_seq DESC LIMIT 200`, [caseId, await ledgerFrom(tenant)]));
  }

  async function event(tenant, eventId) {
    const from = await ledgerFrom(tenant);
    const [e] = await eventRecords(tenant, await rows(tenant, `SELECT part, chain_seq, doc, hash, prev_hash FROM ${bothSources("$2")} WHERE event_id = $1`, [eventId, from]));
    if (!e) return null;
    const related = await rows(tenant,
      `SELECT doc FROM ${bothSources("$4")} WHERE event_id <> $1 AND (($2::text IS NOT NULL AND loan_id = $2) OR doc->>'corrects' = $1 OR event_id = $3) ORDER BY part, chain_seq LIMIT 40`,
      [eventId, e.loanId ?? null, e.corrects ?? null, from]);
    return { event: e, related: related.map((r) => r.doc) };
  }

  /** Which of these source records (system|record|type) are already in the seeded demo history. */
  async function knownSourceRecords(tenant, keys) {
    if (!keys.length) return new Set();
    const r = await rows(tenant, `SELECT DISTINCT (doc->>'sourceSystem') || '|' || (doc->>'sourceRecordId') || '|' || event_type AS k FROM lt.ds_ai_events
      WHERE (doc->>'sourceSystem') || '|' || (doc->>'sourceRecordId') || '|' || event_type = ANY($1::text[])`, [keys]);
    return new Set(r.map((x) => x.k));
  }

  /** Filtered, paged ledger listing (newest first). */
  async function ledgerQuery(tenant, f, { limit, offset }) {
    const where = []; const params = [await ledgerFrom(tenant)];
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
      // Records whose content the role may not read are found by their event id only: a text match would give the content away.
      params.push(f.restricted?.cases ?? []); const readable = `(case_id IS NULL OR case_id <> ALL($${params.length}::text[]))${f.restricted?.fair ? " AND NOT coalesce(doc->'riskFlags' @> '[\"fair_lending\"]'::jsonb, false)" : ""}`;
      // Without this, searching for a group name would show which applications it was written about (GROUP_NAME in scope.ts).
      let summary = "doc->>'summary'";
      if (f.hideGroups) { params.push(domain.GROUP_NAME, domain.GROUP_MASK); summary = `regexp_replace(doc->>'summary', $${params.length - 1}, $${params.length}, 'gi')`; }
      where.push(`(lower(event_id) LIKE ${p} OR (${readable} AND (lower(coalesce(loan_id, '')) LIKE ${p} OR lower(coalesce(case_id, '')) LIKE ${p} OR lower(${summary}) LIKE ${p} OR lower(doc->>'actor') LIKE ${p} OR doc->>'actor' = ANY(${ids}::text[]))))`);
    }
    params.push(limit); const lim = "$" + params.length; params.push(offset); const off = "$" + params.length;
    if (f.chain) where.push(`part = ${f.chain === "database" ? 1 : 0}`);
    // Recorded actions first: everything in the seeded history is older than them.
    const r = await rows(tenant, `SELECT part, chain_seq, doc, hash, prev_hash, count(*) OVER () AS total FROM ${bothSources("$1")} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY part DESC, chain_seq DESC LIMIT ${lim} OFFSET ${off}`, params);
    return { total: r.length ? Number(r[0].total) : 0, events: await eventRecords(tenant, r) };
  }

  /** Heads of the two chains: the seeded demo history and the database ledger that holds user actions. */
  async function ledgerHead(tenant) {
    const from = await ledgerFrom(tenant);
    const [[h], [d]] = await Promise.all([
      rows(tenant, "SELECT seq, hash FROM lt.ds_ai_events ORDER BY seq DESC LIMIT 1"),
      rows(tenant, `SELECT (SELECT count(*)::int FROM ${APP_EVENTS("$1")} a) AS n, l.seq, l.hash FROM (SELECT 1) x LEFT JOIN LATERAL (SELECT seq, hash FROM lt.ledger_events ORDER BY seq DESC LIMIT 1) l ON true`, [from]),
    ]);
    return { count: h ? Number(h.seq) : 0, headHash: h ? h.hash : "0".repeat(64), actions: { count: d.n, headSeq: Number(d.seq ?? 0), headHash: d.hash ?? "0".repeat(64) } };
  }

  /**
   * Recomputes every seeded event hash and chain link from the records as they are now. The result is reused for up to
   * maxAgeMs, not for the life of the instance, so an alteration cannot hide behind an earlier clean result; requests at
   * the same time share one run. The number of records is compared with the count recorded at seeding: the chain alone
   * cannot show that its end was removed.
   */
  const verifying = new Map();
  function verification(tenant, options) {
    if (!verifying.has(tenant)) verifying.set(tenant, verifyNow(tenant, options).finally(() => verifying.delete(tenant)));
    return verifying.get(tenant);
  }
  async function verifyNow(tenant, { maxAgeMs = 60_000 } = {}) {
    const entry = cache.get(tenant) ?? await state(tenant);
    if (!entry.verification || Date.now() - entry.verification.at > maxAgeMs) {
      const [h] = await rows(tenant, "SELECT max(seq) AS n FROM lt.ds_ai_events");
      const count = Number(h?.n ?? 0);
      const all = [];
      for (let lo = 1; lo <= count; lo += EVENT_PAGE) all.push(...await eventDocs(tenant, "seq BETWEEN $1 AND $2", [lo, lo + EVENT_PAGE - 1]));
      const v = domain.verifyEvents(all); const expected = entry.meta.counts.ds_ai_events;
      if (expected != null && all.length !== expected) v.failures.push({ id: `${all.length} of ${expected} records`, seq: all.length + 1, kind: "record_count_mismatch" });
      entry.verification = { ...v, at: Date.now() };
      const cur = cache.get(tenant); if (cur && cur.digest === entry.digest) cur.verification = entry.verification;
    }
    return entry.verification;
  }

  /** The database ledger: its hash chain, and that every stored action matches its chained events. */
  async function databaseVerification(tenant) {
    const [[v], [a]] = await Promise.all([rows(tenant, "SELECT * FROM lt.verify_chain()"), rows(tenant, "SELECT * FROM lt.verify_actions()")]);
    return { checked: Number(v.checked), ok: v.ok === true && a.ok === true, headSeq: Number(v.head_seq), headHash: v.head_hash,
      reason: v.ok ? a.reason ?? null : v.reason, at: v.ok ? a.first_bad ?? null : `seq ${v.first_bad_seq}`, actions: Number(a.checked) };
  }

  return { meta, head, sync, remember, state, stateAt, monitoring, eventsForLoan, eventsForCase, event, knownSourceRecords, ledgerQuery, ledgerHead, verification, databaseVerification, _cache: cache };
}
