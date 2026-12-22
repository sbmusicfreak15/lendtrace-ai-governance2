// GET  /api/connector — connector status, recent ledger events, chain verification and ingest decisions for one tenant.
//      Auth: reader / system_admin API key (its tenant), or a signed-in person with ledger access (their tenant).
// POST /api/connector — kill switch. Body { enabled: boolean, scope: "tenant" | "global" }.
//      Tenant scope: system_admin key for that tenant, or a signed-in system administrator with active administrator
//      access (recorded in lt.admin_audit; not available to demo sessions, which share the synthetic tenants).
//      Global scope: platform operator (CRON_SECRET) only.
//      Takes effect on the next request; no redeploy.
import { config } from "../server/config.js";
import { HttpError, background, bearer, clientIp, newRequestId, readRawBody, requireJsonContentType, send, strictJsonParse } from "../server/http.js";
import { identifyCaller } from "../server/auth.js";
import { authorizeOperator } from "../server/operator.js";
import { connectorStatus, lookupApiKey, rateLimit, setConnectorEnabled, verifyAndCheckpoint } from "../server/store.js";
import { evidenceStatus } from "../server/evidence/status.js";
import { withRole } from "../server/db.js";
import { FIELD_MAP } from "../server/encompass/fields.js";
import { NOT_SUPPLIED } from "../server/encompass/mapping.js";
import { noteVerification } from "../server/ops/conditions.js";
import { log } from "../server/log.js";
import { recordAdminAudit, requireAdminPermission, requirePermission, requireSameOrigin, requireSession } from "../server/session.js";

/** The kill switch from the browser: tenant scope only, with elevation, and recorded with the change itself. */
async function browserSwitch(req, res, requestId) {
  requireSameOrigin(req);
  const session = await requireSession(req);
  await requireAdminPermission(session, "manage_connector", { action: "connector.switch", requestId });
  if (session.isDemo) throw new HttpError(403, "demo_restricted", "The demo connector is shared by every visitor, so it cannot be paused from a demo session.");
  requireJsonContentType(req);
  const body = strictJsonParse(await readRawBody(req, 1024));
  if (typeof body.enabled !== "boolean" || (body.scope ?? "tenant") !== "tenant") throw new HttpError(400, "invalid_request", "Send { enabled: true or false }. The global switch belongs to the platform operator.");
  await setConnectorEnabled(session.tenant, body.enabled, "session:" + session.user,
    (c) => recordAdminAudit(c, session, { action: "connector.switch", target: session.tenant, detail: { enabled: body.enabled }, requestId }));
  log("warn", "connector switch changed", { requestId, scope: "tenant", enabled: body.enabled, actor: "session" });
  return send(res, 200, { requestId, scope: "tenant", enabled: body.enabled });
}

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  const cfg = config();
  try {
    if (!(await rateLimit("connector:" + clientIp(req), 60, 60))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "60" });

    if (req.method === "GET") {
      let tenant; let access;
      const token = bearer(req);
      if (token) {
        const auth = await identifyCaller(token, lookupApiKey, { allowedRoles: ["reader", "system_admin"] });
        if (!auth.ok) return send(res, auth.status, { error: auth.code, requestId });
        tenant = auth.tenant; access = "api-key";
      } else {
        const session = await requireSession(req);
        requirePermission(session, "view_ledger");
        tenant = session.tenant; access = session.isDemo ? "demo session" : "session";
      }

      const [status, integrity, evidence, migrations] = await Promise.all([
        connectorStatus(tenant),
        verifyAndCheckpoint(tenant, { write: false, mode: "incremental", maxMs: 8000 }), // docs/EVIDENCE.md, section 2, says what this covers
        evidenceStatus(tenant),
        withRole("app", async (c) => (await c.query("SELECT max(version) AS head, count(*)::int AS n FROM lt.schema_migrations")).rows[0]),
      ]);
      background(() => noteVerification(tenant, integrity)); // opens or closes the verification alert after the response
      return send(res, 200, {
        requestId, tenant, access,
        connector: { mode: cfg.encompass.mode, enabledByEnv: cfg.encompass.enabledByEnv, enabledInDatabase: status.enabled, apiHost: cfg.encompass.apiHost },
        database: { migrations, runtimeRoles: ["lt_app", "lt_ingest", "lt_fairlending", "lt_auth", "lt_actions"], rowLevelSecurity: true },
        queue: { jobs: status.jobs, deadLetters: status.deadLetters, receipts: status.receipts, recentJobs: status.recentJobs },
        ledger: { events: status.events, ...integrity, evidence },
        audit: status.audit,
        mapping: { fields: Object.fromEntries(Object.entries(FIELD_MAP).map(([k, v]) => [k, { fieldId: v.id, confirmed: v.confirmed, note: v.note }])), notSupplied: NOT_SUPPLIED },
      });
    }

    if (req.method === "POST") {
      if (!bearer(req)) return await browserSwitch(req, res, requestId);
      const op = await authorizeOperator(req);
      if (!op.ok) return send(res, op.status, { error: op.code, requestId });
      const body = strictJsonParse(await readRawBody(req, 1024));
      if (typeof body.enabled !== "boolean" || !["tenant", "global"].includes(body.scope)) throw new HttpError(400, "invalid_request", "Body must be { enabled: boolean, scope: 'tenant' | 'global' }");
      if (body.scope === "global") {
        if (op.actor !== "cron") return send(res, 403, { error: "global_switch_requires_platform_operator", requestId });
        await setConnectorEnabled(null, body.enabled, op.actor);
      } else {
        if (!op.tenant) return send(res, 400, { error: "tenant_scope_requires_tenant_key", requestId });
        await setConnectorEnabled(op.tenant, body.enabled, op.actor);
      }
      log("warn", "connector switch changed", { requestId, scope: body.scope, enabled: body.enabled, actor: op.actor });
      return send(res, 200, { requestId, scope: body.scope, enabled: body.enabled });
    }
    return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "GET, POST" });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message !== e.code ? e.message : undefined, requestId });
    log("error", "connector endpoint failed", { requestId, error: e });
    return send(res, e?.status === 503 ? 503 : 500, { error: e?.status === 503 ? "service_unavailable" : "internal_error", requestId });
  }
}
