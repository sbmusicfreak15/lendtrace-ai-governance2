// Local stand-in for Vercel: serves dist/ and api/**/*.js, and applies the rewrites and response headers from
// vercel.json (including the Content-Security-Policy), so what runs here behaves like a deployment.
// Handles only the vercel.json features this project uses: exact sources, and ":name*" at the end of a source.
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".map": "application/json", ".png": "image/png" };

export function functionFile(pathname) {
  const m = /^\/api\/([a-z0-9_/-]+)$/i.exec(pathname);
  if (!m) return null;
  const file = join(ROOT, "api", m[1] + ".js");
  if (existsSync(file)) return { file, params: {} };
  // api/<dir>/[name].js takes the last segment as a parameter, as on Vercel.
  const dir = dirname(file);
  const dynamic = existsSync(dir) ? readdirSync(dir).find((f) => /^\[\w+\]\.js$/.test(f)) : null;
  return dynamic ? { file: join(dir, dynamic), params: { [dynamic.slice(1, -4)]: basename(m[1]) } } : null;
}
export function rewrite(pathname, rules) {
  for (const { source, destination } of rules) {
    const m = /^(.*?)(?:\/:(\w+)\*)?$/.exec(source);
    if (!m[2]) { if (pathname === source) return destination; continue; }
    if (pathname === m[1] || pathname.startsWith(m[1] + "/")) return destination.replaceAll(`:${m[2]}*`, pathname.slice(m[1].length + 1));
  }
  return null;
}

/** rewriteUrl: true hands functions the rewritten URL instead of the original one, to test both ways a platform may do it. */
export function createLocalServer({ rewriteUrl = false, beforeApi } = {}) {
  const vercel = JSON.parse(readFileSync(join(ROOT, "vercel.json"), "utf8"));
  const headers = vercel.headers.filter((h) => h.source === "/(.*)").flatMap((h) => h.headers);
  return createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    for (const { key, value } of headers) res.setHeader(key, value);
    let fn = functionFile(url.pathname); let target = url.pathname;
    const to = fn ? null : rewrite(url.pathname, vercel.rewrites ?? []);
    if (to) { target = to.split("?")[0]; fn = functionFile(target); if (rewriteUrl) req.url = to + (url.search ? "&" + url.search.slice(1) : ""); }
    if (fn || target.startsWith("/api/")) {
      if (!fn) { res.statusCode = 404; res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ error: "not_found" })); }
      res.status = (c) => { res.statusCode = c; return res; };
      res.json = (o) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); return res; };
      req.query = { ...Object.fromEntries([...new Set(url.searchParams.keys())].map((k) => { const v = url.searchParams.getAll(k); return [k, v.length > 1 ? v : v[0]]; })), ...fn.params }; // repeats become arrays, as on Vercel
      try { beforeApi?.(req); return await (await import(pathToFileURL(fn.file))).default(req, res); }
      catch (e) { console.error(e); if (!res.headersSent) { res.statusCode = 500; res.end(JSON.stringify({ error: "function_crashed" })); } return; }
    }
    const dist = join(ROOT, "dist");
    let p = normalize(join(dist, decodeURIComponent(url.pathname === "/" ? "index.html" : url.pathname)));
    if (!p.startsWith(dist)) { res.statusCode = 403; return res.end(); }
    // Unknown paths and folders get the app's page.
    const data = await readFile(p).catch((e) => readFile(p = join(e.code === "EISDIR" ? p : dist, "index.html"))).catch(() => null);
    if (data) { res.setHeader("content-type", TYPES[extname(p)] || "application/octet-stream"); res.end(data); }
    else { res.statusCode = 404; res.end("Not found"); }
  });
}
