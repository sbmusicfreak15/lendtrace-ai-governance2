// Measures API calls and page render times for both synthetic institutions and writes a report.
//   . local.env && node scripts/build-server.mjs && node scripts/build.mjs && node scripts/perf-report.mjs
// Needs a migrated and seeded local database, Node 22 and Google Chrome (or CHROME=/path). Nothing is installed: Chrome
// is driven over its own debugging protocol.
//   --out docs/PERFORMANCE.md  --json file  --warm 30 (samples per API call)  --cold 3  --pages 5  --only api|pages
//
//   cold  the first request to a server process that has just started: code, connections and caches all empty
//   warm  the same process after two unmeasured requests
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { cpus, loadavg, tmpdir, totalmem } from "node:os";
import { join } from "node:path";

const arg = (name, dflt) => { const i = process.argv.indexOf("--" + name); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = arg("out", "docs/PERFORMANCE.md"); const JSON_OUT = arg("json", null); const ONLY = arg("only", "");
const WARM = Number(arg("warm", 30)); const COLD = Number(arg("cold", 3)); const PAGES = Number(arg("pages", 5));
const TARGET = { apiMs: 500, apiShare: 0.95, dashboardMs: 2000 };
const TENANTS = ["crfcu", "hcb"]; const ROLE = "compliance_officer"; // sees every page and view
const dbHost = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).hostname : "";
if (!["localhost", "127.0.0.1"].includes(dbHost)) { console.error("Set DATABASE_URL to a local, seeded database."); process.exit(2); }
if (typeof WebSocket === "undefined") { console.error("Needs Node 22 or later (built-in WebSocket)."); process.exit(2); }

// ---------------------------------------------------------------- the server under test
const freePort = () => new Promise((r) => { const s = createServer(); s.listen(0, "localhost", () => { const { port } = s.address(); s.close(() => r(port)); }); });
const running = new Set();
async function startServer(port) {
  const child = spawn(process.execPath, ["scripts/serve.mjs"], { env: { ...process.env, PORT: String(port), VERCEL: "", VERCEL_ENV: "", LT_DEMO_MODE: "on", LT_ENCOMPASS_MODE: "mock", LT_ENCOMPASS_ENABLED: "true" }, stdio: ["ignore", "pipe", "inherit"] });
  running.add(child); let out = ""; child.stdout.on("data", (d) => { out += d; });
  for (let i = 0; !out.includes("running at"); i++) { if (i > 200) throw new Error("the server did not start"); await new Promise((r) => setTimeout(r, 25)); }
  return { origin: `http://localhost:${port}`, stop: () => new Promise((r) => { child.once("exit", () => { running.delete(child); r(); }); child.kill(); }) };
}
let requests = 0;
/** One timed request, from sending it to having read the whole answer. */
async function hit(origin, cookie, path, init = {}) {
  // The API allows 600 dataset requests a minute per address. The local server takes the address from this header.
  const ip = `198.51.100.${1 + (Math.floor(requests++ / 50) % 250)}`;
  const t = performance.now();
  const r = await fetch(origin + path, { ...init, headers: { cookie, "x-real-ip": ip, ...init.headers } }); const body = Buffer.from(await r.arrayBuffer());
  return { ms: performance.now() - t, status: r.status, bytes: body.length, body };
}
async function signIn(origin, tenant) {
  const r = await fetch(origin + "/api/auth?op=demo", { method: "POST", headers: { origin, "x-lt-request": "1", "content-type": "application/json", "x-real-ip": "203.0.113." + (1 + Math.floor(Math.random() * 250)) }, body: JSON.stringify({ tenant, role: ROLE }) });
  if (!r.ok) throw new Error("demo sign-in failed: " + (await r.text()));
  return r.headers.getSetCookie()[0].split(";")[0];
}

