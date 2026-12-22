// Runs LendTrace outside Vercel, in one container (see infra/aws and docs/INFRASTRUCTURE.md).
//   node infra/container/server.mjs                 serves dist/ and every function in api/
//   node infra/container/server.mjs --job worker    runs api/jobs/worker once, then exits (0 = success)
// It reads vercel.json, so response headers and rewrites stay the same as on Vercel. No dependencies.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { log } from "../../server/log.js";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const DIST = join(ROOT, "dist");
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
};

// ---------- vercel.json: headers and rewrites
const vercel = JSON.parse(readFileSync(join(ROOT, "vercel.json"), "utf8"));
// Supports what this repository uses: literal paths, ":name" segments, a final "/:name*" (the rest of the path, or
// nothing) and "(.*)". Anything else stops the start-up.
export function compileSource(source) {
  const rest = /\/:([A-Za-z_]\w*)\*$/.exec(source);
  const re = (rest ? source.slice(0, rest.index) : source).replace(/:[A-Za-z_]\w*|\(\.\*\)|[^:()*]+|./g, (t) => {
    if (t === "(.*)") return "(?:.*)";
    if (/^:\w/.test(t)) return `(?<${t.slice(1)}>[^/]+)`;
    if (/^[^:()*]+$/.test(t) && !/[?+{}|\\]/.test(t)) return t.replace(/[.^$[\]\\]/g, "\\$&");
    throw new Error(`vercel.json pattern not supported outside Vercel: ${source}`);
  });
  return new RegExp(`^${re}${rest ? `(?:/(?<${rest[1]}>.*))?` : ""}$`);
}
const headerRules = (vercel.headers ?? []).map((h) => ({ re: compileSource(h.source), headers: h.headers }));
const rewrites = (vercel.rewrites ?? []).map((r) => ({ re: compileSource(r.source), destination: r.destination }));

function applyRewrites(url) {
  for (const r of rewrites) {
    const m = r.re.exec(url.pathname);
    if (!m) continue;
    const target = new URL(r.destination.replace(/:([A-Za-z_]\w*)\*?/g, (_, n) => encodeURIComponent(m.groups?.[n] ?? "")), "http://localhost");
    for (const [k, v] of url.searchParams) if (!target.searchParams.has(k)) target.searchParams.append(k, v);
    return target;
  }
  return url;
}

// ---------- api/ functions: the file path is the route; [name].js and [name]/ match one segment
export function findFunction(pathname) {
  const parts = pathname.replace(/^\/api\/|\/$/g, "").split("/");
  if (!parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) return null;
  let dir = join(ROOT, "api"); const params = {};
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1; const suffix = last ? ".js" : "";
    let name = parts[i] + suffix;
    if (!existsSync(join(dir, name))) {
      const dynamic = readdirSync(dir).find((f) => /^\[\w+\]/.test(f) && f.endsWith("]" + suffix));
      if (!dynamic) return null;
      params[dynamic.slice(1, dynamic.indexOf("]"))] = parts[i];
      name = dynamic;
    }
    dir = join(dir, name);
  }
  return { file: dir, params };
}

// ---------- caller address
// The load balancer appends the real caller to X-Forwarded-For; everything before that, and the Vercel-style headers,
// can be forged by the caller. Without this, server/http.js clientIp() would let a caller escape the rate limits.
export function trustOnlyLoadBalancer(headers) {
  const last = String(headers["x-forwarded-for"] ?? "").split(",").pop().trim();
  for (const h of ["x-vercel-forwarded-for", "x-real-ip", "x-vercel-id", "x-forwarded-for"]) delete headers[h];
  if (last) headers["x-forwarded-for"] = last;
}

// ---------- work that continues after a response (server/http.js waitUntil)
const background = new Set();
function installWaitUntil() {
  globalThis[Symbol.for("@vercel/request-context")] = {
    get: () => ({ waitUntil: (p) => { const q = Promise.resolve(p).catch(() => {}).finally(() => background.delete(q)); background.add(q); } }),
  };
}

function shim(req, res, query) {
  req.query = query;
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { res.setHeader("content-type", "application/json; charset=utf-8"); res.end(JSON.stringify(o)); return res; };
}
const plain = (res, status, text) => { res.statusCode = status; res.setHeader("content-type", "text/plain; charset=utf-8"); res.end(text); };

