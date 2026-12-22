// Authorization for operator endpoints (worker, reconciliation, kill switch).
// Accepts either Vercel Cron's "Authorization: Bearer $CRON_SECRET" or a system_admin API key.
import { bearer, clientIp } from "./http.js";
import { memoryLimit } from "./limits.js";
import { safeEqualString } from "./keys.js";
import { identifyCaller } from "./auth.js";
import { lookupApiKey } from "./store.js";

// Ten refused keys a minute from one address, then the key is not even looked up until the minute is over. Vercel Cron
// is recognised before this, so a flood cannot keep the scheduled jobs from running.
export const REFUSED_PER_MINUTE = 10;
const refused = memoryLimit({ limit: REFUSED_PER_MINUTE, windowMs: 60_000 });

/** authorizeOperator() for endpoints that anyone can call and that have no other limit. */
export async function authorizeOperatorLimited(req) {
  const token = bearer(req); const address = clientIp(req);
  if (!token || isCron(token)) return authorizeOperator(req); // neither touches the database
  const wait = refused.waiting(address);
  if (wait) return { ok: false, status: 429, code: "rate_limited", retryAfter: wait };
  const op = await authorizeOperator(req);
  if (!op.ok) refused.hit(address);
  return op;
}

const isCron = (token) => {
  const cron = process.env.CRON_SECRET;
  return Boolean(cron && cron.length >= 16 && safeEqualString(token, cron));
};

export async function authorizeOperator(req) {
  const token = bearer(req);
  if (!token) return { ok: false, status: 401, code: "authentication_required" };
  if (isCron(token)) return { ok: true, actor: "cron", tenant: null };
  const auth = await identifyCaller(token, lookupApiKey, { allowedRoles: ["system_admin"] });
  if (!auth.ok) return auth;
  return { ok: true, actor: "key:" + auth.prefix, tenant: auth.tenant };
}
