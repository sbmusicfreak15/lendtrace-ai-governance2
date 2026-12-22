// GET /api/data — read-only access to the synthetic dataset stored in Postgres.
//   ?op=view&name=<view>&tenant=<id>&...   server-computed page views (analytics and reconstruction run here)
//   ?op=snapshot&part=core|loans|records|events|monitoring&page=<n>&tenant=<id>
//                                          raw records for the browser store, which still journals actions locally
// Access (demo): LT_DEMO_MODE=on and mock mode only. The tenant must be one of the synthetic demo tenants; the demo
// role (x-lt-role header) selects what the page may show, mirroring the UI's role switcher. This is a demo-level
// control, not authentication: real deployments need SSO and server-side sessions (see docs/SECURITY.md).
// Every query runs as lt_app with the tenant set for the transaction (RLS); monitoring data only via lt_fairlending.
import { config } from "../server/config.js";
import { clientIp, newRequestId } from "../server/http.js";
import { rateLimit } from "../server/store.js";
import { log } from "../server/log.js";
import { makeDataset, DatasetError } from "../server/dataset.js";
import * as domain from "../server/generated/domain.mjs";


// JSON with non-finite numbers preserved ({"$nf":"NaN"}); the UI's reader turns them back into numbers.
export function encode(body) {
  return JSON.stringify(body, (_k, v) => (typeof v === "number" && !Number.isFinite(v) ? { $nf: String(v) } : v));
}
function reply(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.end(encode(body));
}

const str = (v, max = 80) => (typeof v === "string" ? v.slice(0, max) : Array.isArray(v) ? String(v[0] ?? "").slice(0, max) : "");
const page = (v) => { const n = Number.parseInt(str(v, 6), 10); return Number.isFinite(n) && n >= 0 && n < 1000 ? n : null; };

const timeMs = (v) => { const n = Number(v); return n > 0 && n <= 8.64e15 ? n : 0; }; // the range of a JavaScript date

/** Validates the request context. Exported for tests. */
export function requestContext(req, cfg = config()) {
  if (!cfg.demoMode) return { error: [401, "authentication_required", "The dataset API is available in demo mode only until SSO is added."] };
  const q = req.query ?? Object.fromEntries(new URL(req.url, "http://x").searchParams);
  const tenant = str(q.tenant, 40);
  if (!domain.DEMO_TENANTS.includes(tenant)) return { error: [400, "unknown_tenant", "tenant must be one of the synthetic demo tenants"] };
  const role = str(req.headers?.["x-lt-role"], 40);
  if (!domain.isRole(role)) return { error: [400, "invalid_role", "x-lt-role must name a demo role"] };
  // Control characters are never valid here, and Postgres rejects NUL with an error.
  if (Object.values(q).flat().some((v) => /[\u0000-\u001f\u007f]/.test(String(v)))) return { error: [400, "invalid_parameter", "Parameters may not contain control characters"] };
  const params = {};
  for (const [k, v] of Object.entries(q)) if (!["op", "name", "tenant", "part", "page"].includes(k)) params[k] = str(v, 120);
  return { tenant, role, access: domain.accessFor(role), op: str(q.op, 20), name: str(q.name, 40), part: str(q.part, 20), page: page(q.page), params };
}

