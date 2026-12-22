// Minimal local server: serves dist/ and the /api functions with a Vercel-like req/res shim.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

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
    const name = url.pathname.slice(5);
    if (!/^[a-z-]+(\/[a-z-]+)?$/.test(name)) { res.statusCode = 404; return res.end(JSON.stringify({ error: "not_found" })); }
    let mod;
    try { mod = await import(`../api/${name}.js`); }
    catch { res.statusCode = 404; return res.end(JSON.stringify({ error: "not_found" })); }
    return mod.default(req, shim(res)); // handlers read the raw body themselves, as on Vercel
  }
  let p = normalize(join("dist", url.pathname === "/" ? "index.html" : url.pathname));
  if (!p.startsWith("dist")) { res.statusCode = 403; return res.end(); }
  try { const st = await stat(p); if (st.isDirectory()) p = join(p, "index.html"); } catch { p = "dist/index.html"; }
  try { const data = await readFile(p); res.setHeader("content-type", TYPES[extname(p)] || "application/octet-stream"); res.end(data); }
  catch { res.statusCode = 404; res.end("Not found"); }
}).listen(PORT, () => console.log(`LendTrace running at http://localhost:${PORT}`));
