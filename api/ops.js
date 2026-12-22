// GET  /api/ops?op=status    public service status: overall and component states only. &strict=1 answers 503 on an outage,
//                            for uptime monitors that look only at the HTTP status.
// GET  /api/ops?op=overview  alerts and job runs for the operations page (see authorizeOperationsView)
// GET  /api/ops?op=export    audit, ledger and alert records as newline-delimited JSON; system_admin API key
// GET  /api/ops?op=evidence-package  the ledger up to a signed checkpoint, as files that openssl can check; system_admin
//                            API key, or a signed-in person who may see the ledger, verify it and export. Nothing is stored.
// POST /api/ops              { "action": "archive_evidence_package" }: stores that package write-once; system_admin API key
// POST /api/ops              { "action": "requeue_dead_letters" | "acknowledge_dead_letters", "reason": "..." }; system_admin API key
import { HttpError, background, bearer, clientIp, monitorTraffic, newRequestId, readRawBody, requireJsonContentType, send, strictJsonParse } from "../server/http.js";
import { identifyCaller } from "../server/auth.js";
import { optionalSession, permissionProblem } from "../server/session.js";
import { authorizeOperator } from "../server/operator.js";
import { auditTenant, lookupApiKey, rateLimit } from "../server/store.js";
import { withTenant } from "../server/db.js";
import { log, redactString } from "../server/log.js";
import { checkDeadLetters } from "../server/ops/conditions.js";
import { ExportError, exportPage, LOG_SCHEMA, parseExport } from "../server/ops/export.js";
import { operationsView, publicStatus } from "../server/ops/status.js";
import { ArchiveError } from "../server/evidence/archive.js";
import { archivePackage, buildPackage, PackageError } from "../server/evidence/package.js";

/**
 * Who may read the operations view, and what it includes. All of that is decided here.
 *   API key   reader or system_admin: that key's institution
 *   session   a role with view_admin: the session's institution
 * The institution never comes from the request. Platform rows (job runs, server error totals) belong to whoever runs
 * LendTrace, and no such role exists yet, so institutions do not get them. Demo sessions do, to show the page.
 */
export async function authorizeOperationsView(req, { lookup = lookupApiKey, session = optionalSession } = {}) {
  const token = bearer(req);
  if (token) {
    const auth = await identifyCaller(token, lookup, { allowedRoles: ["reader", "system_admin"] });
    return auth.ok ? { ok: true, tenant: auth.tenant, platform: false, access: "api-key" } : auth;
  }
  const s = await session(req);
  if (!s) return { ok: false, status: 401, code: "authentication_required" };
  const problem = permissionProblem(s, "view_admin");
  if (problem) return { ok: false, status: 403, code: problem.code };
  return { ok: true, tenant: s.tenant, platform: s.isDemo, access: s.isDemo ? "demo" : "session" };
}

/** Export and actions: a system_admin key, and only for that key's tenant. CRON_SECRET has no tenant, so it is refused. */
async function authorizeTenantOperator(req) {
  const op = await authorizeOperator(req);
  return op.ok && !op.tenant ? { ok: false, status: 403, code: "tenant_key_required" } : op;
}

/**
 * The evidence package is the institution's whole ledger, and it has to hold every event as it was hashed. That includes
 * what people wrote in recorded actions, so a session needs the right to read all of it: complaints and loan-level
 * monitoring data too. A system_admin key may fetch it for the institution's own systems.
 */
export const PACKAGE_PERMS = ["view_ledger", "verify_integrity", "export_reports", "view_complaints", "view_protected"];
export async function authorizeEvidencePackage(req, { session = optionalSession } = {}) {
  if (bearer(req)) return authorizeTenantOperator(req);
  const s = await session(req);
  if (!s) return { ok: false, status: 401, code: "authentication_required" };
  const problem = PACKAGE_PERMS.map((p) => permissionProblem(s, p)).find(Boolean);
  return problem ? { ok: false, status: 403, code: problem.code } : { ok: true, tenant: s.tenant, actor: "session:" + s.user };
}

