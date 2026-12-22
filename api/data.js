// GET /api/data — read-only access to the synthetic dataset and the actions recorded over it. POST only for op=analysis and op=document.
//   ?op=view&name=<view>&...               server-computed page views (analytics, reconstruction, reports run here)
//   ?op=analysis&part=list|run|reproduce   saved fair-lending regression runs; POST ?op=analysis saves one (server/analysis.js)
//   ?op=document|documents|document-file   reports and evidence packages as PDF, prepared in the background (server/documents)
// There is no way to download the dataset: every view returns what one page shows.
// The tenant and role come from the session (server/session.js) and from nothing else: a tenant or role in the query,
// a header or a body is ignored. VIEW_PERMS (src/data/views.ts) decides who may use a view, and
// scopeState (src/data/scope.ts) cuts the records down to the role before any view or report is computed from them.
// Every query runs as lt_app with the tenant set for the transaction (RLS); monitoring data only via lt_fairlending.
import { HttpError, clientIp, monitorTraffic, newRequestId } from "../server/http.js";
import { rateLimit } from "../server/store.js";
import { log } from "../server/log.js";
import { makeDataset, DatasetError } from "../server/dataset.js";
import { requireSameOrigin, requireSession } from "../server/session.js";
import { DOCUMENT_OPS, documentOperation } from "../server/documents/api.js";
import { roleState } from "../server/roleState.js";
import { workspaceView } from "../server/workspaceViews.js";
import * as domain from "../server/generated/domain.mjs";
import { makeAnalysis } from "../server/analysis.js";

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
  monitorTraffic();
}

const str = (v, max = 80) => (typeof v === "string" ? v.slice(0, max) : Array.isArray(v) ? String(v[0] ?? "").slice(0, max) : "");

const timeMs = (v) => { const n = Number(v); return n > 0 && n <= 8.64e15 ? n : 0; }; // the range of a JavaScript date

/** The request, with the tenant, role and person taken from the session only. Exported for tests. */
export function requestContext(req, session) {
  const q = req.query ?? Object.fromEntries(new URL(req.url, "http://x").searchParams);
  const params = {};
  for (const [k, v] of Object.entries(q)) if (!["op", "name", "part", "tenant", "role"].includes(k)) params[k] = str(v, 120);
  // Postgres refuses these, which would be answered as a server error. Anyone can send them, and server errors raise an
  // operator alert and mark the public status degraded, so they must be the caller's error.
  if ([...Object.values(q).flat(), ...Object.values(params)].some((v) => /[\u0000-\u001f\u007f]/.test(String(v)) || !String(v).isWellFormed())) throw new HttpError(400, "invalid_parameter", "A parameter contains characters that are not allowed");
  if (params.from && !(Math.abs(Number(params.from)) <= 8.64e15 || Number.isNaN(Number(params.from)))) throw new HttpError(400, "invalid_parameter", "from is out of range");
  return { tenant: session.tenant, role: session.role, user: session.user, userName: session.userName, isDemo: session.isDemo === true, access: domain.accessFor(session.role), op: str(q.op, 20), name: str(q.name, 40), part: str(q.part, 20), params };
}

