// Sends one alert to the webhook in LT_ALERT_WEBHOOK_URL (secret). Slack-compatible body: { "text": "..." }.
//
// The URL is itself a credential, so it is never logged, returned or put in an error. Failures are reported as short
// codes only (Node's own messages can contain the host name).
//   * https on port 443 only, no credentials in the URL, no IP-address hosts, optional host allowlist
//   * the name is resolved here, every address must be public, and the connection is made to the address that was
//     checked, so a later DNS answer cannot redirect it to an internal service
//   * redirects are not followed, the response body is not read, 5 second limit
//   * up to three attempts with backoff for timeouts, 408, 429 and 5xx
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { redactString } from "../log.js";

const TIMEOUT_MS = 5000;
const BACKOFF_MS = [500, 2000];
const HOST_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/;
const INTERNAL_SUFFIX = /\.(local|localhost|internal|intranet|lan|home|corp|arpa|test|invalid|example)$/;

const blocked = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4]]) blocked.addSubnet(net, bits, "ipv4");
// IPv6: only global unicast (2000::/3) is accepted; these parts of it embed or tunnel other addresses.
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) blocked.addSubnet(net, bits, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  return false;
}

/** Checks the configured URL. Returns { url } or { error: code }; never includes the URL in the error. */
export function parseWebhookUrl(raw, allowedHosts = allowedHostsFromEnv()) {
  let url;
  try { url = new URL(String(raw).trim()); } catch { return { error: "invalid_url" }; }
  if (url.protocol !== "https:") return { error: "not_https" };
  if (url.username || url.password) return { error: "credentials_in_url" };
  if (url.port) return { error: "port_not_allowed" };
  const host = url.hostname.toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, "")) || !HOST_RE.test(host) || INTERNAL_SUFFIX.test(host)) return { error: "host_not_allowed" };
  if (allowedHosts.length && !allowedHosts.includes(host)) return { error: "host_not_in_allowlist" };
  return { url };
}

function allowedHostsFromEnv() {
  return String(process.env.LT_ALERT_WEBHOOK_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
}

/** "ready", "not_configured" or "invalid". Safe to show: it says nothing about the address. */
export function webhookState() {
  const raw = process.env.LT_ALERT_WEBHOOK_URL;
  if (!raw) return "not_configured";
  return parseWebhookUrl(raw).url ? "ready" : "invalid";
}

// Local tests and the drill replace name resolution and trust their own certificate, because the rules above
// (correctly) refuse a receiver on this machine. Never available on Vercel.
let testTransport = null;
export function setTestTransport(options) {
  if (process.env.VERCEL || process.env.VERCEL_ENV) throw new Error("test transport is not available on Vercel");
  testTransport = options;
}

async function resolvePublic(host) {
  const addresses = await (testTransport?.lookup ?? dnsLookup)(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) throw Object.assign(new Error("blocked"), { ltCode: "address_not_public" });
  return addresses[0];
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(Object.assign(new Error("timeout"), { ltCode: "timeout" })), ms); })]).finally(() => clearTimeout(timer));
}

async function postOnce(url, body) {
  const started = Date.now(); const limit = testTransport?.timeoutMs ?? TIMEOUT_MS;
  const target = testTransport?.address ? testTransport.address(url.hostname) : await withTimeout(resolvePublic(url.hostname), limit);
  const remaining = Math.max(1, limit - (Date.now() - started));
  return new Promise((resolve, reject) => {
    const req = https.request({
      method: "POST", hostname: url.hostname, servername: url.hostname, port: target.port ?? 443, path: url.pathname + url.search, agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "user-agent": "LendTrace-alerts" },
      // Connect to the address that was checked, not to whatever a second lookup returns.
      lookup: (_host, options, cb) => (options?.all ? cb(null, [{ address: target.address, family: target.family }]) : cb(null, target.address, target.family)),
      ca: testTransport?.ca, rejectUnauthorized: true,
    }, (res) => { const status = res.statusCode ?? 0; res.destroy(); clearTimeout(timer); resolve(status); });
    // A hard limit on the whole exchange; socket timeouts alone only measure silence.
    const timer = setTimeout(() => req.destroy(Object.assign(new Error("timeout"), { ltCode: "timeout" })), remaining);
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
    req.end(body);
  });
}

const CODES = { ENOTFOUND: "dns_failed", EAI_AGAIN: "dns_failed", ECONNREFUSED: "connection_refused", ECONNRESET: "connection_reset", ETIMEDOUT: "timeout" };
const errorCode = (e) => e?.ltCode ?? CODES[e?.code] ?? (/CERT|TLS|SSL|ALTNAME/i.test(String(e?.code)) ? "tls_failed" : "connection_failed");

/** Sends `text`. Resolves to { ok, code, attempts }; never throws and never exposes the URL. */
export async function sendWebhook(text, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const raw = process.env.LT_ALERT_WEBHOOK_URL;
  if (!raw) return { ok: false, code: "not_configured", attempts: 0 };
  const { url, error } = parseWebhookUrl(raw);
  if (error) return { ok: false, code: error, attempts: 0 };
  const body = JSON.stringify({ text: slackEscape(text) });
  for (let attempt = 1; ; attempt++) {
    let code; let retry;
    try {
      const status = await postOnce(url, body);
      if (status >= 200 && status < 300) return { ok: true, code: "delivered", attempts: attempt };
      code = status >= 300 && status < 400 ? "redirect_refused" : "http_" + status;
      retry = status === 408 || status === 429 || status >= 500;
    } catch (e) {
      code = errorCode(e);
      retry = !["address_not_public", "tls_failed"].includes(code);
    }
    if (!retry || attempt > BACKOFF_MS.length) return { ok: false, code, attempts: attempt };
    await sleep(BACKOFF_MS[attempt - 1] * (0.8 + 0.4 * Math.random()));
  }
}

// Each line goes through the log redactor, then Slack's three control characters are escaped, so alert text cannot
// create a mention or a disguised link.
export function slackEscape(text) {
  return String(text).split("\n").map(redactString).join("\n").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
