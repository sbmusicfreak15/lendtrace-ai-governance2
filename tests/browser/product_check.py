"""Browser check of the fair lending pages for five roles, around a recorded decision (local only; Python Playwright and Chrome).

  Start the app as described in actions_check.py, on a workspace without recorded actions (new database or after a reset), then: BASE=http://localhost:47391/ python3 tests/browser/product_check.py [folder for screenshots]
"""
import os, sys, re
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://localhost:47391/"); SHOTS = sys.argv[1] if len(sys.argv) > 1 else None
results = []
def check(name, ok, detail=""):
    results.append(bool(ok)); print(("PASS  " if ok else "FAIL  ") + name + (f" ({detail})" if detail else ""))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-proxy-server"]); errors = []
    def person(role, tenant="crfcu"):
        c = b.new_context(viewport={"width": 1360, "height": 1000}); pg = c.new_page()
        pg.on("pageerror", lambda e: errors.append(f"{role}: {str(e)[:200]}"))
        pg.on("console", lambda m: errors.append(f"{role}: {m.text[:200]}") if m.type == "error" and "NAME_NOT_RESOLVED" not in m.text and "422" not in m.text else None)
        r = c.request.post(BASE + "api/auth?op=demo", data={"tenant": tenant, "role": role}, headers={"origin": BASE.rstrip("/"), "x-lt-request": "1"}); assert r.status == 200, r.text()
        return pg
    def go(pg, path):
        pg.goto(BASE + "#" + path); pg.reload(); pg.wait_for_selector("main h1, main .restricted"); pg.wait_for_selector("main .view-loading", state="detached", timeout=20000)
    def shot(pg, name):
        if SHOTS: os.makedirs(SHOTS, exist_ok=True); pg.screenshot(path=os.path.join(SHOTS, name + ".png"), full_page=True)
    def table(pg): return pg.locator("main table.tbl").first.inner_text()
    def regression(pg): go(pg, "/app/fairness"); pg.get_by_role("tab", name="Regression analysis").click(); pg.wait_for_selector("text=Saved runs"); pg.wait_for_timeout(500)

    co, ex, rm, uw, xm = (person(r) for r in ("compliance_officer", "executive", "risk_manager", "underwriter", "external_examiner"))
    before = {}
    for name, pg in (("executive", ex), ("risk manager", rm), ("compliance officer", co)):
        go(pg, "/app/fairness?metric=denial"); before[name] = table(pg); noted = "last data load" in pg.inner_text("main").lower()
        check(f"{name}: cohort table, {'with' if name != 'compliance officer' else 'without'} the note on the last data load", noted == (name != "compliance officer"))

    regression(co); check("compliance officer: the page opens with the standard set", co.locator("button:has-text('Run and save the standard set')").count() == 1)
    co.click("button:has-text('Run and save the standard set')"); co.wait_for_selector("h4 >> nth=8", timeout=60000); check("compliance officer: the standard run saves with nine models", co.locator("section.reg-model").count() == 9)
    run = re.search(r"Run (\d+)", co.locator("main h3, main .card-t, main h2").filter(has_text=re.compile(r"^Run \d+")).first.inner_text()).group(1); shot(co, "compliance-standard-run")

    # One decision by the underwriter.
    go(uw, "/app/fairness"); check("underwriter: fair lending analytics are refused", uw.locator("main .restricted").count() == 1 and uw.locator("main table").count() == 0); shot(uw, "underwriter-fair-lending")
    go(uw, "/app/loans?final=pending"); uw.locator("main tbody tr").first.click(); uw.click("text=Complete human review"); uw.wait_for_selector(".modal")
    uw.select_option(".modal select >> nth=0", "decline"); uw.locator(".modal .checks input").first.set_checked(True); uw.fill(".modal textarea >> nth=0", "Verified two undisclosed tradelines; recalculated DTI exceeds the policy maximum."); uw.click(".modal button:has-text('Record')"); uw.wait_for_selector(".modal", state="detached"); uw.wait_for_selector(".decision-strip >> text=Declined"); check("underwriter: records a decision", True)

    for name, pg in (("executive", ex), ("risk manager", rm), ("compliance officer", co)):
        go(pg, "/app/fairness?metric=denial"); same = table(pg) == before[name]
        check(f"{name}: the table {'does not move' if name != 'compliance officer' else 'counts the new decision'}", same == (name != "compliance officer"))
    regression(co); co.locator("table.tbl tbody tr", has=co.locator(f"strong:text-is('{run}')")).first.click(); co.wait_for_selector("button:has-text('Reproduce')"); co.click("button:has-text('Reproduce')"); co.wait_for_selector("text=identical results", timeout=60000)
    check("compliance officer: the earlier run reproduces and the page counts the later action", re.search(r"\b1 action has been recorded since the run", co.inner_text("main"))); shot(co, "compliance-reproduced")
    co.get_by_label("Age band").first.click(); check("compliance officer: a changed setting is labelled exploratory before it runs", co.locator("button:has-text('Run and save as exploratory')").count() == 1)
    co.click("button:has-text('Run and save as exploratory')"); co.wait_for_selector("text=Exploratory run", timeout=60000); check("compliance officer: and on the saved run", True)

    for name, pg in (("executive", ex), ("risk manager", rm)):
        regression(pg); no_form = pg.locator("button:has-text('Run and save')").count() == 0
        pg.locator("table.tbl tbody tr", has=pg.locator(f"strong:text-is('{run}')")).first.click(); pg.wait_for_selector("section.reg-model"); text = pg.inner_text("main")
        check(f"{name}: reads the run without counts by group and cannot create one", no_form and "Counts and rates by group are not shown to your role" in text); shot(pg, name.replace(" ", "-") + "-run")
        rows = pg.locator("table.tbl tbody tr", has_text="Not shown"); hidden = rows.count(); rows.first.click(); pg.wait_for_selector("text=Results not shown to your role"); check(f"{name}: the run saved after the decision is listed without results", hidden >= 1 and pg.locator("section.reg-model").count() == 0); shot(pg, name.replace(" ", "-") + "-withheld")
        go(pg, "/app"); check(f"{name}: overview opens", pg.locator("main h1").count() == 1)

    xm.goto(BASE + "#/app/reports?tab=exam-room"); xm.wait_for_selector(".exam-item"); check("examiner: the shared package opens", xm.locator(".pol-list button").count() == 1); shot(xm, "examiner")
    api = lambda pg, q: pg.context.request.get(BASE + "api/data?" + q).status
    st = {q: api(xm, q) for q in ("op=view&name=fairness", "op=analysis&part=list", f"op=analysis&part=run&id={run}", f"op=analysis&part=reproduce&id={run}")}; check("examiner: no fair lending page or saved run", all(v == 403 for v in st.values()), str(st))
    st = {q: api(uw, q) for q in st}; check("underwriter: no fair lending page or saved run", all(v == 403 for v in st.values()), str(st))
    check("no page errors", not errors, "; ".join(errors[:4])); b.close()
print(f"{sum(results)}/{len(results)} browser checks passed"); sys.exit(0 if all(results) else 1)
