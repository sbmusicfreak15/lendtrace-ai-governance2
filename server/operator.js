// Authorization for operator endpoints (worker, reconciliation, kill switch).
// Accepts either Vercel Cron's "Authorization: Bearer $CRON_SECRET" or a system_admin API key.
import { bearer } from "./http.js";
import { safeEqualString } from "./keys.js";
import { verifyApiKey } from "./auth.js";
import { lookupApiKey } from "./store.js";

export async function authorizeOperator(req) {
  const token = bearer(req);
  if (!token) return { ok: false, status: 401, code: "authentication_required" };
  const cron = process.env.CRON_SECRET;
  if (cron && cron.length >= 16 && safeEqualString(token, cron)) return { ok: true, actor: "cron", tenant: null };
  const auth = await verifyApiKey(token, lookupApiKey, { allowedRoles: ["system_admin"] });
  if (!auth.ok) return auth;
  return { ok: true, actor: "key:" + auth.prefix, tenant: auth.tenant };
}