async function view(d, ctx) {
  const { tenant, name, params: p, access: a } = ctx;
  const denied = domain.viewAccess(ctx.role, name);
  if (denied) return [403, { error: "forbidden", reason: denied }];
  const { entry, s, hidden, events } = await roleState(d, tenant, ctx.role, name, p);
  const filters = { from: timeMs(p.from), type: p.type, system: p.system, provenance: p.provenance, dept: p.dept, flag: p.flag, chain: p.chain, ai: p.ai === "1", q: (p.q ?? "").trim(), hideGroups: !a.prot, restricted: { cases: [...hidden], fair: !a.agg } };
  // In the ledger a restricted record stays listed, without its content. Elsewhere it is left out (events()).
  const listed = (e) => { const x = domain.scopeEvent(e, hidden, ctx.role); return { ...x, ok: domain.verifyOne(e) }; };
  switch (name) {
    case "overview": return [200, domain.overviewView(s, p)];
    case "loans": return [200, domain.loansView(s, p, a)];
    case "loansCsv": return [200, domain.loansCsvView(s, p, a)];
    case "loan": {
      const id = str(p.id, 40); const v = domain.loanView(s, id, events(await d.eventsForLoan(tenant, id)), a);
      return v ? [200, v] : [404, { error: "not_found" }];
    }
    case "loanCompare": { const v = domain.loanCompareView(s, str(p.id, 40), p, a); return v ? [200, v] : [404, { error: "not_found" }]; }
    case "ledgerEvents": {
      const pg = Math.max(0, Math.min(10000, Number.parseInt(p.pg ?? "0", 10) || 0));
      const [list, head] = await Promise.all([d.ledgerQuery(tenant, filters, { limit: 30, offset: pg * 30 }), d.ledgerHead(tenant)]);
      return [200, { total: list.total, page: pg, pageSize: 30, events: list.events.map(listed), head }];
    }
    case "ledgerExport": {
      const list = await d.ledgerQuery(tenant, filters, { limit: 5000, offset: 0 });
      return [200, { total: list.total, limit: 5000, rows: list.events.map((e) => domain.ledgerExportRow(domain.scopeEvent(e, hidden, ctx.role))) }];
    }
    case "ledgerEvent": {
      const r = await d.event(tenant, str(p.id, 40)); if (!r) return [404, { error: "not_found" }];
      const open = !domain.eventRestricted(r.event, hidden, ctx.role);
      return [200, { event: listed(r.event),
        related: open ? events(r.related).map((e) => ({ id: e.id, type: e.type, summary: e.summary })) : [] }];
    }
    case "coverage": return [200, domain.coverageView(s, p)];
    case "verify": return [200, { ...(await d.verification(tenant)), database: await d.databaseVerification(tenant), by: ctx.user }];
    case "oversight": return [200, domain.oversightView(s, p)];
    case "fairness": { const v = domain.fairnessView(s, p, a); return [v.error ? 422 : 200, v]; }
    case "adverse": return [200, domain.adverseView(s, p)];
    case "modelRisk": return [200, domain.modelRiskView(s, p)];
    case "sandbox": return [200, domain.sandboxView(s, p, a)];
    default: return (await workspaceView(d, ctx, { s, entry, hidden, events })) ?? [400, { error: "unknown_view" }];
  }
}

/** Builds the handler. Dependencies are injectable for tests; production uses Postgres and the DB rate limiter. */
export function createHandler({ dataset = () => makeDataset({ domain }), limiter = rateLimit, session = requireSession, withTenant } = {}) {
  let ds = null;
  const get = () => (ds ??= dataset());
  const analysis = (ctx, req) => makeAnalysis({ dataset: get(), withTenant, limiter })(ctx, req);
  return async function handler(req, res) {
  const requestId = newRequestId(req);
  try {
    const q = req.query ?? Object.fromEntries(new URL(req.url, "http://x").searchParams);
    const document = DOCUMENT_OPS.has(q.op); const post = req.method === "POST" && (document || q.op === "analysis");
    if (req.method !== "GET" && !post) { res.setHeader("allow", "GET"); return reply(res, 405, { error: "method_not_allowed", requestId }); }
    if (post) requireSameOrigin(req);
    const who = await session(req); const ctx = requestContext(req, who);
    if (!(await limiter("data:" + clientIp(req), 600, 60))) { res.setHeader("retry-after", "60"); return reply(res, 429, { error: "rate_limited", requestId }); }
    if (document) {
      const out = await documentOperation(req, res, q.op, q, who);
      return out ? reply(res, out[0], { ...out[1], requestId, tenant: ctx.tenant, role: ctx.role }) : monitorTraffic();
    }
    const [status, body] = ctx.op === "view" ? await view(get(), ctx) : ctx.op === "analysis" ? await analysis(ctx, req) : [400, { error: "unknown_op" }];
    return reply(res, status, { ...body, requestId, tenant: ctx.tenant, role: ctx.role });
  } catch (e) {
    if (e instanceof HttpError) return reply(res, e.status, { error: e.code, message: e.message, requestId });
    if (e instanceof DatasetError) return reply(res, e.status, { error: e.code, message: e.message, requestId });
    log("error", "data endpoint failed", { requestId, error: e });
    return reply(res, e?.status === 503 ? 503 : 500, { error: e?.status === 503 ? "service_unavailable" : "internal_error", requestId });
  }
  };
}

export default createHandler();