async function serveStatic(req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") return plain(res, 405, "Method not allowed");
  let file = resolve(DIST, "." + pathname);
  if (file !== DIST && !file.startsWith(DIST + sep)) return plain(res, 404, "Not found");
  if (pathname.endsWith("/")) file = join(file, "index.html");
  let data;
  try { data = await readFile(file); } catch { return plain(res, 404, "Not found"); }
  res.setHeader("content-type", TYPES[extname(file)] ?? "application/octet-stream");
  res.setHeader("cache-control", "public, max-age=0, must-revalidate");
  res.end(req.method === "HEAD" ? undefined : data);
}

export async function handle(req, res) {
  try {
    let url;
    try { url = new URL(req.url, "http://localhost"); } catch { return plain(res, 400, "Bad request"); }
    if (url.pathname === "/healthz") return plain(res, 200, "ok"); // liveness only: does not touch the database
    trustOnlyLoadBalancer(req.headers);
    for (const rule of headerRules) if (rule.re.test(url.pathname)) for (const h of rule.headers) res.setHeader(h.key, h.value);
    res.setHeader("strict-transport-security", "max-age=63072000"); // added by the platform on Vercel
    url = applyRewrites(url);
    if (!url.pathname.startsWith("/api/")) {
      let path;
      try { path = decodeURIComponent(url.pathname); } catch { return plain(res, 400, "Bad request"); }
      return path.includes("\0") ? plain(res, 400, "Bad request") : await serveStatic(req, res, path);
    }
    const fn = findFunction(url.pathname);
    if (!fn) { res.statusCode = 404; res.setHeader("content-type", "application/json"); return res.end('{"error":"not_found"}'); }
    // Repeats become arrays, as on Vercel. fromEntries defines plain properties, so a name like __proto__ has no effect.
    const query = Object.fromEntries([...new Set(url.searchParams.keys())].map((k) => { const v = url.searchParams.getAll(k); return [k, v.length > 1 ? v : v[0]]; }));
    shim(req, res, { ...query, ...fn.params });
    await (await import(pathToFileURL(fn.file))).default(req, res);
  } catch (e) {
    log("error", "request failed", { error: e });
    if (!res.headersSent) { res.statusCode = 500; res.setHeader("content-type", "application/json"); res.end('{"error":"internal_error"}'); } else res.destroy();
  }
}

// ---------- scheduled jobs
// Calls the same function Vercel Cron calls. The one-time secret exists only inside this process, so the web service
// needs no CRON_SECRET and there is no job endpoint credential to steal.
async function runJob(job) {
  const started = Date.now();
  const fn = /^[a-z-]+$/.test(job ?? "") ? findFunction("/api/jobs/" + job) : null;
  if (!fn) { log("error", "unknown job", { job }); return 1; }
  process.env.CRON_SECRET = randomBytes(32).toString("hex");
  const req = { method: "POST", url: "/api/jobs/" + job, headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }, query: fn.params };
  let status = 500; let body = "";
  await new Promise((done, fail) => {
    const res = { statusCode: 200, headersSent: false, setHeader() {}, end(b) { status = this.statusCode; body = String(b ?? ""); done(); } };
    shim(req, res, fn.params);
    import(pathToFileURL(fn.file)).then((m) => m.default(req, res)).catch(fail);
  }).catch((e) => log("error", "job crashed", { job, error: e }));
  await Promise.all(background);
  let result; try { result = JSON.parse(body); } catch { result = {}; }
  const ok = status >= 200 && status < 300;
  log(ok ? "info" : "error", ok ? "job finished" : "job failed", { job, status, ms: Date.now() - started, result });
  return ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  installWaitUntil();
  const i = process.argv.indexOf("--job");
  if (i > 0) process.exit(await runJob(process.argv[i + 1]));
  const server = createServer(handle);
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 65_000; // longer than the load balancer's 60 s, or it can reuse a closed connection
  server.headersTimeout = 66_000;
  const port = Number(process.env.PORT || 8080);
  server.listen(port, () => log("info", "listening", { port }));
  // ECS sends SIGTERM and waits 30 s: finish open requests and background work, then leave.
  process.on("SIGTERM", () => {
    server.close(async () => { await Promise.all(background); process.exit(0); });
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 25_000).unref();
  });
}