async function view(d, ctx) {
  const { tenant, name, params: p, access: a } = ctx;
  const denied = domain.viewAccess(ctx.role, name);
  if (denied) return [403, { error: "forbidden", reason: denied }];
  const { state: s0 } = await d.state(tenant);
  const s = domain.needsMonitoring(name, a, p) ? domain.withMonitoring(s0, await d.monitoring(tenant)) : s0;
  switch (name) {
    case "overview": return [200, domain.overviewView(s, p)];
    case "loans": return [200, domain.loansView(s, p, a)];
    case "loansCsv": return [200, domain.loansCsvView(s, p, a)];
    case "loan": {
      const id = str(p.id, 40); const v = domain.loanView(s, id, await d.eventsForLoan(tenant, id), a);
      return v ? [200, v] : [404, { error: "not_found" }];
    }
    case "loanCompare": { const v = domain.loanCompareView(s, str(p.id, 40), p, a); return v ? [200, v] : [404, { error: "not_found" }]; }
    case "ledgerEvents": {
      const f = { from: timeMs(p.from), type: p.type, system: p.system, provenance: p.provenance, dept: p.dept, flag: p.flag, ai: p.ai === "1", q: (p.q ?? "").trim() };
      const pg = Math.max(0, Math.min(10000, Number.parseInt(p.pg ?? "0", 10) || 0));
      const [list, head] = await Promise.all([d.ledgerQuery(tenant, f, { limit: 30, offset: pg * 30 }), d.ledgerHead(tenant)]);
      return [200, { total: list.total, page: pg, pageSize: 30, events: list.events.map((e) => ({ ...e, ok: domain.verifyOne(e) })), head }];
    }
    case "ledgerExport": {
      const f = { from: timeMs(p.from), type: p.type, system: p.system, provenance: p.provenance, dept: p.dept, flag: p.flag, ai: p.ai === "1", q: (p.q ?? "").trim() };
      const list = await d.ledgerQuery(tenant, f, { limit: 5000, offset: 0 });
      return [200, { total: list.total, limit: 5000, rows: list.events.map(domain.ledgerExportRow) }];
    }
    case "ledgerEvent": {
      const r = await d.event(tenant, str(p.id, 20));
      return r ? [200, { event: { ...r.event, ok: domain.verifyOne(r.event) }, related: r.related.map((e) => ({ id: e.id, type: e.type, summary: e.summary })) }] : [404, { error: "not_found" }];
    }
    case "coverage": return [200, domain.coverageView(s, p)];
    case "verify": return [200, { ...(await d.verification(tenant)), by: str(p.user, 20) }];
    case "oversight": return [200, domain.oversightView(s, p)];
    case "fairness": { const v = domain.fairnessView(s, p, a); return [v.error ? 422 : 200, v]; }
    case "adverse": return [200, domain.adverseView(s, p)];
    case "modelRisk": return [200, domain.modelRiskView(s, p)];
    case "sandbox": return [200, domain.sandboxView(s, p)];
    default: return [400, { error: "unknown_view" }];
  }
}

async function snapshot(d, ctx) {
  const { tenant, part, page: n, access } = ctx;
  switch (part) {
    case "core": return [200, await d.snapshotCore(tenant)];
    case "records": return [200, await d.snapshotRecords(tenant)];
    case "loans": return n == null ? [400, { error: "page_required" }] : [200, { page: n, loans: await d.snapshotLoans(tenant, n) }];
    case "events": return n == null ? [400, { error: "page_required" }] : [200, { page: n, events: await d.snapshotEvents(tenant, n) }];
    case "monitoring":
      if (!access.prot) return [403, { error: "forbidden", reason: "Protected monitoring data is restricted to authorized compliance roles." }];
      return [200, { rows: await d.snapshotMonitoring(tenant) }];
    default: return [400, { error: "unknown_part" }];
  }
}

/** Builds the handler. Dependencies are injectable for tests; production uses Postgres and the DB rate limiter. */
export function createHandler({ dataset = () => makeDataset({ domain }), limiter = rateLimit, cfg = config } = {}) {
  let ds = null;
  const get = () => (ds ??= dataset());
  return async function handler(req, res) {
  const requestId = newRequestId(req);
  try {
    if (req.method !== "GET") { res.setHeader("allow", "GET"); return reply(res, 405, { error: "method_not_allowed", requestId }); }
    const ctx = requestContext(req, cfg());
    if (ctx.error) { const [status, error, message] = ctx.error; return reply(res, status, { error, message, requestId }); }
    if (!(await limiter("data:" + clientIp(req), 600, 60))) { res.setHeader("retry-after", "60"); return reply(res, 429, { error: "rate_limited", requestId }); }
    const [status, body] = ctx.op === "view" ? await view(get(), ctx) : ctx.op === "snapshot" ? await snapshot(get(), ctx) : [400, { error: "unknown_op" }];
    return reply(res, status, { ...body, requestId, tenant: ctx.tenant });
  } catch (e) {
    if (e instanceof DatasetError) return reply(res, e.status, { error: e.code, message: e.message, requestId });
    log("error", "data endpoint failed", { requestId, error: e });
    return reply(res, e?.status === 503 ? 503 : 500, { error: e?.status === 503 ? "service_unavailable" : "internal_error", requestId });
  }
  };
}

export default createHandler();
