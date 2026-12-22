// HTTP helpers for Vercel Node functions: bounded raw-body reads, strict JSON, uniform responses.
import { randomId } from "./keys.js";
import { setErrorHook } from "./log.js";

export class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

// Reads the raw request body without trusting Content-Length, aborting past maxBytes.
// The raw bytes are what webhook signatures are computed over, so they must not be re-serialized.
export async function readRawBody(req, maxBytes) {
  const declared = Number(req.headers?.["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, "payload_too_large");
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > maxBytes) throw new HttpError(413, "payload_too_large");
    return req.rawBody;
  }
  const chunks = []; let size = 0;
  // Leaving a plain "for await" early destroys the socket, and the caller would see a dropped connection, not the 413.
  const source = typeof req.iterator === "function" ? req.iterator({ destroyOnReturn: false }) : req;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "payload_too_large");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function requireJsonContentType(req) {
  const ct = String(req.headers?.["content-type"] || "").toLowerCase();
  if (!ct.startsWith("application/json")) throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json");
}

// JSON.parse plus: object root, depth limit, and no prototype-pollution keys.
export function strictJsonParse(raw, { maxDepth = 12 } = {}) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(raw); } catch { throw new HttpError(400, "invalid_encoding", "Body must be UTF-8"); }
  let value;
  try {
    value = JSON.parse(text, (k, v) => {
      if (k === "__proto__" || k === "constructor" || k === "prototype") throw new HttpError(400, "forbidden_key");
      return v;
    });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "invalid_json");
  }
  if (value === null || typeof value !== "object") throw new HttpError(400, "invalid_json", "Root must be an object or array");
  const depth = (v, d) => {
    if (d > maxDepth) throw new HttpError(400, "too_deep");
    if (v && typeof v === "object") for (const x of Object.values(v)) depth(x, d + 1);
  };
  depth(value, 0);
  return value;
}

// JSON.parse keeps the last of two equal keys, so two readers can disagree about what a body says. Refuse them.
// Expects text that JSON.parse already accepted.
export function rejectDuplicateKeys(text) {
  const stack = []; let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)); const keys = stack[stack.length - 1];
        if (keys.has(key)) throw new HttpError(400, "duplicate_key", `The key ${JSON.stringify(key.slice(0, 80))} appears twice in one object`);
        keys.add(key); expectKey = false;
      }
      i = j;
    } else if (ch === "{") { stack.push(new Set()); expectKey = true; }
    else if (ch === "[") { stack.push(null); expectKey = false; }
    else if (ch === "}" || ch === "]") { stack.pop(); expectKey = false; }
    else if (ch === ",") expectKey = stack[stack.length - 1] !== null;
  }
}

export function clientIp(req) {
  const h = req.headers || {};
  const v = h["x-vercel-forwarded-for"] || h["x-real-ip"] || String(h["x-forwarded-for"] || "").split(",")[0] || "";
  return String(v).trim().slice(0, 64) || "unknown";
}

export function newRequestId(req) {
  const vid = req?.headers?.["x-vercel-id"];
  return typeof vid === "string" && /^[A-Za-z0-9:._-]{4,120}$/.test(vid) ? vid : "req_" + randomId(8);
}

export function send(res, status, body, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
  monitorTraffic();
}

export function bearer(req) {
  const h = String(req.headers?.authorization || "");
  const m = /^Bearer\s+(\S{10,300})$/i.exec(h);
  return m ? m[1] : null;
}

// Vercel's request context exposes waitUntil, letting work continue after the response is sent.
export function waitUntil(promise) {
  try {
    const ctx = globalThis[Symbol.for("@vercel/request-context")]?.get?.();
    if (ctx && typeof ctx.waitUntil === "function") { ctx.waitUntil(promise); return true; }
  } catch { /* fall through */ }
  return false;
}

// Runs a task after the response. Its failure is swallowed: background work never affects the request.
export function background(task) {
  waitUntil(Promise.resolve().then(task).catch(() => {}));
}

// ---- monitoring hooks (server/ops): error counts, and a check of operational conditions at most every 5 minutes.
// Vercel's Hobby plan runs cron jobs once a day, so ordinary traffic is what notices problems in between.
// Both run in the background, are inert without a database, and load the monitoring code only when needed.
let lastCheck = 0;
export function monitorTraffic(now = Date.now()) {
  if (!process.env.DATABASE_URL || now - lastCheck < 60_000) return;
  lastCheck = now;
  background(() => import("./ops/hooks.js").then((m) => m.onTraffic()));
}
setErrorHook((msg) => {
  if (process.env.DATABASE_URL) background(() => import("./ops/hooks.js").then((m) => m.onError(msg)));
});
