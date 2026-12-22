"""An access review that changes while it is open, in a real browser, with the stand-in identity provider.

Not part of npm test: it needs Python Playwright, Chrome and a local Postgres.
  node scripts/build.mjs && python3 tests/browser/access_review_browser.py [screenshot folder]
with DATABASE_URL and LT_MASTER_KEY set, on a seeded database made for testing, with no open review at hcb: it first forgets the people seen there, and its review
is append-only and stays. It refuses a database that is not on this machine.
"""
import csv, io, json, os, subprocess, sys
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SHOTS = sys.argv[1] if len(sys.argv) > 1 else None
# Starts the provider and the app. Each input line is the next person to sign in.
HARNESS = r"""
import { createInterface } from "node:readline"; import { randomUUID } from "node:crypto";
import { freePort, startApp } from "./tests/helpers/app.mjs"; import { startIdp } from "./tests/helpers/idp.mjs"; import { ownerClient } from "./server/db.js";
const T = "hcb"; const run = randomUUID(); const owner = await ownerClient(); await owner.query("SELECT set_config('lt.tenant_id', $1, false)", [T]); await owner.query("DELETE FROM lt.signin_people WHERE tenant_id = $1", [T]);
const idp = await startIdp(); const port = await freePort(); const origin = "http://localhost:" + port; idp.redirectUris.add(origin + "/api/auth/callback");
const role = (role) => ({ tenant: T, role });
const app = await startApp({ LT_OIDC_ISSUER: idp.issuer, LT_OIDC_CLIENT_ID: idp.clientId, LT_OIDC_CLIENT_SECRET: idp.clientSecret, LT_OIDC_STRONG_ACR: "phr,phrh", LT_OIDC_STRONG_AMR: "mfa", LT_PUBLIC_ORIGIN: origin, LT_DEMO_MODE: "on", LT_ENCOMPASS_MODE: "mock",
  LT_OIDC_GROUP_MAP: JSON.stringify({ comp: role("compliance_officer"), admin: role("system_admin"), uw: role("underwriter") }) }, port);
console.log(JSON.stringify({ origin }));
for await (const line of createInterface({ input: process.stdin })) { const p = JSON.parse(line); await owner.query("DELETE FROM lt.rate_limits WHERE bucket LIKE 'auth-%'"); idp.person = { sub: p.name + run, name: p.name, groups: [p.group] }; console.log("{}"); }
await app.stop(); await owner.query("DELETE FROM lt.signin_people WHERE tenant_id = 'hcb' AND user_name = ANY ($1)", [["Casey Compliance", "Alex Admin", "Pat Promoted", "Nico New"]]); await owner.end(); await idp.close(); process.exit(0);
"""
from urllib.parse import urlsplit
if urlsplit(os.environ.get("DATABASE_URL", "")).hostname not in ("localhost", "127.0.0.1"): sys.exit("This test deletes sign-in records and runs only against a database on localhost.")
results = []
def check(name, ok, detail=""):
    results.append(bool(ok)); print(("PASS  " if ok else "FAIL  ") + name + ("" if ok else f"  ({detail})"), flush=True)