// ---------------------------------------------------------------- what is measured
const LOAN = { crfcu: "LN-DEMO-1005", hcb: null }; const EVENT = "EV-0000100";
const views = (t) => [
  ...["overview", "loans", "loansCsv", "ledgerEvents", "ledgerExport", "coverage", "verify", "oversight", "fairness", "adverse", "modelRisk", "sandbox"].map((n) => [`view ${n}`, `/api/data?op=view&name=${n}`]),
  ["view loan", `/api/data?op=view&name=loan&id=${LOAN[t]}`], ["view loanCompare", `/api/data?op=view&name=loanCompare&id=${LOAN[t]}`], ["view ledgerEvent", `/api/data?op=view&name=ledgerEvent&id=${EVENT}`],
  ["view report (CSV)", "/api/data?op=view&name=report&id=fair_lending&format=csv"],
  ...["shell", "complaints", "incidents", "inventory", "vendors", "policies", "reportHistory", "readiness", "examRoom", "integrations", "integrity", "admin"].map((n) => [`view ${n}`, `/api/data?op=view&name=${n}`]),
  ["view search", "/api/data?op=view&name=search&q=auto"], ["saved analyses", "/api/data?op=analysis&part=list"],
  ["documents list", "/api/data?op=documents"], ["auth me", "/api/auth?op=me"], ["auth sessions", "/api/auth?op=sessions&scope=institution"], ["auth audit", "/api/auth?op=audit"], ["auth sign-in activity", "/api/auth?op=signin-activity"], ["auth access reviews", "/api/auth?op=access"],
  ["operations overview", "/api/ops?op=overview"], ["public status", "/api/ops?op=status"], ["connector status", "/api/connector"],
];
// [path, text its heading contains, is it a dashboard]
const PAGE_LIST = [["/app", "AI governance overview", true], ["/app/oversight", "Human Oversight", true], ["/app/fairness", "Fair Lending", true], ["/app/adverse-action", "Adverse Action", true], ["/app/model-risk", "Model Risk", true],
  ["/app/loans", "Loan Decision Explorer"], ["/app/ledger", "AI Activity Ledger"], ["/app/incidents", "Incidents"], ["/app/complaints", "Complaints"], ["/app/inventory", "AI System Inventory"], ["/app/policies", "Policy Management"], ["/app/vendors", "Vendor"], ["/app/reports", "Reports"], ["/app/integrations", "Integration"], ["/app/admin", "Administration"]];
const DOCS = { crfcu: [["report", "board"], ["report", "fair_lending"], ["evidence_package", "CMP-2026-0001"]], hcb: [["report", "board"], ["report", "fair_lending"]] };

const sorted = (xs) => [...xs].sort((a, b) => a - b);
const pct = (xs, p) => { const s = sorted(xs); return s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] : NaN; };

async function measureApi() {
  const rows = []; const docs = []; const port = await freePort();
  for (const tenant of TENANTS) {
    let server = await startServer(port); const cookie = await signIn(server.origin, tenant);
    if (!LOAN[tenant]) LOAN[tenant] = JSON.parse((await hit(server.origin, cookie, "/api/data?op=view&name=loans")).body).rows.find((l) => l.final === "declined").id;
    const calls = views(tenant).map(([name, path]) => ({ tenant, name, path, warm: [], cold: [], bytes: 0 }));
    for (let i = 0; i < WARM + 2; i++) for (const c of calls) {
      const r = await hit(server.origin, cookie, c.path); if (r.status !== 200) throw new Error(`${c.name} answered ${r.status}`);
      c.bytes = r.bytes; if (i >= 2) c.warm.push(r.ms);
    }
    for (const [kind, subject] of DOCS[tenant]) {
      const t = performance.now(); const post = await hit(server.origin, cookie, "/api/data?op=document", { method: "POST", headers: { origin: server.origin, "x-lt-request": "1", "content-type": "application/json" }, body: JSON.stringify({ kind, subject }) });
      let job = JSON.parse(post.body).document; if (!job) throw new Error("document request answered " + post.status);
      while (["queued", "processing"].includes(job.status)) { await new Promise((r) => setTimeout(r, 50)); job = JSON.parse((await hit(server.origin, cookie, `/api/data?op=document&id=${job.id}`)).body).document; }
      docs.push({ tenant, name: `${kind.replace("_", " ")} ${subject}`, answered: post.ms, ready: performance.now() - t, status: job.status, bytes: job.bytes });
    }
    await server.stop();
    for (let i = 0; i < COLD; i++) for (const c of calls) { server = await startServer(port); const r = await hit(server.origin, cookie, c.path); if (r.status !== 200) throw new Error(`${c.name} answered ${r.status}`); c.cold.push(r.ms); await server.stop(); }
    rows.push(...calls); console.log(`API: ${tenant} done`);
  }
  return { rows, docs };
}

