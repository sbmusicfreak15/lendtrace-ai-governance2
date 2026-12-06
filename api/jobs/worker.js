// GET|POST /api/jobs/worker — drains due connector jobs and writes signed ledger checkpoints.
// Called by Vercel Cron (Bearer CRON_SECRET) or an operator with a system_admin API key (own tenant only).
import { newRequestId, send } from "../../server/http.js";
import { authorizeOperator } from "../../server/operator.js";
import { runDueJobs } from "../../server/encompass/connector.js";
import { verifyAndCheckpoint } from "../../server/store.js";
import { withRole } from "../../server/db.js";
import { log } from "../../server/log.js";

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  if (req.method !== "GET" && req.method !== "POST") return send(res, 405, { error: "method_not_allowed", requestId });
  try {
    const op = await authorizeOperator(req);
    if (!op.ok) return send(res, op.status, { error: op.code, requestId });
    const jobs = await runDueJobs({ tenant: op.tenant, maxJobs: 25, budgetMs: 40_000 });
    const tenants = op.tenant ? [op.tenant] : await withRole("app", async (c) => (await c.query("SELECT id FROM lt.tenants ORDER BY id")).rows.map((r) => r.id));
    const checkpoints = [];
    for (const t of tenants) {
      const r = await verifyAndCheckpoint(t, { write: true });
      checkpoints.push({ tenant: t, chainOk: r.verification.ok, headSeq: r.verification.headSeq, wrote: Boolean(r.wroteCheckpoint), firstBadSeq: r.verification.firstBadSeq });
      if (!r.verification.ok) log("error", "ledger verification failed", { tenant: t, seq: r.verification.firstBadSeq, reason: r.verification.reason });
    }
    return send(res, 200, { requestId, actor: op.actor, jobs, checkpoints });
  } catch (e) {
    log("error", "worker failed", { requestId, error: e });
    return send(res, 500, { error: "internal_error", requestId });
  }
}
