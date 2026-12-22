"""Passkeys in a real browser, with Chrome's virtual authenticator (DevTools protocol, WebAuthn domain).

Not part of npm test: it needs Python Playwright, Chrome and a local Postgres.
  node scripts/build.mjs && python3 tests/browser/mfa_browser.py [screenshot folder]
with DATABASE_URL and LT_MASTER_KEY set, on a freshly seeded database (it starts an access review at hcb). Starts and stops its own two servers.
"""
import json, os, re, subprocess, sys, time, urllib.request
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PORT, OTHER = 4391, 4392
SITE, WRONG = f"http://localhost:{PORT}", f"http://localhost:{OTHER}"
SHOTS = sys.argv[1] if len(sys.argv) > 1 else None
ENV = {**os.environ, "LT_DEMO_MODE": "on", "LT_ENCOMPASS_MODE": "mock", "VERCEL": "", "VERCEL_ENV": "", "LT_WEBAUTHN_RP_ID": "localhost", "LT_WEBAUTHN_ORIGIN": SITE}
for k in list(ENV):
    if k.startswith("LT_OIDC_"): del ENV[k]
results = []

def node(code):
    return subprocess.run(["node", "--input-type=module", "-e", code], cwd=ROOT, env=ENV, check=True, capture_output=True, text=True).stdout.strip()
def sql(text):
    node(f"const {{ ownerClient }} = await import('./server/db.js'); const c = await ownerClient(); await c.query(\"SELECT set_config('lt.tenant_id', 'hcb', false)\"); await c.query({json.dumps(text)}); await c.end();")
def calm():
    sql("DELETE FROM lt.rate_limits WHERE bucket LIKE 'auth-%'"); sql("TRUNCATE lt.passkey_throttle")
def check(name, ok, detail=""):
    results.append(bool(ok)); print(("PASS  " if ok else "FAIL  ") + name + ("" if ok else f"  ({detail})"), flush=True)

class Person:
    """One browser with one virtual authenticator that can be told whether its owner passes the PIN or fingerprint."""
    def __init__(self, browser):
        self.ctx = browser.new_context(viewport={"width": 1280, "height": 900}); self.page = self.ctx.new_page(); self.problems = []
        self.page.on("console", lambda m: self.problems.append(m.text) if m.type == "error" and "Content Security Policy" in m.text else None)
        self.page.on("pageerror", lambda e: self.problems.append(str(e)))
        self.cdp = self.ctx.new_cdp_session(self.page); self.cdp.send("WebAuthn.enable"); self.auth = self.add("internal")
    def add(self, transport):
        return self.cdp.send("WebAuthn.addVirtualAuthenticator", {"options": {"protocol": "ctap2", "transport": transport, "hasResidentKey": True, "hasUserVerification": True, "isUserVerified": True, "automaticPresenceSimulation": True}})["authenticatorId"]
    def keys(self, a=None): return self.cdp.send("WebAuthn.getCredentials", {"authenticatorId": a or self.auth})["credentials"]
    def verified(self, yes): self.cdp.send("WebAuthn.setUserVerified", {"authenticatorId": self.auth, "isUserVerified": yes})
    def join(self, link):
        self.page.goto("about:blank"); self.page.goto(link); p = self.page
        p.wait_for_selector("button:has-text('Create passkey'), .callout")
    def shot(self, name):
        if SHOTS: os.makedirs(SHOTS, exist_ok=True); self.page.screenshot(path=f"{SHOTS}/{name}.png", full_page=True)
    def sign_in(self):
        self.page.goto("about:blank"); self.page.goto(SITE + "/#/signin"); self.page.click("button:has-text('Sign in with a passkey')")
    def me(self): return self.page.evaluate("fetch('/api/auth?op=me').then(r => r.json()).then(r => r.session)")

# Runs the ceremony by hand in the page, so a step can be changed. Returns [status, error code, signed answer].
RAW = """async ({ uv }) => {
  const post = (op, body) => fetch('/api/auth?op=' + op, { method: 'POST', headers: { 'content-type': 'application/json', 'x-lt-request': '1' }, body: JSON.stringify(body) });
  const o = await (await post('passkey-options', {})).json(); if (!o.options) return [429, o.error, null];
  if (uv) o.options.userVerification = uv;
  const cred = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(o.options) });
  const response = cred.toJSON(); const r = await post('passkey-signin', { response }); return [r.status, (await r.json()).error ?? null, response]; }"""
