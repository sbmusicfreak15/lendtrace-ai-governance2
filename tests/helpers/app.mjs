// Starts scripts/serve.mjs as a child process and talks to it like a browser would: keeps cookies, sends our origin
// and the request header. Every step can be overridden to act like an attacker.
import { spawn } from "node:child_process";
import { createServer } from "node:net";

export const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, "localhost", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

export async function startApp(env = {}, port = null) {
  port ??= await freePort();
  const origin = `http://localhost:${port}`;
  const child = spawn(process.execPath, ["scripts/serve.mjs"], { env: { ...process.env, VERCEL: "", VERCEL_ENV: "", ...env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
  for (let i = 0; i < 100 && !out.includes("running at"); i++) await new Promise((r) => setTimeout(r, 100));
  return { origin, logs: () => out, stop: () => new Promise((r) => { child.once("exit", r); child.kill(); }) };
}

export class Browser {
  constructor(app) { this.app = app; this.jar = new Map(); }
  async fetch(path, { method = "GET", body, headers = {}, cookies = true } = {}) {
    const h = { ...(method === "GET" ? {} : { origin: this.app.origin, "x-lt-request": "1", "content-type": "application/json" }), ...headers };
    if (cookies && this.jar.size) h.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    for (const k of Object.keys(h)) if (h[k] == null) delete h[k];
    const r = await fetch(new URL(path, this.app.origin), { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    if (cookies) for (const c of r.headers.getSetCookie()) { const [kv, ...attrs] = c.split(";"); const i = kv.indexOf("="); if (attrs.some((a) => /max-age=0$/i.test(a.trim()))) this.jar.delete(kv.slice(0, i)); else this.jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* redirect or empty */ }
    return { status: r.status, headers: r.headers, body: json, location: r.headers.get("location"), text };
  }
  post(op, body = {}, opts = {}) { return this.fetch(`/api/auth?op=${op}`, { method: "POST", body, ...opts }); }
  get(op, qs = "") { return this.fetch(`/api/auth?op=${op}${qs}`); }
  demo(role, tenant = "crfcu", user) { return this.post("demo", { role, tenant, user }); }
  async me() { return (await this.get("me")).body.session; }
  get token() { return this.jar.get("lt_session_dev"); }
}
