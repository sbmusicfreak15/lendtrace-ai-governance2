// GET  /api/connector — connector status, recent ledger events, chain verification and ingest decisions for one tenant.
//      Auth: reader / system_admin API key (its tenant), or demo mode (read-only, demo tenant only).
// POST /api/connector — kill switch. Body { enabled: boolean, scope: "tenant" | "global" }.
//      Tenant scope: system_admin key for that tenant. Global scope: platform operator (CRON_SECRET) only.
//      Takes effect on the next request; no redeploy.
import { config } from "../server/config.js";
import { HttpError, background, bearer, clientIp, newRequestId, readRawBody, send, strictJsonParse } from "../server/http.js";
import { verifyApiKey } from "../server/auth.js";
import { authorizeOperator } from "../server/operator.js";
import { connectorStatus, lookupApiKey, rateLimit, verifyAndCheckpoint } from "../server/store.js";
import { withRole, withTenant } from "../server/db.js";
import { FIELD_MAP } from "../server/encompass/fields.js";
import { NOT_SUPPLIED } from "../server/encompass/mapping.js";
import { noteVerification } from "../server/ops/conditions.js";
import { log } from "../server/log.js";

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  const cfg = config();
  try {
    if (!(await rateLimit("connector:" + clientIp(req), 60, 60))) return send(res, 429, { error: "rate_limited", requestId }, { "retry-after": "60" });

    if (req.method === "GET") {
      let tenant; let access;
      const token = bearer(req);
      if (token) {
        const auth = await verifyApiKey(token, lookupApiKey, { allowedRoles: ["reader", "system_admin"] });
        if (!auth.ok) return send(res, auth.status, { error: auth.code, requestId });
        tenant = auth.tenant; access = "api-key";
      } else if (cfg.demoMode) {
        tenant = cfg.demoTenant; access = "demo-read";
      } else return send(res, 401, { error: "authentication_required", requestId }, { "www-authenticate": "Bearer" });

      const [status, integrity, migrations] = await Promise.all([
        connectorStatus(tenant),
        verifyAndCheckpoint(tenant, { write: false }),
        withRole("app", async (c) => (await c.query("SELECT max(version) AS head, count(*)::int AS n FROM lt.schema_migrations")).rows[0]),
      ]);
      background(() => noteVerification(tenant, integrity)); // opens or closes the verification alert after the response
      return send(res, 200, {
        requestId, tenant, access,
        note: access === "demo-read" ? "Demo mode: read-only view of the synthetic demo tenant. Real deployments require an API key or SSO." : undefined,
        connector: { mode: cfg.encompass.mode, enabledByEnv: cfg.encompass.enabledByEnv, enabledInDatabase: status.enabled, apiHost: cfg.encompass.apiHost },
        database: { migrations, runtimeRoles: ["lt_app", "lt_ingest"], rowLevelSecurity: true },
        queue: { jobs: status.jobs, deadLetters: status.deadLetters, receipts: status.receipts, recentJobs: status.recentJobs },
        ledger: { events: status.events, ...integrity },
        audit: status.audit,
        mapping: { fields: Object.fromEntries(Object.entries(FIELD_MAP).map(([k, v]) => [k, { fieldId: v.id, confirmed: v.confirmed, note: v.note }])), notSupplied: NOT_SUPPLIED },
      });
    }

    if (req.method === "POST") {
      const op = await authorizeOperator(req);
      if (!op.ok) return send(res, op.status, { error: op.code, requestId });
      const body = strictJsonParse(await readRawBody(req, 1024));
      if (typeof body.enabled !== "boolean" || !["tenant", "global"].includes(body.scope)) throw new HttpError(400, "invalid_request", "Body must be { enabled: boolean, scope: 'tenant' | 'global' }");
      if (body.scope === "global") {
        if (op.actor !== "cron") return send(res, 403, { error: "global_switch_requires_platform_operator", requestId });
        await withRole("app", (c) => c.query("SELECT lt.set_connector_enabled('global', $1, $2)", [body.enabled, op.actor]));
      } else {
        if (!op.tenant) return send(res, 400, { error: "tenant_scope_requires_tenant_key", requestId });
        await withTenant("app", op.tenant, (c) => c.query("SELECT lt.set_connector_enabled($1, $2, $3)", [op.tenant, body.enabled, op.actor]));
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
