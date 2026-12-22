// GET|POST /api/jobs/worker     drains due connector jobs, verifies the ledgers and writes signed checkpoints
// GET|POST /api/jobs/reconcile  compares Encompass's event history with received notifications
// Called by Vercel Cron (Bearer CRON_SECRET) or an operator with a system_admin API key (own tenant only).
// What each job does is listed in server/jobs/registry.js. Every run is recorded in lt.ops_job_runs.
import { newRequestId, send } from "../../server/http.js";
import { authorizeOperatorLimited } from "../../server/operator.js";
import { JOBS } from "../../server/jobs/registry.js";
import { runJob } from "../../server/jobs/run.js";
import { log } from "../../server/log.js";

export function jobName(req) {
  const name = req.query?.job ?? new URL(req.url, "http://localhost").pathname.split("/").filter(Boolean).pop();
  return typeof name === "string" && Object.hasOwn(JOBS, name) ? name : null;
}

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  if (req.method !== "GET" && req.method !== "POST") return send(res, 405, { error: "method_not_allowed", requestId });
  try {
    const op = await authorizeOperatorLimited(req);
    if (!op.ok) return send(res, op.status, { error: op.code, requestId }, op.retryAfter ? { "retry-after": String(op.retryAfter) } : {});
    const job = jobName(req);
    if (!job) return send(res, 404, { error: "unknown_job", requestId });
    const r = await runJob(job, JOBS[job], { tenant: op.tenant, actor: op.actor, requestId });
    const failed = r.duties.filter((d) => d.outcome === "failed").map((d) => d.name);
    // As before, a disabled connector answers 503. Any other duties of the job have still run.
    const disabled = r.duties.some((d) => d.code === "connector_disabled");
    const status = failed.length ? 500 : disabled ? 503 : 200;
    return send(res, status, { requestId, actor: op.actor, ...(failed.length ? { error: "duty_failed", failed } : disabled ? { error: "connector_disabled" } : {}), job, outcome: r.outcome, duties: r.duties, ...r.response });
  } catch (e) {
    log("error", "job failed", { requestId, error: e });
    return send(res, 500, { error: "internal_error", requestId });
  }
}
