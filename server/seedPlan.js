// Turns a base dataset into the INSERT statements that load it into the lt.ds_* tables.
// Pure: no database access. Executed by scripts/seed.mjs (as the owner, tenant set per transaction).
// Every statement takes one JSON array parameter ($1) and derives tenant_id from lt.require_tenant(),
// so a row can only ever be written for the tenant of the current transaction (and RLS WITH CHECK agrees).
import { createHash } from "node:crypto";

const ts = (col) => `to_timestamp((x->>'${col}')::double precision / 1000.0)`;
const COLUMN_SQL = { text: (c) => `x->>'${c}'`, int: (c) => `(x->>'${c}')::int`, bigint: (c) => `(x->>'${c}')::bigint`, ts };

// table -> [column, type] (doc is always last and holds the full record)
export const TABLES = {
  ds_reference: [["kind", "text"], ["ref_id", "text"], ["ord", "int"]],
  ds_applications: [["loan_id", "text"], ["ord", "int"], ["product", "text"], ["branch", "text"], ["channel", "text"], ["applied_at", "ts"]],
  ds_decisions: [["loan_id", "text"], ["ai_system_id", "text"], ["model_version_id", "text"], ["ai_recommendation", "text"], ["final_outcome", "text"], ["review_status", "text"], ["decided_at", "ts"]],
  ds_monitoring: [["loan_id", "text"], ["cohort", "text"], ["age_band", "text"], ["sex", "text"]],
  ds_overrides: [["override_id", "text"], ["ord", "int"], ["loan_id", "text"], ["kind", "text"], ["at", "ts"]],
  ds_notices: [["notice_id", "text"], ["ord", "int"], ["loan_id", "text"], ["issued_at", "ts"]],
  ds_ai_events: [["seq", "bigint"], ["event_id", "text"], ["event_type", "text"], ["occurred_at", "ts"], ["ingested_at", "ts"], ["loan_id", "text"], ["case_id", "text"], ["department", "text"], ["branch", "text"], ["system_id", "text"], ["provider", "text"], ["model_version", "text"], ["provenance", "text"], ["coverage", "text"], ["hash", "text"], ["prev_hash", "text"]],
  ds_alerts: [["alert_id", "text"], ["ord", "int"], ["category", "text"], ["severity", "text"], ["status", "text"], ["raised_at", "ts"]],
  ds_complaints: [["complaint_id", "text"], ["ord", "int"], ["loan_id", "text"], ["status", "text"], ["received_at", "ts"]],
  ds_incidents: [["incident_id", "text"], ["ord", "int"], ["status", "text"], ["severity", "text"], ["discovered_at", "ts"]],
};
const NO_DOC = new Set(["ds_monitoring"]);

// Child tables first (foreign keys), then the rest.
export const DELETE_ORDER = ["ds_monitoring", "ds_decisions", "ds_applications", "ds_overrides", "ds_notices", "ds_ai_events", "ds_alerts", "ds_complaints", "ds_incidents", "ds_reference", "ds_meta"];

export function insertSql(table) {
  const cols = TABLES[table];
  const names = ["tenant_id", ...cols.map(([c]) => c), ...(NO_DOC.has(table) ? [] : ["doc"])];
  const values = ["lt.require_tenant()", ...cols.map(([c, t]) => COLUMN_SQL[t](c)), ...(NO_DOC.has(table) ? [] : ["x->'doc'"])];
  return `INSERT INTO lt.${table} (${names.join(", ")}) SELECT ${values.join(", ")} FROM jsonb_array_elements($1::jsonb) AS x`;
}

export function digestOf(domain, base) {
  return createHash("sha256").update(domain.canonical(base), "utf8").digest("hex");
}