function queryOf(req) {
  const out = {};
  for (const [k, v] of new URL(req.url, "http://localhost").searchParams) if (!Object.hasOwn(out, k)) out[k] = v.slice(0, 120);
  return out;
}

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  const unauthorized = (a) => send(res, a.status, { error: a.code, requestId }, a.status === 401 ? { "www-authenticate": "Bearer" } : {});
  try {
    const q = queryOf(req);
    if (req.method === "GET" && q.op === "status") {
      const s = await publicStatus();
      return send(res, q.strict === "1" && s.status === "outage" ? 503 : 200, s, { "cache-control": q.strict === "1" ? "no-store" : "public, max-age=15, s-maxage=30, stale-while-revalidate=60" });
    }
    if (req.method !== "GET" && req.method !== "POST") return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, POST" });
    if (!(await rateLimit("ops:" + clientIp(req), 60, 60))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "60" });

    if (req.method === "GET" && q.op === "overview") {
      const a = await authorizeOperationsView(req);
      if (!a.ok) return unauthorized(a);
      return send(res, 200, { requestId, access: a.access, ...(await operationsView(a)) });
    }

    if (req.method === "GET" && q.op === "export") {
      const op = await authorizeTenantOperator(req);
      if (!op.ok) return unauthorized(op);
      const params = parseExport(q, op.tenant);
      const page = await exportPage(op.tenant, params);
      // Reading the log is itself logged, once an hour per key and stream; every call would make a polling reader feed itself.
      background(async () => { if (await rateLimit(`ops-export:${op.actor}:${params.stream}`, 1, 3600)) await auditTenant(op.tenant, { channel: "admin", decision: "info", reason: `log export read: ${params.stream}`, requestId, actor: op.actor }); });
      res.statusCode = 200;
      res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("x-lendtrace-schema", LOG_SCHEMA);
      res.setHeader("x-lendtrace-next-cursor", page.nextCursor);
      res.setHeader("x-lendtrace-has-more", String(page.hasMore));
      res.end(page.records.map((r) => JSON.stringify(r) + "\n").join(""));
      return monitorTraffic();
    }

    if (req.method === "GET" && q.op === "evidence-package") {
      const op = await authorizeEvidencePackage(req);
      if (!op.ok) return unauthorized(op);
      if (!(await rateLimit("evidence-package:" + clientIp(req), 10, 60))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "60" });
      const p = await buildPackage(op.tenant);
      background(() => auditTenant(op.tenant, { channel: "admin", decision: "info", reason: `evidence package exported: events ${p.manifest.firstSequence} to ${p.manifest.lastSequence}`, requestId, actor: op.actor }));
      res.statusCode = 200;
      res.setHeader("content-type", "application/gzip");
      res.setHeader("content-disposition", `attachment; filename="${p.name}"`);
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("x-lendtrace-sha256", p.sha256);
      res.end(p.bytes);
      return monitorTraffic();
    }

    if (req.method === "POST") {
      const op = await authorizeTenantOperator(req);
      if (!op.ok) return unauthorized(op);
      requireJsonContentType(req);
      const body = strictJsonParse(await readRawBody(req, 2048));
      if (body.action === "archive_evidence_package") {
        if (!(await rateLimit("evidence-archive:" + op.tenant, 10, 3600))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "3600" });
        const p = await archivePackage(op.tenant);
        background(() => auditTenant(op.tenant, { channel: "admin", decision: "info", reason: `evidence package archived: events ${p.manifest.firstSequence} to ${p.manifest.lastSequence}`, requestId, actor: op.actor }));
        return send(res, 200, { requestId, action: body.action, ...p });
      }
      const action = body.action === "requeue_dead_letters" ? "requeued" : body.action === "acknowledge_dead_letters" ? "acknowledged" : null;
      const reason = typeof body.reason === "string" ? redactString(body.reason.replace(/[\u0000-\u001f\u007f]+/g, " ").toWellFormed().trim()).slice(0, 200) : "";
      if (!action || reason.length < 3) throw new HttpError(400, "invalid_request", "Body must be { action: 'requeue_dead_letters' | 'acknowledge_dead_letters', reason: string }");
      const reviewed = await withTenant("ops", op.tenant, async (c) => (await c.query("SELECT lt.ops_review_dead_letters($1, $2, $3) AS n", [action, op.actor, reason])).rows[0].n);
      background(() => checkDeadLetters(op.tenant));
      log("warn", "dead letters reviewed", { requestId, action, count: reviewed, actor: op.actor });
      return send(res, 200, { requestId, action, reviewed, next: action === "requeued" && reviewed ? "Run /api/jobs/worker to process them now, or wait for the daily run." : undefined });
    }
    return send(res, 400, { error: "unknown_op", requestId });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message !== e.code ? e.message : undefined, requestId });
    if (e instanceof PackageError) return send(res, e.code.startsWith("archive_") ? 503 : 409, { error: e.code, requestId });
    if (e instanceof ArchiveError) return send(res, 502, { error: "archive_failed", code: e.code, requestId });
    if (e instanceof ExportError) return send(res, 400, { error: e.code, requestId });
    log("error", "ops endpoint failed", { requestId, error: e });
    return send(res, e?.status === 503 ? 503 : 500, { error: e?.status === 503 ? "service_unavailable" : "internal_error", requestId });
  }
}
