// Encompass Developer Connect client.
//  - Outbound calls go only to an allowlisted ICE host over HTTPS; redirects are refused (SSRF).
//  - URLs are built from a validated loan GUID, never taken from a webhook payload.
//  - OAuth token (lenders: password grant; ISV partners: client_credentials; scope "lp") is cached in memory
//    until shortly before expiry and refreshed once on a 401.
//  - Every call has a timeout and a response-size cap; responses are schema-validated.
import { ENCOMPASS_HOSTS, LIMITS, config, encompassCredentials } from "../config.js";
import { GUID_RE, validateConditions, validateEventHistory, validateFieldReader, validateMilestones } from "./notification.js";
import { fieldIdsToRequest } from "./fields.js";

export class UpstreamError extends Error {
  constructor(status, message, { retryable }) { super(message); this.name = "UpstreamError"; this.status = status; this.retryable = retryable; }
}
export class SsrfError extends Error {
  constructor(message) { super(message); this.name = "SsrfError"; this.retryable = false; }
}

export function assertAllowedUrl(urlString, allowedHosts = ENCOMPASS_HOSTS) {
  let u;
  try { u = new URL(urlString); } catch { throw new SsrfError("Outbound URL is not a valid absolute URL"); }
  if (u.protocol !== "https:") throw new SsrfError("Outbound URL must use https");
  if (u.username || u.password) throw new SsrfError("Outbound URL must not carry credentials");
  if (u.port && u.port !== "443") throw new SsrfError("Outbound URL must use the default port");
  if (!allowedHosts.includes(u.hostname)) throw new SsrfError(`Host ${u.hostname.slice(0, 60)} is not on the Encompass allowlist`);
  return u;
}

export function loanPath(loanGuid, suffix) {
  if (typeof loanGuid !== "string" || !GUID_RE.test(loanGuid)) throw new SsrfError("Loan id is not a GUID");
  const id = loanGuid.replace(/[{}]/g, "");
  return `/encompass/v3/loans/${encodeURIComponent(id)}${suffix}`;
}

// aborted rejects when the call's timeout fires, so a response body that stalls cannot hold the function open.
async function readBounded(resp, maxBytes, aborted) {
  const len = Number(resp.headers.get("content-length"));
  if (Number.isFinite(len) && len > maxBytes) throw new UpstreamError(502, "Upstream response too large", { retryable: false });
  if (!resp.body) return "";
  const reader = resp.body.getReader(); const chunks = []; let size = 0;
  for (;;) {
    let part;
    try { part = await Promise.race([reader.read(), aborted]); }
    catch (e) { reader.cancel().catch(() => {}); throw e; }
    const { done, value } = part;
    if (done) break;
    size += value.length;
    if (size > maxBytes) { await reader.cancel().catch(() => {}); throw new UpstreamError(502, "Upstream response too large", { retryable: false }); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

// Token cache lives in function memory only (never persisted, never logged).
const tokenCache = new Map();

export function createClient({ fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = LIMITS.outboundTimeoutMs } = {}) {
  const cfg = config();
  if (!cfg.encompass.apiHostAllowed) throw new SsrfError("LT_ENCOMPASS_API_HOST is not an allowlisted Encompass host");
  const base = `https://${cfg.encompass.apiHost}`;

  async function call(method, path, { body, form, token } = {}) {
    const url = assertAllowedUrl(base + path).toString();
    const ac = new AbortController();
    const aborted = new Promise((_, reject) => ac.signal.addEventListener("abort", () => reject(new DOMException("timeout", "AbortError")), { once: true }));
    aborted.catch(() => {});
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let resp; let text;
    try {
      const headers = { accept: "application/json" };
      let payload;
      if (form) { headers["content-type"] = "application/x-www-form-urlencoded"; payload = new URLSearchParams(form).toString(); }
      else if (body !== undefined) { headers["content-type"] = "application/json"; payload = JSON.stringify(body); }
      if (token) headers.authorization = `Bearer ${token}`;
      resp = await fetchImpl(url, { method, headers, body: payload, redirect: "error", signal: ac.signal });
      text = await readBounded(resp, LIMITS.apiResponseBytes, aborted); // the timeout covers the body as well as the headers
    } catch (e) {
      if (e instanceof SsrfError || e instanceof UpstreamError) throw e;
      throw new UpstreamError(0, e?.name === "AbortError" ? "Upstream timeout" : "Upstream connection failed", { retryable: true });
    } finally { clearTimeout(timer); }
    if (resp.status >= 300) {
      const retryable = resp.status === 429 || resp.status >= 500;
      throw new UpstreamError(resp.status, `Upstream HTTP ${resp.status}`, { retryable });
    }
    if (!text) return null;
    try { return JSON.parse(text); } catch { throw new UpstreamError(502, "Upstream returned invalid JSON", { retryable: false }); }
  }

  async function token({ force = false } = {}) {
    const key = cfg.encompass.mode + ":" + (cfg.encompass.instanceId || "mock");
    const hit = tokenCache.get(key);
    if (!force && hit && hit.expiresAt - 60_000 > now()) return hit.token;
    const c = encompassCredentials();
    const form = cfg.encompass.mode === "mock"
      ? { grant_type: "client_credentials", client_id: "mock-client", client_secret: "mock-secret", scope: "lp" }
      : cfg.encompass.grantType === "client_credentials"
        ? { grant_type: "client_credentials", client_id: c.clientId, client_secret: c.clientSecret, scope: "lp" }
        : { grant_type: "password", client_id: c.clientId, client_secret: c.clientSecret, scope: "lp",
            username: `${c.username}@encompass:${cfg.encompass.instanceId}`, password: c.password };
    if (cfg.encompass.mode === "live" && (!form.client_id || !form.client_secret)) throw new UpstreamError(0, "Encompass credentials are not configured", { retryable: false });
    const res = await call("POST", "/oauth2/v1/token", { form });
    if (!res || typeof res.access_token !== "string" || res.access_token.length < 10) throw new UpstreamError(502, "Token response invalid", { retryable: false });
    const ttl = Number(res.expires_in);
    tokenCache.set(key, { token: res.access_token, expiresAt: now() + (Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 3600) : 900) * 1000 });
    return res.access_token;
  }

  async function authed(method, path, opts = {}) {
    try { return await call(method, path, { ...opts, token: await token() }); }
    catch (e) {
      if (e instanceof UpstreamError && e.status === 401) return call(method, path, { ...opts, token: await token({ force: true }) });
      throw e;
    }
  }

  return {
    async fetchLoanEvidence(loanGuid) {
      const ids = fieldIdsToRequest();
      const fields = validateFieldReader(await authed("POST", loanPath(loanGuid, "/fieldReader"), { body: ids }));
      const milestones = validateMilestones(await authed("GET", loanPath(loanGuid, "/milestones")));
      const conditions = validateConditions(await authed("GET", loanPath(loanGuid, "/conditions")));
      return { fields, milestones, conditions };
    },
    async eventHistory({ startIso, endIso }) {
      const qs = new URLSearchParams({ resourceType: "Loan", start: startIso, end: endIso });
      return validateEventHistory(await authed("GET", `/webhook/v1/events?${qs}`));
    },
  };
}

export function clearTokenCache() { tokenCache.clear(); }