// Builds row objects per table from a base dataset (domain = server/generated/domain.mjs).
export function rowsFor(domain, base) {
  const rows = Object.fromEntries(Object.keys(TABLES).map((t) => [t, []]));
  const ref = (kind, list, idOf) => list.forEach((doc, i) => rows.ds_reference.push({ kind, ref_id: idOf(doc, i), ord: i, doc }));
  ref("ai_system", base.aiSystems, (d) => d.id);
  ref("vendor", base.vendors, (d) => d.id);
  ref("policy_version", base.policyVersions, (d) => d.id);
  ref("integration", base.integrations, (d) => d.id);
  ref("exam_package", base.examPackages, (d) => d.id);
  ref("import_batch", base.importBatches, (d) => d.id);
  ref("activity", base.activity, (d) => d.id);
  ref("thresholds", [base.thresholds], () => "default");
  ref("meta", [{ tamperedIds: base.tamperedIds }], () => "demo");
  base.loans.forEach((l, ord) => {
    const { application, decision, monitoring } = domain.splitLoan(l);
    rows.ds_applications.push({ loan_id: l.id, ord, product: l.product, branch: l.branch, channel: l.channel, applied_at: l.appAt, doc: application });
    rows.ds_decisions.push({ loan_id: l.id, ai_system_id: l.aiSystemId ?? null, model_version_id: l.modelVersionId ?? null, ai_recommendation: l.aiRec, final_outcome: l.final, review_status: l.reviewStatus, decided_at: l.final === "pending" ? null : l.finalAt, doc: decision });
    rows.ds_monitoring.push({ loan_id: l.id, cohort: monitoring.cohort, age_band: monitoring.ageBand, sex: monitoring.sex });
  });
  base.overrides.forEach((o, ord) => rows.ds_overrides.push({ override_id: o.id, ord, loan_id: o.loanId, kind: o.kind, at: o.at, doc: o }));
  base.notices.forEach((n, ord) => rows.ds_notices.push({ notice_id: n.id, ord, loan_id: n.loanId, issued_at: n.issuedAt ?? null, doc: n }));
  for (const e of base.events) rows.ds_ai_events.push({ seq: e.seq, event_id: e.id, event_type: e.type, occurred_at: e.at, ingested_at: e.ingestedAt, loan_id: e.loanId ?? null, case_id: e.caseId ?? null, department: e.department, branch: e.branch ?? null, system_id: e.systemId ?? null, provider: e.provider ?? null, model_version: e.modelVersion ?? null, provenance: e.provenance, coverage: e.coverage, hash: e.hash, prev_hash: e.prevHash, doc: e });
  base.alerts.forEach((a, ord) => rows.ds_alerts.push({ alert_id: a.id, ord, category: a.category, severity: a.severity, status: a.status, raised_at: a.at, doc: a }));
  base.complaints.forEach((c, ord) => rows.ds_complaints.push({ complaint_id: c.id, ord, loan_id: c.loanId ?? null, status: c.status, received_at: c.receivedAt, doc: c }));
  base.incidents.forEach((i, ord) => rows.ds_incidents.push({ incident_id: i.id, ord, status: i.status, severity: i.severity, discovered_at: i.discoveredAt, doc: i }));
  return rows;
}

// Chunks rows into JSON parameters of at most ~maxBytes each.
export function chunks(list, maxBytes = 3_000_000) {
  const out = []; let cur = []; let size = 2;
  for (const r of list) {
    const n = JSON.stringify(r).length + 1;
    if (cur.length && size + n > maxBytes) { out.push(cur); cur = []; size = 2; }
    cur.push(r); size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

// The full plan for one tenant: delete, insert in FK order, then record the digest.
export function seedPlan(domain, tenant) {
  const base = domain.buildBase(tenant);
  const digest = digestOf(domain, base);
  const rows = rowsFor(domain, base);
  const counts = Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, r.length]));
  const statements = [];
  // Explicit tenant filter: the owner may bypass RLS, and must never touch another tenant's rows.
  for (const t of DELETE_ORDER) statements.push({ sql: `DELETE FROM lt.${t} WHERE tenant_id = lt.require_tenant()` });
  const insertOrder = ["ds_reference", "ds_applications", "ds_decisions", "ds_monitoring", "ds_overrides", "ds_notices", "ds_ai_events", "ds_alerts", "ds_complaints", "ds_incidents"];
  for (const t of insertOrder) for (const part of chunks(rows[t])) statements.push({ sql: insertSql(t), json: JSON.stringify(part), rows: part.length, table: t });
  statements.push({ sql: "INSERT INTO lt.ds_meta (tenant_id, generator_version, content_sha256, counts) VALUES (lt.require_tenant(), $1, $2, $3::jsonb)", params: [domain.GENERATOR_VERSION, digest, JSON.stringify(counts)] });
  return { tenant, digest, counts, statements, generatorVersion: domain.GENERATOR_VERSION };
}

/**
 * The seed bookkeeping row of one tenant, or null. Reads it in a transaction with the tenant set: on Neon the owner
 * bypasses row-level security, but an owner that cannot (Aurora, a plain Postgres) sees nothing without a tenant.
 */
export async function storedSeed(client, tenant) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('lt.tenant_id', $1, true)", [tenant]);
    return (await client.query("SELECT generator_version, content_sha256 FROM lt.ds_meta WHERE tenant_id = $1", [tenant])).rows[0] ?? null;
  } finally { await client.query("ROLLBACK"); }
}
