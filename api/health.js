// GET /api/health — liveness plus non-secret configuration flags. Never returns secret values.
import { config } from "../server/config.js";
import { send } from "../server/http.js";
import { withRole } from "../server/db.js";
import { webhookState } from "../server/ops/webhook.js";

export default async function handler(req, res) {
  const cfg = config();
  let database = { configured: cfg.hasDatabase };
  if (cfg.hasDatabase && cfg.hasMasterKey) {
    try {
      const r = await withRole("app", async (c) => (await c.query("SELECT current_user AS role, max(version) AS head FROM lt.schema_migrations")).rows[0]);
      database = { configured: true, reachable: true, connectedAs: r.role, migrationsHead: r.head };
    } catch {
      database = { configured: true, reachable: false };
    }
  }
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
