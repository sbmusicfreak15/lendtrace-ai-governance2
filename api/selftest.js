// GET /api/selftest — runs the database and connector self-test against this deployment's own database branch.
// Available only when VERCEL_ENV is "preview" AND LT_SELFTEST_ENABLED=true (404 otherwise), and preview deployments
// sit behind Vercel deployment protection. Returns pass/fail per check; never returns secrets or row contents.
import { config } from "../server/config.js";
import { newRequestId, send } from "../server/http.js";
import { runSelftest } from "../server/selftest.js";
import { log } from "../server/log.js";

export default async function handler(req, res) {
  const requestId = newRequestId(req);
  const cfg = config();
  if (cfg.vercelEnv !== "preview" || process.env.LT_SELFTEST_ENABLED !== "true" || !cfg.hasDatabase || !cfg.hasMasterKey) {
    return send(res, 404, { error: "not_found", requestId });
  }
  if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed", requestId });
  try {
    const started = Date.now();
    const out = await runSelftest();
    return send(res, out.failed ? 500 : 200, { requestId, environment: cfg.vercelEnv, durationMs: Date.now() - started, ...out });
  } catch (e) {
    log("error", "selftest crashed", { requestId, error: e });
    return send(res, 500, { error: "selftest_crashed", message: String(e.message).slice(0, 200), requestId });
  }
}
