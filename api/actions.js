// POST /api/actions — records one user action (a review, finding, incident step, policy change, import, ...).
//   Body: { type, payload, key, epoch?, dryRun? }   key: a UUID the browser generates per action, so a retry records once.
//   201 recorded · 200 same key again (original result) or an import check (dryRun) · 400 invalid · 401 no session
//   403 role, administrator access or cross-site · 409 key reused / workspace reset · 413 too large · 422 a business rule was not met · 429 limits
// Who acts, as which role and in which institution comes only from the session (server/session.js). Nothing in the body
// or in a header can choose a user, role, tenant, time or id. Demo visitors may record actions: they share the synthetic
// workspaces by design, within the limits in docs/ACTIONS.md, and those workspaces are reset every night.
import { clientIp, HttpError, newRequestId, readRawBody, requireJsonContentType, send, strictJsonParse } from "../server/http.js";
import { rateLimit } from "../server/store.js";
import { requireSameOrigin, requireSession } from "../server/session.js";
import { log } from "../server/log.js";
import { makeDataset } from "../server/dataset.js";
import { actionFailure, makeActions, sessionRef } from "../server/actions.js";
import * as domain from "../server/generated/domain.mjs";

/** Demo visitors act as one of the synthetic employees with that role; signed-in people keep their own id. */
const validIdentity = (i) => Boolean(i && typeof i.tenant === "string" && i.sessionId && domain.isRole(i.role) && i.role !== "external_examiner"
  && (i.isDemo ? domain.empById(i.user)?.role === i.role : /^[\x21-\x7e]{1,80}$/.test(String(i.user ?? ""))));

/** Builds the handler. Dependencies are injectable for tests. */
export function createHandler({ session = requireSession, dataset = () => makeDataset({ domain }), limiter = rateLimit, withTenant } = {}) {
  let actions = null;
  const get = () => (actions ??= makeActions({ dataset: dataset(), domain, ...(withTenant ? { withTenant } : {}) }));
  return async function handler(req, res) {
    const requestId = newRequestId(req);
    const tooMany = (message) => send(res, 429, { error: "rate_limited", message, requestId }, { "retry-after": "60" });
    try {
      if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed", requestId }, { allow: "POST" });
      requireSameOrigin(req);
      requireJsonContentType(req);
      const L = domain.WRITE_RATES;
      if (!(await limiter("act:ip:" + clientIp(req), L.perIp, 60))) return tooMany("Too many actions from this address. Wait a minute.");
      const who = await session(req);
      if (!validIdentity(who)) return send(res, 403, { error: "forbidden", message: "This account cannot record actions in this workspace.", requestId });
      const body = strictJsonParse(await readRawBody(req, domain.LIMITS.importBodyBytes), { maxDepth: 8 });
      if (body?.type !== "import.batch" && Number(JSON.stringify(body).length) > domain.LIMITS.bodyBytes) throw new HttpError(413, "payload_too_large");
      if (!(await limiter("act:s:" + sessionRef(who).slice(0, 32), L.perSession, 60))) return tooMany("You are recording actions very quickly. Wait a minute.");
      if (!(await limiter("act:t:" + who.tenant, L.perTenant, 60))) return tooMany("This shared workspace is busy. Wait a minute.");
      if (who.isDemo) {
        // New demo sessions are free, so the per-session limits alone let one visitor fill the workspace in seconds.
        const D = domain.DEMO_DAY_LIMITS; const used = "This address has reached today's limit for the shared demo workspace.";
        if (!(await limiter("act:day:" + clientIp(req), D.actions, 86_400))) return tooMany(used);
        if (body?.type === "import.batch" && !body.dryRun && !(await limiter("act:import-day:" + clientIp(req), D.imports, 86_400))) return tooMany(used);
      }
      const r = await get().record(who, body, { requestId });
      return send(res, r.status, { ...r.body, requestId });
    } catch (e) {
      const f = actionFailure(e, domain);
      if (f) return send(res, f.status, { ...f.body, requestId });
      log("error", "action endpoint failed", { requestId, error: e });
      return send(res, e?.status === 503 ? 503 : 500, { error: e?.status === 503 ? "service_unavailable" : "internal_error", message: "The action was not recorded.", requestId });
    }
  };
}

export default createHandler();