// ---------------------------------------------------------------- pages, in headless Chrome
async function chrome() {
  const bin = process.env.CHROME ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
  if (!bin) throw new Error("Chrome not found; set CHROME");
  const dir = mkdtempSync(join(tmpdir(), "lt-perf-"));
  const child = spawn(bin, ["--headless=new", "--remote-debugging-port=0", "--no-first-run", "--disable-background-networking", "--disable-component-update", "--no-proxy-server", "--window-size=1360,900", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), "--user-data-dir=" + dir, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  running.add(child);
  const url = await new Promise((resolve, reject) => { let e = ""; child.stderr.on("data", (d) => { e += d; const m = /ws:\/\/\S+(?=\s)/.exec(e); if (m) resolve(m[0]); }); child.once("exit", () => reject(new Error("Chrome did not start"))); });
  const ws = new WebSocket(url); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const waiting = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); const w = waiting.get(d.id); if (w) { waiting.delete(d.id); d.error ? w.no(new Error(d.error.message)) : w.ok(d.result); } };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { waiting.set(++id, { ok, no }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  return { version: (await send("Browser.getVersion")).product, send, close: async () => { ws.close(); await new Promise((r) => { child.once("exit", r); child.kill(); }); running.delete(child); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } };
}
/** A tab signed in with the cookie, in its own empty profile. */
async function tab(b, origin, cookie) {
  const { browserContextId } = await b.send("Target.createBrowserContext"); const { targetId } = await b.send("Target.createTarget", { url: "about:blank", browserContextId, width: 1360, height: 900 });
  const { sessionId } = await b.send("Target.attachToTarget", { targetId, flatten: true }); const s = (m, p) => b.send(m, p, sessionId);
  await s("Network.enable"); await s("Network.setBlockedURLs", { urls: ["*fonts.googleapis.com*", "*fonts.gstatic.com*"] }); // web fonts load from another company's servers
  const [name, value] = cookie.split("="); await s("Network.setCookie", { name, value, url: origin, httpOnly: true, sameSite: "Lax" });
  const run = async (expression) => { const r = await s("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
  return { s, run, close: () => b.send("Target.disposeBrowserContext", { browserContextId }) };
}
// Resolves when the page shows its heading and nothing on it is still loading, one frame after that.
const ready = (heading, from) => `new Promise((done) => { const from = ${from}; const f = () => { const m = document.querySelector('#main');
  const busy = !m || document.querySelector('.loading, .view-loading') || /Loading (records|connector|sessions|your)/.test(m.textContent) || !(m.querySelector('h1')?.textContent ?? '').includes(${JSON.stringify(heading)});
  if (!busy) return requestAnimationFrame(() => setTimeout(() => done(performance.now() - from), 0)); if (performance.now() - from > 60000) return done(null); setTimeout(f, 8); }; f(); })`;
/** Loads a page from its address. Measured from the start of the navigation. */
async function open(t, origin, path, heading) {
  await t.s("Page.enable"); await t.s("Page.navigate", { url: `${origin}/?n=${Math.random()}#${path}` });
  for (let i = 0; ; i++) { try { const ms = await t.run(ready(heading, 0)); if (ms == null) throw new Error("timeout"); return ms; } catch (e) { if (i > 5 || e.message === "timeout") throw new Error(`${path} did not finish: ${e.message}`); await new Promise((r) => setTimeout(r, 5)); } } // the navigation replaced the page while asking
}
async function measurePages() {
  const b = await chrome(); const port = await freePort(); const rows = []; const full = [];
  for (const tenant of TENANTS) {
    let server = await startServer(port); const cookie = await signIn(server.origin, tenant);
    const list = PAGE_LIST.map(([path, heading, dashboard]) => ({ tenant, path, heading, dashboard: !!dashboard, cold: [], load: [], inApp: [] }));
    { const t = await tab(b, server.origin, cookie); for (const p of list) await open(t, server.origin, p.path, p.heading); await t.close(); } // unmeasured
    for (let i = 0; i < PAGES; i++) {
      for (const p of list.filter((x) => x.dashboard)) { const t = await tab(b, server.origin, cookie); p.load.push(await open(t, server.origin, p.path, p.heading)); await t.close(); }
      const t = await tab(b, server.origin, cookie); await open(t, server.origin, "/signin", "").catch(() => {});
      await open(t, server.origin, "/app/inventory", "AI System Inventory"); full.push({ tenant, ms: await t.run("performance.now()") });
      for (const p of list.filter((x) => x.path !== "/app/inventory")) { const ms = await t.run(`(async () => { const t0 = performance.now(); location.hash = ${JSON.stringify("#" + p.path)}; return ${ready(p.heading, "t0")}; })()`); if (ms == null) throw new Error(p.path + " did not finish"); p.inApp.push(ms); }
      await t.close();
    }
    await server.stop();
    for (let i = 0; i < COLD; i++) for (const p of list) { server = await startServer(port); const t = await tab(b, server.origin, cookie); p.cold.push(await open(t, server.origin, p.path, p.heading)); await t.close(); await server.stop(); }
    rows.push(...list); console.log(`Pages: ${tenant} done`);
  }
  const { version } = b; await b.close(); return { rows, full, version };
}

// ---------------------------------------------------------------- report
const n = (x) => (Number.isFinite(x) ? Math.round(x).toLocaleString("en-US") : "–"); const kb = (x) => (x == null ? "–" : x < 1024 ? `${x} B` : `${n(x / 1024)} KB`); const share = (xs, limit) => (xs.length ? xs.filter((x) => x < limit).length / xs.length : NaN);
const percent = (x) => (Number.isFinite(x) ? (x * 100).toFixed(1) + "%" : "–"); const verdict = (x, ok) => (Number.isFinite(x) ? (ok ? "Met" : "**Not met**") : "Not measured");
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map((_, i) => (i > 1 ? "---:" : "---")).join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

// Other work on the machine changes every number, so it is sampled during the run and stated in the report.
const loads = [loadavg()[0]]; const sampler = setInterval(() => loads.push(loadavg()[0]), 15_000); sampler.unref();
const started = new Date(); let api, pages;
const cleanUp = () => { for (const c of running) c.kill(); }; process.on("exit", cleanUp); for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => process.exit(130));
if (ONLY !== "pages") api = await measureApi();
if (ONLY !== "api") pages = await measurePages();
const minutes = (Date.now() - started) / 60000;

const out = [`# Performance report`, "", `Written by \`scripts/perf-report.mjs\` on ${started.toISOString().slice(0, 16).replace("T", " ")} UTC. Run it again to replace this file; do not edit it by hand.`, ""];
out.push(`**Read these as a comparison between views, not as what a visitor will see.** Everything ran on one machine: the server, Postgres and Chrome shared ${cpus().length} CPU cores. The machine's load average during the run was ${pct(loads, 0.5).toFixed(1)} (median, up to ${Math.max(...loads).toFixed(1)}). ${pct(loads, 0.5) > cpus().length * 1.5 ? "**That is more work than the cores can do, so every time below is inflated by an unknown amount. Confirm a missed target on a quiet machine before acting on it.**" : "That is within what the cores can do."} On Vercel, each database query also crosses a network to Neon, and a cold start includes loading the function. Neither is in these numbers. On the other hand, this one server process answers every request of a page in turn, where Vercel can answer them side by side.`, "");
const summary = [];
if (api) {
  const warm = api.rows.flatMap((r) => r.warm); const cold = api.rows.flatMap((r) => r.cold);
  summary.push([`${TARGET.apiShare * 100}% of API calls under ${TARGET.apiMs} ms`, "warm", percent(share(warm, TARGET.apiMs)), n(pct(warm, 0.5)), n(pct(warm, 0.95)), verdict(warm[0], share(warm, TARGET.apiMs) >= TARGET.apiShare)], [`${TARGET.apiShare * 100}% of API calls under ${TARGET.apiMs} ms`, "cold", percent(share(cold, TARGET.apiMs)), n(pct(cold, 0.5)), n(pct(cold, 0.95)), verdict(cold[0], share(cold, TARGET.apiMs) >= TARGET.apiShare)]);
}
if (pages) for (const [label, key] of [["warm, page loaded from its address", "load"], ["warm, opened from inside the app", "inApp"], ["cold", "cold"]]) { const xs = pages.rows.filter((r) => r.dashboard).flatMap((r) => r[key]); summary.push([`Dashboards under ${n(TARGET.dashboardMs)} ms`, label, percent(share(xs, TARGET.dashboardMs)), n(pct(xs, 0.5)), n(pct(xs, 0.95)), verdict(xs[0], pct(xs, 0.95) < TARGET.dashboardMs)]); }
out.push("## Targets", "", table(["Target", "State", "Within target", "p50 (ms)", "p95 (ms)", "Result"], summary), "", "Every call counts once per sample, so the mix is one of each view, not real traffic. A dashboard target is met when the p95 is under it.", "");
if (api) {
  const slow = api.rows.filter((r) => pct(r.warm, 0.95) >= TARGET.apiMs).sort((a, b) => pct(b.warm, 0.95) - pct(a.warm, 0.95));
  out.push("## API calls", "", `${api.rows[0].warm.length} warm and ${api.rows[0].cold.length} cold samples per call, one after another, signed in as the demo ${ROLE.replace("_", " ")}. With so few cold samples only the median and the slowest are shown.`, "", slow.length ? `Warm p95 of ${TARGET.apiMs} ms or more: ${slow.map((r) => `${r.name} (${r.tenant}, ${n(pct(r.warm, 0.95))} ms)`).join("; ")}.` : `Every call has a warm p95 under ${TARGET.apiMs} ms.`, "");
  out.push(table(["Call", "Institution", "Size", "Warm p50", "Warm p95", "Cold median", "Cold slowest"], api.rows.map((r) => [r.name, r.tenant, kb(r.bytes), n(pct(r.warm, 0.5)), n(pct(r.warm, 0.95)), n(pct(r.cold, 0.5)), n(Math.max(...r.cold))])), "");
  out.push("## Documents prepared in the background", "", "One sample each. The request is answered at once; the file is built afterwards.", "", table(["Document", "Institution", "Request answered (ms)", "Ready after (ms)", "Size", "Result"], api.docs.map((d) => [d.name, d.tenant, n(d.answered), n(d.ready), kb(d.bytes), d.status])), "");
}
if (pages) {
  out.push("## Pages", "", `Time until the page shows its heading and nothing on it is still loading, in ${pages.version.replace("HeadlessChrome", "headless Chrome")}. Web fonts are blocked. "Loaded" starts from an empty browser; "in the app" is a click on a page not opened before in that visit, after all records have loaded. The inventory page is the one opened to load them, so it has no such time.`, "");
  out.push(table(["Page", "Institution", "Dashboard", "Loaded p50", "Loaded p95", "In the app p50", "In the app p95", "Cold median", "Cold slowest"], pages.rows.map((r) => [r.path, r.tenant, r.dashboard ? "yes" : "", n(pct(r.load, 0.5)), n(pct(r.load, 0.95)), n(pct(r.inApp, 0.5)), n(pct(r.inApp, 0.95)), n(pct(r.cold, 0.5)), n(Math.max(...r.cold))])), "");
  out.push(`All records in the browser (needed by the governance, case and report pages), warm median: ${TENANTS.map((t) => `${t} ${n(pct(pages.full.filter((f) => f.tenant === t).map((f) => f.ms), 0.5))} ms`).join(", ")}.`, "");
}
out.push("## Setup", "", `- ${cpus()[0].model.trim()}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB; Node ${process.version}; took ${minutes.toFixed(0)} minutes`, `- \`--warm ${WARM} --cold ${COLD} --pages ${PAGES}\``, "- Percentiles use the nearest-rank method.", "");
writeFileSync(OUT, out.join("\n")); if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ started, api, pages }, null, 1));
console.log(`Wrote ${OUT}`); for (const s of summary) console.log(s.join("  ")); process.exit(0);