POST = "async ([op, body]) => { const r = await fetch('/api/auth?op=' + op, { method: 'POST', headers: { 'content-type': 'application/json', 'x-lt-request': '1' }, body: JSON.stringify(body) }); return [r.status, (await r.json()).error ?? null]; }"

servers = [subprocess.Popen(["node", "scripts/serve.mjs"], cwd=ROOT, env={**ENV, "PORT": str(p)}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) for p in (PORT, OTHER)]
try:
    for base in (SITE, WRONG):
        for _ in range(240):
            try: urllib.request.build_opener(urllib.request.ProxyHandler({})).open(base + "/api/auth?op=me", timeout=10); break
            except OSError: time.sleep(0.25)
        else: raise RuntimeError("the server did not start: " + base)
    calm()
    def operator_invite(name, role):
        out = subprocess.run(["node", "scripts/passkey-invite.mjs", "--tenant", "hcb", "--name", name, "--role", role], cwd=ROOT, env=ENV, check=True, capture_output=True, text=True).stdout
        return re.search(r"http\S+", out).group(0)
    link = operator_invite("Browser Admin", "system_admin"); link_second = operator_invite("Browser Second", "compliance_officer")
    with sync_playwright() as pw:
        chrome = pw.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-proxy-server"])
        a = Person(chrome); p = a.page
        a.join(link); a.shot("1-join")
        check("Invitation page shows who it is for; the token leaves the address bar", "Browser Admin" in p.inner_text("main") and "token" not in p.url, p.url)
        a.verified(False); p.click("button:has-text('Create passkey')"); p.wait_for_selector(".callout"); check("Enrolment without PIN or fingerprint creates nothing", len(a.keys()) == 0 and "not created" in p.inner_text("main"), p.inner_text("main"))
        a.verified(True); p.fill("input", "Work laptop"); p.click("button:has-text('Create passkey')"); p.wait_for_selector("text=Your passkey is ready"); a.shot("2-ready")
        k = a.keys()[0]; check("Enrolment stores a discoverable passkey for this site", k["isResidentCredential"] and k["rpId"] == "localhost", str(k))
        a.join(link); check("A used invitation is refused", "cannot be used" in p.inner_text("main"), p.inner_text("main")); a.shot("3-used")

        a.sign_in(); p.wait_for_selector("#main", timeout=60000); s = a.me()
        check("Sign-in with the passkey, no name typed", s["role"] == "system_admin" and s["tenant"] == "hcb" and s["authMethod"] == "passkey" and not s["isDemo"], str(s))
        # Invite somebody through the interface.
        def unlock(page, tab):
            page.goto(SITE + "/#/app/admin?tab=" + tab); page.reload(); page.click("main button:has-text('Request administrator access')", timeout=60000)
            page.fill("textarea", "Managing people in the browser test"); page.locator("button:has-text('Request administrator access')").last.click()
        unlock(p, "passkeys"); p.wait_for_selector("button:has-text('Create invitation')"); p.fill("label:has-text('Name') input", "Browser Colleague"); p.select_option("label:has-text('Role') select", "compliance_officer"); p.click("button:has-text('Create invitation')")
        link2 = p.wait_for_selector(".callout code").inner_text(); a.shot("4-admin"); check("An administrator creates an invitation in the interface", re.match(re.escape(SITE) + r"/#/join\?token=[\w-]{43}$", link2), link2)

        b = Person(chrome); q = b.page; b.join(link2); check("A privileged invitation does nothing before a second person confirms it", "waiting for a second person" in q.inner_text("main"), q.inner_text("main")); b.shot("4b-waiting")
        check("The inviter has no confirm button", p.locator("button:text-is('Confirm')").count() == 0)
        two = Person(chrome); w = two.page; two.join(link_second); w.click("button:has-text('Create passkey')"); w.wait_for_selector("text=Your passkey is ready"); two.sign_in(); w.wait_for_selector("#main", timeout=60000)
        unlock(w, "passkeys"); w.wait_for_selector("button:text-is('Confirm')"); two.shot("4c-confirm"); w.click("button:text-is('Confirm')"); w.wait_for_selector("text=Confirmed. The link for Browser Colleague"); check("The compliance officer confirms it", True)
        b.join(link2); q.click("button:has-text('Create passkey')"); q.wait_for_selector("text=Your passkey is ready")
        q.goto("about:blank"); q.goto(SITE + "/#/signin"); q.wait_for_selector("button:has-text('Sign in with a passkey')"); b.shot("5-signin")
        st, err, answer = q.evaluate(RAW, {}); check("The colleague signs in", st == 200, str((st, err)))
        st, err = q.evaluate(POST, ["passkey-signin", {"response": answer}]); check("The same signed answer sent again is refused", st == 400 and err == "passkey_expired", str((st, err)))
        b.verified(False); st, err, _ = q.evaluate(RAW, {"uv": "discouraged"}); check("An answer without PIN or fingerprint is refused by the server", st == 401 and err == "passkey_refused", str((st, err)))
        b.sign_in(); q.wait_for_selector(".callout"); check("The page explains when the device does not confirm the person", "You are not signed in" in q.inner_text("main"), q.inner_text("main")); b.verified(True)
        q.goto(WRONG + "/#/signin"); q.wait_for_selector("text=Passkeys work only at"); b.shot("6-wrong-address")
        st, err, _ = q.evaluate(RAW, {}); check("A real passkey answer from another origin is refused", st == 401 and err == "passkey_refused", str((st, err)))

        # My passkeys: a second one on a security key, then remove the first.
        calm(); q.goto(SITE + "/#/signin"); b.sign_in(); q.wait_for_selector("#main", timeout=60000)
        q.click("button.profile"); q.click("button:has-text('My passkeys')"); q.wait_for_selector("text=You have one passkey"); check("With one passkey there is no remove button", q.locator("button:has-text('Remove')").count() == 0)
        first = b.auth; saved = b.keys()[0]; b.cdp.send("WebAuthn.removeVirtualAuthenticator", {"authenticatorId": first}); b.auth = b.add("usb")
        q.fill("input[aria-label='Name for the new passkey']", "Blue security key"); q.click("button:has-text('Add a passkey')"); q.wait_for_selector("text=Blue security key"); b.shot("7-my-passkeys"); check("A second passkey is added on a security key", len(b.keys()) == 1)
        q.locator("tr", has_not_text="Blue security key").locator("button:has-text('Remove')").click(); q.click("button:has-text('Confirm removal')"); q.wait_for_selector("text=You have one passkey"); check("The first passkey is removed", True)
        q.evaluate(POST, ["logout", {}]); second = b.keys()[0]; b.cdp.send("WebAuthn.clearCredentials", {"authenticatorId": b.auth}); b.cdp.send("WebAuthn.addCredential", {"authenticatorId": b.auth, "credential": saved})
        b.sign_in(); q.wait_for_selector(".callout"); check("The removed passkey no longer signs in", "was not accepted" in q.inner_text("main"), q.inner_text("main")); b.shot("8-removed")
        b.cdp.send("WebAuthn.clearCredentials", {"authenticatorId": b.auth}); b.cdp.send("WebAuthn.addCredential", {"authenticatorId": b.auth, "credential": second}); b.sign_in(); q.wait_for_selector("#main", timeout=60000); check("The remaining passkey does", b.me()["role"] == "compliance_officer")

        # Expired invitation.
        p.fill("label:has-text('Name') input", "Too Late"); p.select_option("label:has-text('Role') select", "underwriter"); p.click("button:has-text('Create invitation')"); p.wait_for_function("prev => { const c = document.querySelector('.callout code'); return c && c.textContent !== prev; }", arg=link2); link3 = p.inner_text(".callout code")
        sql("ALTER TABLE lt.passkey_invitations DISABLE TRIGGER passkey_invitations_guard"); sql("UPDATE lt.passkey_invitations SET created_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute' WHERE used_at IS NULL AND cancelled_at IS NULL"); sql("ALTER TABLE lt.passkey_invitations ENABLE TRIGGER passkey_invitations_guard")
        c = Person(chrome); c.join(link3); check("An invitation older than an hour is refused", "cannot be used" in c.page.inner_text("main"), c.page.inner_text("main"))

        # Lockout: a stranger on the same network fails on purpose; the colleague, whose browser is known, still gets in.
        calm(); c.cdp.send("WebAuthn.addCredential", {"authenticatorId": c.auth, "credential": saved}); c.page.goto(SITE + "/#/signin"); codes = [c.page.evaluate(RAW, {})[1] for _ in range(6)]
        check("Five failures, then a wait", codes == ["passkey_refused"] * 5 + ["too_many_failures"], str(codes))
        c.sign_in(); c.page.wait_for_selector(".callout"); check("The page says how long to wait", re.search(r"Wait \d+ seconds", c.page.inner_text("main")), c.page.inner_text("main")); c.shot("9-wait")
        q.evaluate(POST, ["logout", {}]); b.sign_in(); q.wait_for_selector("#main", timeout=60000); check("Somebody else's failures do not lock out a known browser", b.me() is not None)

        # Sign-in activity and an access review, in the interface.
        p.goto(SITE + "/#/app/admin?tab=sign-ins"); p.reload(); p.wait_for_selector("text=Recent sign-ins", timeout=60000); p.wait_for_selector("td:has-text('Passkey')"); a.shot("11-activity"); check("Sign-in activity shows passkey sign-ins and why some were refused", {"ok", "wrong_origin", "user_not_verified"} <= set(p.evaluate("fetch('/api/auth?op=signin-activity').then(r => r.json()).then(r => r.attempts.map(a => a.reason))")) and p.locator("td .badge:has-text('Refused')").count() > 0)
        p.goto(SITE + "/#/app/admin?tab=access-reviews"); p.reload(); p.click("button:has-text('Start a review')", timeout=60000); row = p.locator("tr", has_text="Browser Colleague"); row.wait_for(); a.shot("12-review"); check("The review lists the person's passkeys", "Blue security key" in row.inner_text(), row.inner_text())
        row.locator("button:text-is('Remove')").click(); p.fill("textarea", "Left the bank"); p.click("button:has-text('Remove access')"); row.locator("text=Removed").wait_for()
        b.sign_in(); q.wait_for_selector(".callout"); check("The removed person cannot get in with their passkey", "access to LendTrace was removed" in q.inner_text("main"), q.inner_text("main")); b.shot("13-removed-person")

        # Demo and refusal pages.
        calm(); d = Person(chrome); r = d.page; r.goto(SITE + "/#/signin"); r.click("button.role-i:has-text('System administrator')"); r.wait_for_selector("#main", timeout=60000); r.goto(SITE + "/#/app/admin?tab=passkeys"); r.reload(); r.wait_for_selector("text=Not available in the demo", timeout=60000)
        check("A demo administrator has no invitation form and the server refuses it", r.locator("button:has-text('Create invitation')").count() == 0 and r.evaluate(POST, ["elevate", {"reason": "Trying to invite somebody from the demo"}])[0] == 200 and r.evaluate(POST, ["passkey-invite", {"name": "Sneaky", "role": "system_admin"}])[1] == "demo_not_allowed")
        r.goto(SITE + "/#/signin?error=strong_mfa_required&ref=req_test"); r.wait_for_selector("text=What to do"); d.shot("10-refused"); check("The refusal page says what to do", "security key" in r.inner_text("main"))
        m = chrome.new_context(viewport={"width": 390, "height": 844}).new_page(); m.goto(SITE + "/#/signin"); m.wait_for_selector("button:has-text('Sign in with a passkey')"); wide = m.evaluate("document.documentElement.scrollWidth"); check("The sign-in page fits a phone", wide <= 390, str(wide))
        check("No content security policy violations or page errors", not (a.problems + b.problems + c.problems + d.problems + two.problems), str((a.problems + b.problems + c.problems + d.problems + two.problems)[:5]))
        chrome.close()
    logs = []
    for srv in servers: srv.terminate(); logs.append(srv.communicate()[0])
    check("The server log gives the real reasons, and no invitation token", '"wrong_origin"' in logs[1] and '"user_not_verified"' in logs[0] and '"unknown_or_removed"' in logs[0] and "token=" not in "".join(logs), logs[1][-300:])
finally:
    try:
        calm()
        # The people go; reviews, changes and attempts are append-only and stay, so use a database made for testing.
        mine = "SELECT user_id FROM lt.passkey_users WHERE user_name IN ('Browser Admin', 'Browser Second', 'Browser Colleague', 'Too Late')"
        for t in ("signin_people", "passkey_invitations", "passkey_credentials", "passkey_users"): sql(f"DELETE FROM lt.{t} WHERE user_id IN ({mine})")
    finally:
        for s in servers: s.terminate()
print(f"\n{sum(results)}/{len(results)} browser checks passed")
sys.exit(0 if results and all(results) else 1)
