"""Browser check of second approvals with real demo sessions (local only). Start the server as described in actions_check.py.

Checks: one visitor plays both people through the persona switch and the record says so; in two browsers the named approver sees
the request, declines with a reason, and the reviewer sees it; a proposal can be withdrawn; the application stays pending until
someone confirms.
"""
import os, sys
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://localhost:47391/"); SHOTS = os.environ.get("SHOTS")
HELOC, OUTSIDE = "LN-2026-190009", "LN-2026-190007"
results = []
def check(name, ok, detail=""):
    results.append(bool(ok)); print(("PASS  " if ok else "FAIL  ") + name + (f" ({detail})" if detail else ""))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-proxy-server"]); errors = []
    def person(role, width=1360):
        pg = b.new_context(viewport={"width": width, "height": 900}).new_page()
        pg.on("pageerror", lambda e: errors.append(str(e)[:200])); pg.on("console", lambda m: errors.append(m.text[:200]) if m.type == "error" and "NAME_NOT_RESOLVED" not in m.text else None)
        pg.goto(BASE + "#/app"); pg.locator(".personas button", has_text=role).first.click(); pg.wait_for_selector("main h1:not(:text('Sign in'))"); return pg
    def go(pg, path): pg.goto(BASE + "#" + path); pg.wait_for_selector("main h1"); pg.wait_for_selector("main .view-loading", state="detached", timeout=20000)
    def shot(pg, name):
        if SHOTS: pg.screenshot(path=f"{SHOTS}/{name}.png", full_page=True)
    def propose(pg, loan):
        go(pg, "/app/loans/" + loan); pg.click("text=Complete human review"); pg.select_option(".modal select >> nth=0", "approve")
        pg.fill(".modal textarea >> nth=0", "Income and reserves verified against the documents on file."); sel = pg.locator(".modal label.field", has_text="Secondary approver").locator("select"); names = sel.inner_text()
        sel.select_option("EMP-201"); shot(pg, "review"); pg.click(".modal button:has-text('Send for second approval')"); pg.wait_for_selector("text=waiting for Rachel Moreno"); return names
    strip = lambda pg: pg.inner_text(".decision-strip")

    # One visitor plays both people.
    v = person("Underwriter"); names = propose(v, HELOC); shot(v, "waiting")
    check("only managers with enough authority are offered", "Rachel Moreno" in names and "Sofia Delgado" not in names)
    check("a proposal leaves the application pending", "Pending" in strip(v) and "Awaiting second approval" in strip(v) and v.locator("text=Complete human review").count() == 0)
    check("the proposer can withdraw but not confirm", v.locator("button:has-text('Withdraw proposal')").count() == 1 and v.locator("button:has-text('Confirm decision')").count() == 0)
    go(v, "/app/loans?final=pending"); check("the list marks it", v.locator("main tbody tr", has_text=HELOC).locator("text=Second approval").count() == 1)
    go(v, "/app/loans/" + HELOC); v.click("button:has-text('Continue as Rachel Moreno (demo)')"); v.wait_for_selector("button:has-text('Confirm decision')")
    check("the switch to the approver is one click and says it is the same visit", "same demo visit" in v.inner_text(".toasts") and "Rachel Moreno" in v.inner_text(".profile"))
    v.wait_for_selector(".nav-i:has-text('Second Approvals') .nav-c"); check("the navigation shows what is waiting for this person", v.inner_text(".nav-i:has-text('Second Approvals') .nav-c") == "1")
    v.click("button:has-text('Confirm decision')"); shot(v, "confirm"); told = "Demo personas are not verified people" in v.inner_text(".modal"); v.click(".modal button:has-text('Confirm: approve')"); v.wait_for_selector(".decision-strip >> text=Approved")
    check("confirming makes it final, and the page says both steps came from one visit", told and "does not show that two people took part" in v.inner_text("main")); shot(v, "confirmed")

    # Two browsers.
    u, m = person("Underwriter"), person("Lending manager"); propose(u, OUTSIDE)
    go(m, "/app/approvals"); m.wait_for_selector("text=Waiting for you (1)"); shot(m, "queue"); check("the named approver finds the request in the queue", OUTSIDE in m.inner_text("main"))
    m.click("button:has-text('Decline')"); off = m.locator(".modal button:has-text('Decline proposal')").is_disabled(); m.fill(".modal textarea", "The verified income does not support this amount."); m.click(".modal button:has-text('Decline proposal')"); m.wait_for_selector("text=Waiting for you (0)")
    u.reload(); u.wait_for_selector("text=Second approval declined"); check("a decline needs a reason, and the reviewer sees it", off and "does not support this amount" in u.inner_text("main") and "separate demo visits" in u.inner_text("main") and "Pending" in strip(u))
    propose(u, OUTSIDE); m.reload(); m.wait_for_selector("text=1 earlier proposal declined"); check("a second attempt tells the approver about the first", True)
    u.click("button:has-text('Withdraw proposal')"); u.click(".modal button:has-text('Withdraw proposal')"); u.wait_for_selector("text=Second approval withdrawn"); check("the proposer can withdraw", "Awaiting review" in strip(u))
    c = person("Compliance officer"); go(c, "/app/approvals"); check("compliance sees the history without any buttons to answer", c.locator("tbody tr").count() == 3 and c.locator("main button:has-text('Confirm decision')").count() == 0); shot(c, "history")
    go(c, "/app/oversight"); check("Human Oversight shows how many are waiting", c.locator("text=Awaiting second approval").count() == 1)
    x = person("Executive"); go(x, "/app"); x.goto(BASE + "#/app/approvals"); x.wait_for_selector("text=Restricted"); check("executives do not see borrower-level proposals", True)
    n = person("Lending manager", width=390); go(n, "/app/approvals"); check("no sideways scrolling on a phone", n.evaluate("document.documentElement.scrollWidth") <= 392, str(n.evaluate("document.documentElement.scrollWidth"))); shot(n, "phone")
    check("no page errors", not errors, "; ".join(errors[:3])); b.close()
print(f"{sum(results)}/{len(results)} browser checks passed"); sys.exit(0 if all(results) else 1)