h = subprocess.Popen(["node", "--input-type=module", "-e", HARNESS], cwd=ROOT, env={**os.environ, "VERCEL": "", "VERCEL_ENV": ""}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def tell(p): h.stdin.write(json.dumps(p) + "\n"); h.stdin.flush(); return json.loads(h.stdout.readline())
site = json.loads(h.stdout.readline())["origin"]
try:
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-proxy-server"]); problems = []
        def sign_in(name, group):
            tell({"name": name, "group": group}); page = chrome.new_context(viewport={"width": 1280, "height": 900}, accept_downloads=True).new_page()
            page.on("pageerror", lambda e: problems.append(str(e))); page.goto(site + "/api/auth/start?returnTo=/%23/app/admin?tab=access-reviews"); return page
        def shot(page, name):
            if SHOTS: os.makedirs(SHOTS, exist_ok=True); page.screenshot(path=f"{SHOTS}/{name}.png", full_page=True)
        def unlock(page):
            page.fill("textarea[placeholder^='e.g.']", "Quarterly access review for examiners"); page.click("button:has-text('Request administrator access')"); page.wait_for_selector("button:has-text('Request administrator access')", state="detached")
        def decide(page, person, button="Confirm", note="Still needs this role"):
            row = page.locator("tr", has_text=person).filter(has=page.locator(f"button:text-is('{button}')")).first; row.locator(f"button:text-is('{button}')").click()
            page.fill(".modal textarea", note); page.locator(".modal-f button").last.click(); page.wait_for_selector(".modal", state="detached")
        a = sign_in("Casey Compliance", "comp"); a.wait_for_selector("text=What this covers", timeout=60000); b = sign_in("Alex Admin", "admin"); b.wait_for_selector("text=What this covers", timeout=60000); sign_in("Pat Promoted", "uw").wait_for_selector("#main", timeout=60000)
        a.reload(); a.wait_for_selector("text=What this covers", timeout=60000); unlock(a); a.click("button:has-text('Start a review')"); a.wait_for_selector("text=3 still to decide"); decide(a, "Pat Promoted"); decide(a, "Alex Admin"); a.wait_for_selector("text=1 still to decide")

        # Pat becomes an administrator and Nico signs in for the first time, while the page is open.
        sign_in("Pat Promoted", "admin").wait_for_selector("#main", timeout=60000); sign_in("Nico New", "uw").wait_for_selector("#main", timeout=60000)
        a.reload(); a.wait_for_selector("text=Access has changed since this list was updated", timeout=60000); box = a.inner_text(".callout.c-warn"); shot(a, "1-changed")
        check("The page names who changed and how", "Pat Promoted, system administrator: Role changed, was underwriter." in box and "Nico New, underwriter: First seen after the review started." in box, box)
        check("The review cannot be completed", a.is_disabled("button:has-text('Complete review')"))
        a.click("button:has-text('Update the list')"); a.wait_for_selector("text=Replaced entries"); shot(a, "2-updated"); now = a.locator("tr", has_text="Pat Promoted").first.inner_text()
        check("The new role needs its own decision, and the old one is kept", "System administrator" in now and "was underwriter" in now and a.locator("tr", has_text="Pat Promoted").count() == 2 and a.locator("text=3 still to decide").count() == 1, now)

        # The other reviewer has the page open when Pat changes back: the decision is refused and explained.
        b.goto(a.url); b.reload(); b.wait_for_selector("text=3 still to decide", timeout=60000); unlock(b); sign_in("Pat Promoted", "uw").wait_for_selector("#main", timeout=60000)
        row = b.locator("tr", has_text="Pat Promoted").first; row.locator("button:text-is('Confirm')").click(); b.fill(".modal textarea", "Yes, an administrator"); b.locator(".modal-f button").last.click(); b.wait_for_selector(".toast.t-error"); said = b.inner_text(".toast.t-error"); shot(b, "3-stale")
        check("A decision on a role that just changed is not saved, and the page says why", "This decision was not saved" in said, said)
        b.wait_for_selector("tr:has-text('was system administrator')"); decide(b, "Pat Promoted"); decide(b, "Nico New"); decide(b, "Casey Compliance"); b.wait_for_selector("text=Every person has a decision")
        b.click("button:has-text('Complete review')"); b.wait_for_selector("text=Yes, at completion"); shot(b, "4-completed"); check("Once everything is decided the review completes, compared with current access", "matches what was completed" in b.inner_text("main"))
        with b.expect_download() as d: b.click(".card button:has-text('CSV')")
        rows = list(csv.DictReader(io.StringIO(open(d.value.path(), encoding="utf-8").read()))); pat = [(r["role"], r["entry_status"]) for r in rows if r["person_name"] == "Pat Promoted"]
        check("The CSV has every version of the entry and says the review was compared", len(pat) == 3 and pat[-1] == ("Underwriter", "Current") and all(r["compared_with_current_access"] == "Yes" for r in rows), str(pat))
        with b.expect_download() as d: b.click(".card button:has-text('PDF')")
        pdf = open(d.value.path(), "rb").read(); check("The PDF downloads", pdf[:5] == b"%PDF-")
        if SHOTS: open(f"{SHOTS}/review.pdf", "wb").write(pdf)

        # Demo: refusals by a visitor show in the demo's operations page, marked as not sent.
        v = chrome.new_context(viewport={"width": 390, "height": 844}).new_page(); v.on("pageerror", lambda e: problems.append(str(e))); v.goto(site + "/#/signin"); v.click(".personas .role-i:has-text('Compliance officer')"); v.wait_for_selector("#main", timeout=60000)
        POST = "async ([op, body]) => (await fetch('/api/auth?op=' + op, { method: 'POST', headers: { 'content-type': 'application/json', 'x-lt-request': '1' }, body: JSON.stringify(body) })).status"
        v.evaluate(POST, ["elevate", {"reason": "Trying the removal in the demo"}]); v.evaluate(POST, ["access-change", {"user": "EMP-104", "action": "remove", "note": "Demo removal"}]); codes = [v.evaluate(POST, ["demo", {"tenant": "crfcu", "role": "underwriter", "user": "EMP-104"}]) for _ in range(6)]
        v.wait_for_timeout(1000); v.goto(site + "/#/app/admin?tab=operations"); v.reload(); v.wait_for_selector("text=one demo person", timeout=60000); shot(v, "5-demo-alert"); line = v.locator("tr", has_text="one demo person").first.inner_text()
        check("The demo shows the alert its visitor caused, and that it is not sent", codes == [403] * 6 and "Shown here only: caused by the demo" in line, line); check("The page fits a phone", v.evaluate("document.documentElement.scrollWidth") <= 390)
        check("No page errors", not problems, str(problems[:3])); chrome.close()
finally:
    h.stdin.close(); h.wait(timeout=20)
print(f"\n{sum(results)}/{len(results)} browser checks passed")
sys.exit(0 if results and all(results) else 1)
