"""Browser check of server-side actions with real demo sessions (local only; needs Python Playwright and Chrome).

  Set DATABASE_URL (localhost, migrated and seeded), LT_MASTER_KEY, LT_DEMO_MODE=on and LT_ENCOMPASS_MODE=mock, then:
  node scripts/build-server.mjs && node scripts/build.mjs && PORT=47391 node scripts/serve.mjs &
  python3 tests/browser/actions_check.py

Checks: an action recorded in one signed-in browser appears in another; free text from another visitor stays text; no request
downloads the dataset; reports and exports work; role limits hold; thresholds need administrator access; a package shared by a
compliance officer reaches the examiner and leaves again when it is withdrawn.
"""
import os, sys, time
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://localhost:47391/")
results = []
def check(name, ok, detail=""):
    results.append(ok); print(("PASS  " if ok else "FAIL  ") + name + (f" ({detail})" if detail else ""))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-proxy-server"])
    net, errors = [], []
    def context(role, user=None, journal=False):
        """Signs in through the persona cards, or through the same endpoint when a particular person is needed."""
        c = b.new_context(viewport={"width": 1360, "height": 900}, accept_downloads=True)
        if journal: c.add_init_script("if(!sessionStorage.t){sessionStorage.t=1;localStorage.setItem('lendtrace.journal.v1.crfcu','[{\"id\":\"JA-1\"}]');}")
        pg = c.new_page()
        pg.on("pageerror", lambda e: errors.append(str(e)[:200]))
        pg.on("console", lambda m: errors.append(m.text[:200]) if m.type == "error" and "NAME_NOT_RESOLVED" not in m.text and "422" not in m.text else None)
        def seen(r):
            if "/api/" in r.url:
                try: size = len(r.body())
                except Exception: size = 0
                net.append((r.request.method, r.url.split("/api/")[1][:80], r.status, size))
        pg.on("response", seen)
        if user:
            r = c.request.post(BASE + "api/auth?op=demo", data={"tenant": "crfcu", "role": role, "user": user}, headers={"origin": BASE.rstrip("/"), "x-lt-request": "1"}); assert r.status == 200, r.text()
        else:
            pg.goto(BASE + "#/app"); pg.locator(".personas button", has_text=role).first.click(); pg.wait_for_selector("main h1:not(:text('Sign in'))")
        cookie = [k for k in c.cookies() if "lt" in k["name"].lower()]; assert cookie and cookie[0]["httpOnly"]
        return pg
    def api(pg, query):
        """What this browser's session gets from the data endpoint, whatever the page offers."""
        return pg.context.request.get(BASE + "api/data?" + query)
    def go(pg, path): pg.goto(BASE + "#" + path); pg.wait_for_selector("main h1"); pg.wait_for_selector("main .view-loading", state="detached", timeout=20000)
    tag = str(int(time.time()))

    a = context("compliance_officer", "EMP-302", journal=True); z = context("compliance_officer", "EMP-301")
    go(a, "/app"); check("old journal: notice shown and storage cleared", "Actions are now recorded on the server" in a.inner_text("body") and a.evaluate("Object.keys(localStorage).filter(k=>k.startsWith('lendtrace.journal')).length") == 0)
    a.reload(); a.wait_for_selector("main h1"); check("old journal: notice does not come back", "Actions are now recorded on the server" not in a.inner_text("body"))

    go(z, "/app/complaints"); before = z.inner_text(".nav-c")
    go(a, "/app/complaints"); a.click("text=New complaint"); a.fill(".modal textarea", f"<img src=x onerror=window.pwned=1> visitor {tag} alleges an unfair denial"); a.fill(".modal input.mono", "LN-DEMO-1002")
    a.dblclick(".modal button:has-text('Create')"); a.wait_for_url("**#/app/complaints/CMP-*"); a.wait_for_selector("text=visitor " + tag); cid = a.url.split("/")[-1]
    z.reload(); z.wait_for_selector("main h1"); z.wait_for_selector(".nav-c"); after = z.inner_text(".nav-c")
    check("an action in one browser appears in another", int(after) == int(before) + 1, f"open complaints {before} then {after}; a double click recorded one")
    go(z, "/app/complaints/" + cid); z.wait_for_selector("text=visitor " + tag); z.wait_for_timeout(300)
    check("free text from another visitor stays text", z.evaluate("window.pwned") is None and z.locator("img[src='x']").count() == 0)
    a.click("text=History & notes"); a.fill("main textarea", "Note " + tag); a.click("text=Add note"); a.wait_for_selector(".note:has-text('Note " + tag + "')")
    z.wait_for_timeout(10_500); z.evaluate("window.dispatchEvent(new Event('focus'))"); z.click("text=History & notes"); z.wait_for_selector(".note:has-text('Note " + tag + "')", timeout=8000)
    check("the other browser sees it when it gets focus again", True)
    z.click("text=Draft response"); z.click("text=Generate draft response"); z.wait_for_selector("pre.draft"); z.click("button:has-text('Approve draft')"); z.wait_for_selector(".toast:has-text('other than its preparer')")
    a.reload(); a.click("text=Draft response"); a.click("button:has-text('Approve draft')"); a.wait_for_selector("text=Approved by Nadia Farouk"); check("segregation of duties: the preparer is refused, a second person may approve", True)
    with a.expect_download() as d: a.click("text=Evidence package (PDF)")
    check("evidence package PDF", open(d.value.path(), "rb").read(4) == b"%PDF", f"{os.path.getsize(d.value.path())} bytes")

    go(a, "/app/loans?final=pending"); a.locator("main tbody tr").first.click(); a.wait_for_selector(".decision-strip")
    check("a compliance officer is not offered the human review", a.locator("text=Complete human review").count() == 0)
    go(a, "/app/ledger?chain=database"); a.wait_for_selector("text=Recorded"); check("ledger lists recorded actions, labelled", a.locator("main tbody tr").count() > 0)
    a.locator("main tbody tr").first.click(); a.wait_for_selector("text=Database ledger, record"); a.wait_for_selector("text=Verified — content matches hash"); check("a recorded action shows its database hash and check", True)
    go(a, "/app/ledger?view=integrity"); a.click("text=Run verification"); a.wait_for_selector("text=Chain intact, actions match", timeout=30000); check("verification runs on the server and is recorded", "Nadia Farouk" in a.inner_text("main"))
    a.fill("input[aria-label='Global search']", "LN-DEMO-1005"); a.wait_for_selector(".sr-i"); check("global search answers from the server", a.locator(".sr-i").count() >= 1)
    go(a, "/app/reports")
    for i, kind in ((0, b"%PDF"), (2, b"%PDF")):
        with a.expect_download() as d: a.locator(".report-grid button:has-text('PDF')").nth(i).click()
        check(f"report {i} PDF", open(d.value.path(), "rb").read(4) == kind); a.wait_for_timeout(400)
    with a.expect_download() as d: a.locator(".report-grid button:has-text('CSV')").nth(3).click()
    check("report CSV", b"justification" in open(d.value.path(), "rb").read(200))

    u = context("Underwriter"); go(u, "/app/loans?final=pending"); u.locator("main tbody tr").first.click(); u.click("text=Complete human review"); u.wait_for_selector(".modal")
    u.select_option(".modal select >> nth=0", "decline"); u.locator(".modal .checks input").first.set_checked(True); u.fill(".modal textarea >> nth=0", "no"); u.click(".modal-f button:has-text('Record'), .modal button:has-text('Record')"); u.wait_for_selector(".toast.t-error")
    u.fill(".modal textarea >> nth=0", "Verified two undisclosed tradelines; recalculated DTI exceeds the policy maximum."); u.click(".modal button:has-text('Record')"); u.wait_for_selector(".modal", state="detached"); u.wait_for_selector(".decision-strip >> text=Declined"); check("human review through the page", True)
    s = context("System administrator"); go(s, "/app/integrations?tab=import"); s.click("text=Load JSON sample"); s.click("button:has-text('Validate')"); s.wait_for_selector("text=Validation result"); s.click("button:has-text('valid row(s)')"); s.wait_for_selector(".toast:has-text('accepted')"); check("import: checked and recorded on the server", True, s.inner_text(".toast >> nth=0"))
    go(s, "/app/admin?tab=integrity"); s.click("text=Simulate out-of-band edit"); s.wait_for_selector("text=Edit detected"); check("tamper simulation works on a copy", True)
    x = context("external_examiner", "EXT-801"); x.goto(BASE + "#/app/reports?tab=exam-room"); x.wait_for_selector(".exam-item"); x.locator(".exam-h").first.click(); x.wait_for_selector(".exam-b p, .exam-b dl, .exam-b .kv"); check("examiner opens a shared item", True)

    x.locator(".pol-list button").first.wait_for(); check("examiner sees only the shared package", x.locator(".pol-list button").count() == 1)
    go(a, "/app/reports"); a.get_by_role("tab", name="Examination evidence room").click(); a.locator(".pol-list button", has_text="Not shared").first.click(); a.click("text=Share with examiner"); a.wait_for_selector(".toast:has-text('Shared with examiner')")
    x.reload(); x.wait_for_selector(".pol-list button >> nth=1"); check("a package shared in one browser reaches the examiner in another", x.locator(".pol-list button").count() == 2)
    refused = {q: api(x, q).status for q in ("op=view&name=loans", "op=view&name=overview", "op=view&name=ledger", "op=view&name=complaints", "op=view&name=report&id=complaints&format=pdf", "op=snapshot&part=core")}
    check("nothing else reaches the examiner", all(v in (400, 403) for v in refused.values()), str(refused))
    a.click("button:has-text('Withdraw')"); a.wait_for_selector(".toast:has-text('Withdrawn from examiner')"); x.reload(); x.wait_for_selector(".pol-list button"); x.wait_for_timeout(500)
    check("withdrawing it takes it away", x.locator(".pol-list button").count() == 1)

    s.reload(); s.get_by_role("tab", name="Thresholds").click(); s.wait_for_selector("text=PSI alert level"); field = s.locator("label.field", has_text="PSI alert level").locator("input"); old = field.input_value(); new = "0.31" if old != "0.31" else "0.32"
    gated = s.locator("button:has-text('Request administrator access')").count() == 1 and s.locator("main button:has-text('Save')").count() == 0
    s.click("button:has-text('Request administrator access')"); s.fill(".modal textarea", "Browser check of threshold change " + tag); s.click(".modal button:has-text('Request administrator access')"); s.wait_for_selector("main button:has-text('Save')")
    field.fill(new); s.click("main button:has-text('Save')"); s.wait_for_selector(".toast:has-text('hreshold')"); s.reload(); s.get_by_role("tab", name="Thresholds").click(); s.wait_for_selector("text=PSI alert level")
    check("thresholds: administrator access is asked for, then the change is saved", gated and s.locator("label.field", has_text="PSI alert level").locator("input").input_value() == new, f"{old} to {new}")
    s.get_by_role("tab", name="Admin access").click(); s.wait_for_selector("td:has-text('Change monitoring thresholds')"); check("the change is in the admin audit trail", True)

    pages = [n for n in net if "format=csv" not in n[1]]  # an export the user asks for may be larger
    big = sorted(pages, key=lambda n: -n[3])[:3]; total = sum(n[3] for n in net)
    check("no dataset download: no snapshot request, no page view over 100 KB", not any("snapshot" in n[1] for n in net) and big[0][3] < 100_000, f"{len(net)} API calls, {total // 1024} KB in all, largest {big}")
    check("no page errors", not errors, "; ".join(errors[:4])); check("only expected statuses", {n[2] for n in net} <= {200, 201, 202, 422}, str({n[2] for n in net}))
    b.close()
print(f"{sum(results)}/{len(results)} browser checks passed"); sys.exit(0 if all(results) else 1)
