// Minimal local server: serves dist/ and the /api functions with a Vercel-like req/res shim.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";

const PORT = Number(process.env.PORT || 4173);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".map": "application/json", ".png": "image/png" };

function shim(res) {
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); return res; };
  return res;
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.startsWith("/api/")) {
    // Same routing as Vercel: api/<path>.js, or api/<dir>/[param].js with the last segment in req.query.
    const path = url.pathname.slice(5).replace(/\/$/, "");
    if (!/^[a-z-]+(\/[a-z-]+)*$/.test(path)) { res.statusCode = 404; return res.end(JSON.stringify({ error: "not_found" })); }
    req.query = Object.fromEntries(url.searchParams);
    let file = `api/${path}.js`;
    if (!existsSync(file)) {
      const dir = `api/${path.split("/").slice(0, -1).join("/")}`;
      const dynamic = path.includes("/") && existsSync(dir) ? readdirSync(dir).find((f) => /^\[[a-z]+\]\.js$/.test(f)) : null;
      if (!dynamic) { res.statusCode = 404; return res.end(JSON.stringify({ error: "not_found" })); }
      req.query[dynamic.slice(1, -4)] = path.split("/").pop();
      file = `${dir}/${dynamic}`;
    }
    try { return await (await import(pathToFileURL(file).href)).default(req, shim(res)); }
    catch (e) { console.error(e); res.statusCode = 500; return res.end(JSON.stringify({ error: "internal_error" })); }
  }
  let p = normalize(join("dist", url.pathname === "/" ? "index.html" : url.pathname));
  if (!p.startsWith("dist")) { res.statusCode = 403; return res.end(); }
  try { const st = await stat(p); if (st.isDirectory()) p = join(p, "index.html"); } catch { p = "dist/index.html"; }
  try { const data = await readFile(p); res.setHeader("content-type", TYPES[extname(p)] || "application/octet-stream"); res.end(data); }
  catch { res.statusCode = 404; res.end("Not found"); }
}).listen(PORT, () => console.log(`LendTrace running at http://localhost:${PORT}`));
