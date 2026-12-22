// GET /api/health — liveness plus non-secret configuration flags. Never returns secret values.
import { config } from "../server/config.js";
import { clientIp, send } from "../server/http.js";
import { memoryLimit } from "../server/limits.js";
import { withRole } from "../server/db.js";
import { webhookState } from "../server/ops/webhook.js";

// The database is asked at most every 10 seconds per instance, however many callers there are. An address that calls more
// than once a second gets 429. Both are kept in memory, so this endpoint still answers when the database does not.
const calls = memoryLimit({ limit: 60, windowMs: 60_000 });
let probe = null;
export function databaseState(cfg, now = Date.now(), read = withRole) {
  if (!cfg.hasDatabase || !cfg.hasMasterKey) return Promise.resolve({ configured: cfg.hasDatabase });
  if (!probe || now - probe.at > 10_000) {
    probe = { at: now, value: read("app", async (c) => (await c.query("SELECT current_user AS role, max(version) AS head FROM lt.schema_migrations")).rows[0])
      .then((r) => ({ configured: true, reachable: true, connectedAs: r.role, migrationsHead: r.head }), () => ({ configured: true, reachable: false })) };
  }
  return probe.value;
}

export default async function handler(req, res) {
  const wait = calls.hit(clientIp(req));
  if (wait) return send(res, 429, { error: "rate_limited" }, { "retry-after": String(wait) });
  const cfg = config();
  const database = await databaseState(cfg);
  send(res, 200, {
    service: "lendtrace", status: "ok", environment: cfg.vercelEnv,
    mode: cfg.encompass.mode === "mock" ? "prototype (synthetic data, mock Encompass)" : "live Encompass connector",
    database,
    connector: { mode: cfg.encompass.mode, enabledByEnv: cfg.encompass.enabledByEnv },
    secretsConfigured: { masterKey: cfg.hasMasterKey, cronSecret: Boolean(process.env.CRON_SECRET && process.env.CRON_SECRET.length >= 16), alertWebhook: webhookState() === "ready" },
    demoMode: cfg.demoMode,
    time: new Date().toISOString(),
  });
}
