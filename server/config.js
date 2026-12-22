// Runtime configuration. Read from environment variables at call time (never cached secrets in module scope).
// Secret values are never logged or returned by any endpoint; only presence flags are.

export class ConfigError extends Error {
  constructor(message) { super(message); this.name = "ConfigError"; this.status = 503; }
}

// Hosts the Encompass client may ever call. Configuration can only choose among these (SSRF allowlist).
export const ENCOMPASS_HOSTS = Object.freeze(["api.elliemae.com", "int.api.ellielabs.com"]);

export const LIMITS = Object.freeze({
  webhookBodyBytes: 64 * 1024,
  ingestBodyBytes: 512 * 1024,
  ingestMaxEvents: 500,
  apiResponseBytes: 2 * 1024 * 1024,
  outboundTimeoutMs: 8000,
  maxJobAttempts: 5,
});

export function config() {
  const e = process.env;
  const mode = e.LT_ENCOMPASS_MODE === "live" ? "live" : "mock";
  const host = e.LT_ENCOMPASS_API_HOST || "api.elliemae.com";
  return {
    vercelEnv: e.VERCEL_ENV || "development",
    // Demo conveniences (validate-only ingest without a key, read-only demo feed, mock webhook sender).
    // Never active in live mode.
    demoMode: e.LT_DEMO_MODE === "on" && mode === "mock",
    demoTenant: "crfcu",
    encompass: {
      mode,
      // Deployment-level switch (needs a redeploy). The database switch (lt.connector_settings) needs none.
      enabledByEnv: e.LT_ENCOMPASS_ENABLED === "true",
      apiHost: host,
      apiHostAllowed: ENCOMPASS_HOSTS.includes(host),
      grantType: e.LT_ENCOMPASS_GRANT_TYPE === "client_credentials" ? "client_credentials" : "password",
      instanceId: e.LT_ENCOMPASS_INSTANCE_ID || "",
      maxEventAgeSeconds: clampInt(e.LT_WEBHOOK_MAX_AGE_SECONDS, 60, 3600, 900),
      maxFutureSkewSeconds: 120,
      expectedEnvironment: e.LT_ENCOMPASS_ENVIRONMENT || (mode === "mock" ? "mock" : "prod"),
    },
    hasMasterKey: Boolean(e.LT_MASTER_KEY && e.LT_MASTER_KEY.length >= 32),
    hasDatabase: Boolean(e.DATABASE_URL),
  };
}

// The one origin sign-in may return to. It comes from configuration (LT_PUBLIC_ORIGIN) or, on the production
// deployment, from Vercel's own system variable; never from a request header. Null when it is not known.
export function publicOrigin(e = process.env) {
  const raw = e.LT_PUBLIC_ORIGIN || (e.VERCEL_ENV === "production" && e.VERCEL_PROJECT_PRODUCTION_URL ? "https://" + e.VERCEL_PROJECT_PRODUCTION_URL : "");
  if (!raw) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) return null;
  const local = !e.VERCEL && u.protocol === "http:" && isLocalHostname(u.hostname);
  return u.protocol === "https:" || local ? u.origin : null;
}
export const isLocalHostname = (h) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";

// Webhook signing keys, by Elli-SubscriptionId. Live: LT_ENCOMPASS_SIGNING_KEYS = {"<subscriptionId>": ["key1", "key2"]}
// (two keys allow rotation). Mock: one key derived from the master key for the mock subscription.
export function signingKeysFor(subscriptionId, deriveMockKey) {
  const { encompass } = config();
  if (!subscriptionId || typeof subscriptionId !== "string" || subscriptionId.length > 100) return [];
  if (encompass.mode === "mock") return subscriptionId === "sub-mock-0001" ? [deriveMockKey()] : [];
  let map = {};
  try { map = JSON.parse(process.env.LT_ENCOMPASS_SIGNING_KEYS || "{}"); } catch { return []; }
  if (!map || typeof map !== "object" || Array.isArray(map)) return [];
  const v = Object.prototype.hasOwnProperty.call(map, subscriptionId) ? map[subscriptionId] : null;
  const keys = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  return keys.filter((k) => typeof k === "string" && k.length >= 16);
}

// Live Encompass API credentials for the single configured instance. Never returned to callers.
export function encompassCredentials() {
  const e = process.env;
  return {
    clientId: e.LT_ENCOMPASS_CLIENT_ID || "",
    clientSecret: e.LT_ENCOMPASS_CLIENT_SECRET || "",
    username: e.LT_ENCOMPASS_USERNAME || "",
    password: e.LT_ENCOMPASS_PASSWORD || "",
  };
}

function clampInt(v, min, max, dflt) {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
}
