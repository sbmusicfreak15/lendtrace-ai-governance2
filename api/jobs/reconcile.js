// GET|POST /api/jobs/reconcile — compares Encompass's webhook event history with received notifications and
// enqueues anything missed. Encompass discards a notification after four failed deliveries, so this is the backstop.
import { config } from "../../server/config.js";
import { newRequestId, send } from "../../server/http.js";
import { authorizeOperator } from "../../server/operator.js";
import { reconcile, runDueJobs } from "../../server/encompass/connector.js";
import { log } from "../../server/log.js";

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  if (req.method !== "GET" && req.method !== "POST") return send(res, 405, { error: "method_not_allowed", requestId });
  try {
    const op = await authorizeOperator(req);
    if (!op.ok) return send(res, op.status, { error: op.code, requestId });
    if (!config().encompass.enabledByEnv) return send(res, 503, { error: "connector_disabled", requestId });
    const summary = await reconcile({ hours: 24, tenant: op.tenant });
    const jobs = await runDueJobs({ tenant: op.tenant, maxJobs: 10, budgetMs: 30_000 });
    return send(res, 200, { requestId, actor: op.actor, reconciliation: summary, jobs });
  } catch (e) {
    log("error", "reconcile failed", { requestId, error: e });
    return send(res, 500, { error: "internal_error", requestId });
  }
}
