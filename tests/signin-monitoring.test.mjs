// Sign-in monitoring and access reviews. Part 1 needs no database. Part 2 runs over HTTP against Postgres with a
// stand-in identity provider, in two institutions created for the run, and is skipped without DATABASE_URL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { build } from "esbuild";
import { PDFDocument } from "pdf-lib";
import { Browser, freePort, startApp } from "./helpers/app.mjs";
import { startIdp } from "./helpers/idp.mjs";

process.env.LT_MASTER_KEY ||= "test-master-key-test-master-key-0123456789";
delete process.env.VERCEL; delete process.env.VERCEL_ENV; delete process.env.LT_ALERT_WEBHOOK_URL;
const M = await import("../server/signin/monitor.js");
const V = await import("../server/signin/reviews.js");
const bundled = await build({ entryPoints: ["src/data/accessReport.ts"], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
const R = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64"));

const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true, ""]); } catch (e) { results.push([name, false, e.stack?.split("\n").slice(0, 4).join(" | ") ?? e.message]); } }

// ================================================================ part 1: no database
const DAY = 86_400_000; const now = Date.UTC(2026, 11, 22, 15, 0);
const past = (n, { hour = 15, country = "US", region = "OR", every = 2 } = {}) => Array.from({ length: n }, (_, i) => ({ at: new Date(Date.UTC(2026, 11, 21 - i * every, hour, 10)), country, region }));
await t("New location: flagged after three located sign-ins, not while learning, not for a known or missing location", () => {
  const s = (h, country, region) => M.historySignals(h, { at: now, country, region });
  assert.deepEqual(s(past(3), "DE", "BE"), ["new_location"]); assert.deepEqual(s(past(3), "US", "TX"), ["new_location"]);
  assert.deepEqual(s(past(2), "DE", "BE"), []); assert.deepEqual(s(past(3), "US", "OR"), []); assert.deepEqual(s(past(3), null, null), []); assert.deepEqual(s(past(8, { country: null }), "DE", "BE"), []);
});
await t("Unusual hour: needs ten sign-ins over 14 days, and compares hours around midnight", () => {
  const s = (h, hour) => M.historySignals(h, { at: Date.UTC(2026, 11, 22, hour, 0), country: "US", region: "OR" });
  assert.deepEqual(s(past(10), 3), ["unusual_hour"]); assert.deepEqual(s(past(10), 16), []); assert.deepEqual(s(past(9), 3), []); assert.deepEqual(s(past(10, { every: 1 }), 3), [], "ten days is too short");
  assert.deepEqual(s(past(10, { hour: 23 }), 0), []); assert.deepEqual(s(past(10, { hour: 23 }), 12), ["unusual_hour"]);
});
await t("Signals are keyed hashes and coarse codes: no address, agent or malformed location is kept", () => {
  const s = M.signalsOf({ headers: { "x-real-ip": "203.0.113.77", "user-agent": "Secret/1.0", "x-vercel-ip-country": "US", "x-vercel-ip-country-region": "OR" } }, "Chrome on Windows");
  assert.match(s.ip, /^[0-9a-f]{32}$/); assert.ok(!/203\.0|Secret|Chrome/.test(JSON.stringify(s))); assert.equal(s.country, "US"); assert.equal(s.region, "OR");
  assert.equal(M.signalsOf({ headers: { "x-vercel-ip-country": "<script>", "x-vercel-ip-country-region": "OR" } }).country, null); assert.equal(M.signalsOf({ headers: { "x-vercel-ip-country-region": "OR" } }).region, null);
});
const by = { user: "SSO-2", name: "Riley Reviewer", role: "system_admin" };
const review = { id: randomUUID(), tenant: "crfcu", isDemo: false, period: "2026-Q4", startedAt: "2026-12-20T10:00:00.000Z", dueAt: "2027-01-03T10:00:00.000Z", startedBy: by, roleSources: [{ group: "lt-admins", role: "system_admin" }],
  entries: [{ entryId: 1, user: "SSO-1", name: "=HYPERLINK(\"http://x\")", role: "underwriter", firstSeenAt: null, lastSignInAt: null, current: true, decision: { decision: "removed", note: "Left, \"moved\" on", by, at: "2026-12-21T10:00:00.000Z" } }, { entryId: 2, user: "SSO-3", name: "Pat Łukasz 李", role: "executive", firstSeenAt: null, lastSignInAt: "2026-12-01T10:00:00.000Z", current: true, decision: null }],
  completed: { at: "2026-12-22T10:00:00.000Z", by, contentSha256: "a".repeat(64), matches: true, compared: false } };
await t("CSV export: one row per person, quoted, and a name that looks like a formula stays text", () => {
  const lines = R.accessReviewCsv(review).trim().split("\r\n"); assert.equal(lines.length, 3);
  assert.ok(lines[1].includes(`"'=HYPERLINK(""http://x"")"`), lines[1]); assert.ok(lines[1].includes(`"Left, ""moved"" on"`)); assert.ok(lines[2].includes("Not decided"));
});
/** Text of a PDF as pdf-lib writes it: compressed streams with hex strings. Lines are joined with spaces. */
async function pdfText(bytes) {
  const { inflateSync } = await import("node:zlib"); const doc = await PDFDocument.load(bytes); let out = "";
  for (const [, o] of doc.context.enumerateIndirectObjects()) if (o.contents instanceof Uint8Array) { let s = ""; try { s = inflateSync(o.contents).toString("latin1"); } catch { continue; } for (const m of s.matchAll(/<([0-9A-F]+)> Tj/g)) out += Buffer.from(m[1], "hex").toString("latin1") + " "; }
  return out.replace(/\s+/g, " ");
}
await t("PDF export: opens as a PDF, also with characters outside its fonts", async () => {
  const pdf = await PDFDocument.load(await R.accessReviewPdf(review, "Cascade Ridge", "Test")); assert.ok(pdf.getPageCount() >= 1); assert.match(pdf.getTitle(), /Access review 2026-Q4/);
});
await t("Exports explain a changed role, a new person, a replaced decision and whether the review was compared with the present", async () => {
  const [gone, open] = review.entries; const added = "2026-12-21T12:00:00.000Z";
  const r = { ...review, completed: { ...review.completed, compared: true }, entries: [{ ...gone, name: "Pat Promoted", current: false, decision: { ...gone.decision, decision: "confirmed", note: "Fine as underwriter" } }, { ...open, entryId: 3, user: "SSO-1", name: "Pat Promoted", role: "system_admin", change: "role_changed", revision: 2, addedAt: added, wasRole: "underwriter", decision: { ...gone.decision, decision: "removed", note: "Not meant to be an administrator" } },
    { ...open, entryId: 4, user: "SSO-9", name: "Nico New", change: "new_person", revision: 1, addedAt: added, decision: gone.decision }, { ...open, entryId: 5, user: "SSO-8", name: "Early Leaver", change: "access_ended", revision: 2, addedAt: added }] };
  const lines = R.accessReviewCsv(r).trim().split("\r\n"); assert.match(lines[1], /Replaced by a later entry.*Confirmed.*Fine as underwriter.*,Yes,/); assert.match(lines[2], /Current,"Role changed, was underwriter",2026-12-21T12:00:00.000Z,Removed/); assert.match(lines[3], /First seen after the review started/); assert.match(lines[4], /No decision needed/);
  assert.match(R.accessReviewCsv(review).split("\r\n")[1], /,No,a{64}$/, "a review from before the comparison existed says so");
  const text = await pdfText(await R.accessReviewPdf(r, "Cascade Ridge", "Test")); for (const x of ["compared with who had access at that moment", "Role changed, was underwriter", "Entries replaced during the review", "Fine as underwriter"]) assert.ok(text.includes(x), x);
  assert.ok((await pdfText(await R.accessReviewPdf(review, "Cascade Ridge", "Test"))).includes("before LendTrace compared reviews"));
  const early = await pdfText(await R.accessReviewPdf({ ...r, completed: null, pending: [{ user: "SSO-7", name: "Late Arrival", role: "executive", change: "new_person" }] }, "Cascade Ridge", "Test")); assert.ok(early.includes("Late Arrival (first seen after the review started)"));
});
await t("Notes: required, trimmed, limited; quarter names", () => {
  assert.equal(V.noteFrom("  Still   leads the team "), "Still leads the team"); for (const bad of [undefined, 5, "ok", "x".repeat(501)]) assert.throws(() => V.noteFrom(bad), (e) => e.code === "note_required");
  assert.equal(V.periodOf(new Date("2026-12-31T23:59:59Z")), "2026-Q4"); assert.equal(V.periodOf(new Date("2027-01-01T00:00:00Z")), "2027-Q1");
});

// ================================================================ part 2: over HTTP, against Postgres
if (!process.env.DATABASE_URL) console.log("SKIP  sign-in monitoring and access review tests over HTTP (no DATABASE_URL)");
else {
  const { ownerClient } = await import("../server/db.js");
  const { checkAccountBursts, checkOverallFailures } = M;
  const owner = await ownerClient(); const idp = await startIdp();
  const sfx = randomUUID().slice(0, 8); const A = `st_rev_a_${sfx}`, B = `st_rev_b_${sfx}`, C = `st_rev_c_${sfx}`;
  await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1,'review test A'),($2,'review test B'),($3,'review test C')", [A, B, C]);
  const groups = { "a-comp": { tenant: A, role: "compliance_officer" }, "a-admin": { tenant: A, role: "system_admin" }, "a-uw": { tenant: A, role: "underwriter" }, "a-audit": { tenant: A, role: "internal_auditor" }, "b-admin": { tenant: B, role: "system_admin" }, "c-uw": { tenant: C, role: "underwriter" }, "c-admin": { tenant: C, role: "system_admin" }, "c-comp": { tenant: C, role: "compliance_officer" } };
  const port = await freePort(); const origin = `http://localhost:${port}`; idp.redirectUris.add(origin + "/api/auth/callback");
  const app = await startApp({ LT_OIDC_ISSUER: idp.issuer, LT_OIDC_CLIENT_ID: idp.clientId, LT_OIDC_CLIENT_SECRET: idp.clientSecret, LT_OIDC_GROUP_MAP: JSON.stringify(groups), LT_PUBLIC_ORIGIN: origin, LT_OIDC_STRONG_ACR: "phr,phrh", LT_OIDC_STRONG_AMR: "mfa", LT_DEMO_MODE: "on", LT_ENCOMPASS_MODE: "mock" }, port);
  const cleanLimits = () => owner.query("DELETE FROM lt.rate_limits WHERE bucket LIKE 'auth-%' OR bucket LIKE 'signin-log:%'");
  const sso = async (group, sub, { location = {}, name } = {}) => {
    await cleanLimits(); const b = new Browser(app); idp.person = { sub, name: name ?? "Person " + sub.slice(0, 8), groups: [group] };
    const go = await b.fetch("/api/auth/start?returnTo=/%23/app"); const back = (await fetch(go.location, { redirect: "manual" })).headers.get("location");
    const done = await b.fetch(back, { headers: location }); return Object.assign(b, { done });
  };
  const from = (c, r) => ({ "x-vercel-ip-country": c, "x-vercel-ip-country-region": r });
  const q = async (sql, p) => (await owner.query(sql, p)).rows;
  const alerts = (tenant, kind) => q("SELECT * FROM lt.ops_alerts WHERE tenant_id IS NOT DISTINCT FROM $1 AND kind = $2 ORDER BY id", [tenant, kind]);
  const until = async (fn, what) => { for (let i = 0; i < 60; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } throw new Error("timed out waiting for " + what); };
  const settle = () => new Promise((r) => setTimeout(r, 500));
  const admin = async (b, reason = "Quarterly access review in tests") => { const r = await b.post("elevate", { reason }); assert.equal(r.status, 200, r.text); return b; };
  const id = (x) => x + "-" + sfx;
  try {
    await owner.query("DELETE FROM lt.signin_failure_counts"); await checkOverallFailures(); await cleanLimits();
    const base = (await alerts(null, "signin_failures")).length;

    await t("Attempts: success and refusal are recorded with codes and hashes only", async () => {
      const b = await sso("a-uw", id("rec"), { location: from("US", "OR"), name: "Rowan Recorded" }); const s = await b.me(); assert.equal(s.tenant, A);
      const row = await until(async () => (await q("SELECT to_jsonb(a) AS j FROM lt.signin_attempts a WHERE tenant_id = $1 AND user_id = $2", [A, s.user]))[0]?.j, "the attempt");
      assert.equal(row.outcome, "success"); assert.equal(row.country, "US"); assert.ok(!/Rowan|127\.0\.0\.1|::1|node/.test(JSON.stringify(row)));
      const no = await sso("nobody", id("stranger"), { name: "Sam Stranger" }); assert.match(no.done.location, /not_assigned/);
      const refused = await until(async () => (await q("SELECT to_jsonb(a) AS j FROM lt.signin_attempts a WHERE tenant_id IS NULL AND reason = 'not_assigned' ORDER BY id DESC LIMIT 1"))[0]?.j, "the refusal");
      assert.equal(refused.user_id, null); assert.match(refused.account_hash, /^[0-9a-f]{32}$/); assert.ok(!JSON.stringify(refused).includes("Stranger"));
    });
    await t("Burst across the service: 24 refused sign-ins at once raise exactly one alert, which closes when it stops", async () => {
      await owner.query("DELETE FROM lt.signin_failure_counts");
      await Promise.all(Array.from({ length: 24 }, (_, i) => new Browser(app).fetch("/api/auth/callback?state=forged&code=x", { headers: { "x-real-ip": "198.51.100." + i } })));
      await until(async () => (await alerts(null, "signin_failures")).length > base, "the alert"); await settle();
      const now1 = (await alerts(null, "signin_failures")).slice(base); assert.equal(now1.length, 1, JSON.stringify(now1.map((a) => a.title))); assert.equal(now1[0].title, "Many refused sign-ins"); assert.ok(now1[0].occurrences >= 1);
      await owner.query("DELETE FROM lt.signin_failure_counts"); await checkOverallFailures();
      assert.equal((await alerts(null, "signin_failures")).at(-1).status, "recovered");
    });
    await t("A refusal that reads an old, low count does not close an alert opened beside it; the periodic check does", async () => {
      await owner.query("DELETE FROM lt.signin_failure_counts"); const open = async () => (await alerts(null, "signin_failures")).filter((a) => a.status === "open").length;
      const { raiseAlert } = await import("../server/ops/alerts.js"); await raiseAlert({ kind: "signin_failures", key: "signin-failures", severity: "warning", title: "Many refused sign-ins" }); assert.equal(await open(), 1);
      await checkOverallFailures({ mayClose: false }); assert.equal(await open(), 1); await checkOverallFailures(); assert.equal(await open(), 0);
    });
    await t("Demo sign-ins: a burst counts, but location and hour signals never apply", async () => {
      await cleanLimits(); const b = new Browser(app);
      for (const c of ["US", "US", "US", "US", "DE"]) assert.equal((await b.post("demo", { tenant: "crfcu", role: "underwriter" }, { headers: from(c, "OR") })).status, 200);
      const fam = (await q("SELECT family_id FROM lt.auth_sessions WHERE id = $1", [(await b.me()).sessionId]))[0].family_id;
      const rows = await until(async () => { const r = await q("SELECT signals, country FROM lt.signin_attempts WHERE family_id = $1", [fam]); return r.length === 5 && r; }, "five attempts");
      assert.ok(rows.every((r) => r.signals.length === 0));
      await assert.rejects(owner.query("INSERT INTO lt.signin_attempts (tenant_id, outcome, reason, method, is_demo, user_id, ip_hash, agent_hash, signals) VALUES ('crfcu','success','ok','demo',true,'EMP-101',repeat('a',32),repeat('a',32),'{new_location}')"), /demo_has_no_signals/);
      await owner.query("DELETE FROM lt.signin_failure_counts"); const n = (await alerts(null, "signin_failures")).length;
      await Promise.all(Array.from({ length: 22 }, (_, i) => new Browser(app).post("demo", { tenant: "crfcu", role: "root" }, { headers: { "x-real-ip": "198.51.100." + i } })));
      await until(async () => (await alerts(null, "signin_failures")).length === n + 1, "the demo burst alert"); await owner.query("DELETE FROM lt.signin_failure_counts"); await checkOverallFailures();
    });
    await t("New location: one alert for that person; another reviewer closes it, on the record", async () => {
      const sub = id("traveller"); for (let i = 0; i < 3; i++) { await sso("a-uw", sub, { location: from("US", "OR") }); await settle(); }
      assert.equal((await alerts(A, "signin_new_location")).length, 0);
      for (let i = 0; i < 2; i++) assert.ok(await (await sso("a-uw", sub, { location: from("BR", "SP"), name: "Terry Traveller" })).me(), "sign-in itself is not blocked");
      const [a, ...more] = await until(async () => { const r = await alerts(A, "signin_new_location"); return r.length && r; }, "the location alert"); assert.equal(more.length, 0); assert.ok(!/Terry|BR|SP\b/.test(a.title + a.detail));
      const c = await sso("a-comp", id("comp")); const view = (await c.get("signin-activity")).body; assert.equal(view.alerts[0].person, "Terry Traveller"); assert.ok(view.attempts.some((x) => x.signals.includes("new_location") && x.country === "BR"));
      assert.equal((await c.post("signin-reviewed", { alertId: Number(a.id), note: "Called them, on holiday" })).body.error, "elevation_required");
      const other = await admin(await sso("b-admin", id("badmin"))); assert.equal((await other.post("signin-reviewed", { alertId: Number(a.id), note: "Not my institution" })).status, 404);
      await admin(c); assert.equal((await c.post("signin-reviewed", { alertId: Number(a.id), note: "Called them, on holiday" })).status, 200); assert.equal((await alerts(A, "signin_new_location"))[0].status, "recovered");
      assert.ok((await c.get("audit")).body.entries.some((e) => e.action === "signin_alert.review" && e.reason === "Called them, on holiday"));
    });
    await t("Unusual hour: an alert once there is enough history, none before", async () => {
      const sub = id("night"); const first = await (await sso("a-uw", sub)).me(); await settle();
      const h = M.accountHash(first.user);
      for (let i = 1; i <= 12; i++) await owner.query(`INSERT INTO lt.signin_attempts (tenant_id, at, outcome, reason, method, is_demo, user_id, account_hash, ip_hash, agent_hash) VALUES ($1, now() - make_interval(days => $2) + interval '12 hours', 'success', 'ok', 'oidc', false, $3, $4, repeat('a',32), repeat('a',32))`, [A, i * 2, first.user, h]);
      assert.equal((await alerts(A, "signin_unusual_hour")).length, 0, "no alert while there was no history");
      // the first real sign-in above happened at this hour, so remove it from the comparison window
      await owner.query("ALTER TABLE lt.signin_attempts DISABLE TRIGGER signin_attempts_guard"); await owner.query("UPDATE lt.signin_attempts SET at = now() - interval '100 days' WHERE account_hash = $1 AND at > now() - interval '1 hour'", [h]); await owner.query("ALTER TABLE lt.signin_attempts ENABLE TRIGGER signin_attempts_guard");
      await sso("a-uw", sub); await until(async () => (await alerts(A, "signin_unusual_hour")).length === 1, "the hour alert");
    });

    // ---------------------------------------------------------------- a full review
    const comp = await admin(await sso("a-comp", id("comp"), { name: "Casey Compliance" })); const boss = await admin(await sso("a-admin", id("admin"), { name: "Alex Admin" }));
    const leaver = await sso("a-uw", id("leaver"), { name: "Lee Leaver" }); const leaverId = (await leaver.me()).user; let reviewId; let entries;
    await t("Review: only an authorized role with administrator access can start one; the snapshot lists everyone seen", async () => {
      const uw = await sso("a-uw", id("rec")); assert.equal((await uw.post("access-review-start")).body.error, "forbidden"); assert.equal((await uw.get("access")).status, 403);
      const auditor = await sso("a-audit", id("auditor")); assert.equal((await auditor.get("access")).status, 200); assert.equal((await auditor.post("access-review-start")).body.error, "forbidden");
      const fresh = await sso("a-comp", id("comp2")); assert.equal((await fresh.post("access-review-start")).body.error, "elevation_required");
      assert.equal((await comp.post("access-review-start", {}, { headers: { origin: "https://evil.example" } })).status, 403);
      const r = await comp.post("access-review-start"); assert.equal(r.status, 200, r.text); reviewId = r.body.id;
      const review = (await comp.get("access-review", "&id=" + reviewId)).body.review; entries = review.entries;
      assert.equal(entries.length, Number((await q("SELECT count(*) AS n FROM lt.signin_people WHERE tenant_id = $1", [A]))[0].n)); assert.equal(entries.find((e) => e.user === leaverId).role, "underwriter"); assert.deepEqual(review.roleSources.map((g) => g.group).sort(), ["a-admin", "a-audit", "a-comp", "a-uw"]);
      assert.equal((await boss.post("access-review-start")).body.error, "review_open");
    });
    const decide = (b, e, decision, note = "Still needed for this job") => b.post("access-review-decide", { reviewId, entryId: e.entryId, decision, note });
    await t("Review: nobody decides on themselves, a note is required, and an open entry blocks completion", async () => {
      const me = (await comp.me()).user; const mine = entries.find((e) => e.user === me); assert.equal((await decide(comp, mine, "confirmed")).body.error, "own_access"); assert.equal((await decide(comp, mine, "removed")).body.error, "own_access");
      assert.equal((await decide(comp, entries.find((e) => e.user === leaverId), "removed", " x ")).body.error, "note_required");
      for (const e of entries) if (e !== mine && e.user !== leaverId) assert.equal((await decide(comp, e, "confirmed")).status, 200);
      assert.equal((await decide(comp, entries.find((e) => e !== mine && e.user !== leaverId), "removed")).body.error, "already_decided");
      assert.equal((await comp.post("access-review-complete", { reviewId })).body.error, "undecided_entries");
    });
    await t("Removal: ends the person's sessions at once and refuses every new sign-in, also in the database", async () => {
      assert.ok(await leaver.me()); const r = await decide(comp, entries.find((e) => e.user === leaverId), "removed", "Left the credit union on Friday"); assert.equal(r.status, 200, r.text); assert.ok(r.body.sessionsEnded >= 1);
      assert.equal(await leaver.me(), null, "the open session stopped working");
      const again = await sso("a-uw", id("leaver")); assert.match(again.done.location, /error=access_removed/); assert.equal(await again.me(), null);
      const moved = await sso("a-comp", id("leaver")); assert.match(moved.done.location, /access_removed/, "another role does not help");
      await owner.query("BEGIN"); await owner.query("SET LOCAL ROLE lt_auth"); await owner.query("SELECT set_config('lt.tenant_id', $1, true)", [A]);
      await assert.rejects(owner.query("INSERT INTO lt.auth_sessions (token_hash, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, expires_at) VALUES (encode(sha256('x'), 'hex'), $1, gen_random_uuid(), $2, 'x', 'underwriter', false, 'oidc', now(), now() + interval '1 hour')", [A, leaverId]), (e) => e.code === "LT001"); await owner.query("ROLLBACK");
    });
    await t("One account refused again and again: exactly one alert, for the institution, without the person", async () => {
      await settle(); await owner.query("DELETE FROM lt.signin_failure_counts"); const platform = (await alerts(null, "signin_failures")).length;
      for (let i = 0; i < 7; i++) await sso("a-uw", id("leaver"));
      const list = await until(async () => { const r = await alerts(A, "signin_failures"); return r.length && r; }, "the account alert"); await settle();
      assert.equal((await alerts(A, "signin_failures")).length, 1); assert.ok(!/Lee|SSO-/.test(list[0].title + list[0].detail)); assert.equal((await alerts(null, "signin_failures")).length, platform);
      await checkAccountBursts(A); assert.equal((await alerts(A, "signin_failures"))[0].status, "open", "still within the window");
      await owner.query("ALTER TABLE lt.signin_attempts DISABLE TRIGGER signin_attempts_guard"); await owner.query("UPDATE lt.signin_attempts SET at = at - interval '1 hour' WHERE user_id = $1 AND outcome = 'failure'", [leaverId]); await owner.query("ALTER TABLE lt.signin_attempts ENABLE TRIGGER signin_attempts_guard");
      await checkAccountBursts(A); assert.equal((await alerts(A, "signin_failures"))[0].status, "recovered");
    });
    await t("Review: another reviewer decides on the first one, completes it, and nothing can change afterwards", async () => {
      const mine = entries.find((e) => e.name === "Casey Compliance"); assert.equal((await decide(boss, mine, "confirmed")).status, 200);
      const done = await boss.post("access-review-complete", { reviewId }); assert.equal(done.status, 200, done.text); assert.equal(done.body.removed, 1);
      const review = (await comp.get("access-review", "&id=" + reviewId)).body.review; assert.equal(review.completed.matches, true); assert.equal(review.completed.by.name, "Alex Admin");
      assert.equal((await boss.post("access-review-complete", { reviewId })).body.error, "review_complete"); assert.notEqual((await decide(boss, mine, "removed")).status, 200);
      const csv = R.accessReviewCsv(review); assert.equal(csv.trim().split("\r\n").length, entries.length + 1); assert.ok(csv.includes("Left the credit union on Friday") && csv.includes(review.completed.contentSha256));
      assert.ok((await PDFDocument.load(await R.accessReviewPdf(review, A, "Test"))).getPageCount() >= 1);
      for (const tbl of ["access_reviews", "access_review_entries", "access_review_decisions", "access_review_completions", "access_changes"]) for (const sql of [`UPDATE lt.${tbl} SET tenant_id = tenant_id`, `DELETE FROM lt.${tbl}`]) await assert.rejects(owner.query(sql), /append-only/, sql);
      assert.ok(!JSON.stringify(await q("SELECT to_jsonb(d) FROM lt.access_review_decisions d WHERE review_id = $1", [reviewId])).includes("credit union on Friday"), "notes are stored encrypted");
    });
    await t("Restore: by a reviewer, never by the person; sign-in works again", async () => {
      assert.equal((await boss.post("access-change", { user: (await boss.me()).user, action: "remove", note: "Removing myself" })).body.error, "own_access");
      assert.equal((await boss.post("access-change", { user: leaverId, action: "restore", note: "Rehired, back on Monday" })).body.changed, true);
      assert.ok(await (await sso("a-uw", id("leaver"))).me());
      const o = (await comp.get("access")).body; assert.deepEqual(o.changes.filter((x) => x.user === leaverId).map((x) => x.action), ["restored", "removed"]);
    });
    await t("Institutions: B cannot read A's review, decide in it, complete it or remove A's people", async () => {
      const b = await admin(await sso("b-admin", id("badmin")));
      assert.equal((await b.get("access-review", "&id=" + reviewId)).status, 404); assert.equal((await decide(b, entries[0], "removed")).status, 404); assert.equal((await b.post("access-review-complete", { reviewId })).status, 404);
      assert.equal((await b.post("access-change", { user: leaverId, action: "remove", note: "Reaching into another one" })).status, 404); const o = await b.get("access"); assert.ok(!/Lee Leaver|Casey/.test(o.text)); assert.ok(!(await b.get("signin-activity")).text.includes("Lee Leaver"));
      const ops = (path, br) => br.fetch("/api/ops?op=overview" + path); const seen = await ops("&tenant=" + A, b); assert.equal(seen.body.tenant, B); assert.equal(seen.body.platform, null); assert.equal((await ops("", new Browser(app))).status, 401); assert.equal((await ops("", await sso("a-uw", id("rec")))).status, 403);
    });
    await t("Demo: a visitor can run a review and remove a person; other visitors are not affected", async () => {
      await cleanLimits(); const v = new Browser(app); await v.demo("compliance_officer"); await admin(v); const other = new Browser(app); await other.demo("underwriter");
      const { id: rid, people } = (await v.post("access-review-start")).body; assert.ok(people > 20); const list = (await v.get("access-review", "&id=" + rid)).body.review.entries; const uw = list.find((e) => e.user === "EMP-101");
      assert.equal((await v.post("access-review-decide", { reviewId: rid, entryId: uw.entryId, decision: "removed", note: "Demo removal" })).status, 200);
      const blocked = await v.demo("underwriter"); assert.equal(blocked.status, 403); assert.equal(blocked.body.error, "access_removed"); assert.equal((await v.me()).role, "compliance_officer", "the visitor keeps their session");
      assert.ok(await other.me()); assert.equal((await new Browser(app).demo("underwriter")).status, 200); await other.demo("system_admin"); assert.equal((await other.get("access-review", "&id=" + rid)).status, 404); assert.equal((await other.get("access")).body.reviews.length, 0);
    });
    // ---------------------------------------------------------------- changes while a review is open
    await t("Review drift: a new role, a new person, a removal and a restoration in mid-review each need their own decision before it can complete", async () => {
      const one = await admin(await sso("c-comp", id("c1"), { name: "Robin Reviewer" })); const two = await admin(await sso("c-admin", id("c2"), { name: "Sasha Second" }));
      const climber = (await (await sso("c-uw", id("climber"), { name: "Cam Climber" })).me()).user; const goes = (await (await sso("c-uw", id("goes"), { name: "Gale Goes" })).me()).user;
      const rid = (await one.post("access-review-start")).body.id; const read = async (b = one) => (await b.get("access-review", "&id=" + rid)).body.review; const me = (await one.me()).user;
      const say = (e, decision = "confirmed", note = "Needs this role") => (e.user === me ? two : one).post("access-review-decide", { reviewId: rid, entryId: e.entryId, decision, note }); const complete = () => two.post("access-review-complete", { reviewId: rid });
      const byDb = async (sql, p) => { await owner.query("BEGIN"); try { await owner.query("SET LOCAL ROLE lt_auth"); await owner.query("SELECT set_config('lt.tenant_id', $1, true)", [C]); await owner.query(sql, p); return "allowed"; } catch (e) { return e.code; } finally { await owner.query("ROLLBACK"); } };
      const completeInDb = () => byDb("INSERT INTO lt.access_review_completions (review_id, tenant_id, by_id, by_name, by_role, content_sha256) VALUES ($1,$2,'X','x','system_admin',repeat('0',64))", [rid, C]);
      for (const e of (await read()).entries) assert.equal((await say(e)).status, 200); assert.deepEqual((await read()).pending, []); assert.equal(await completeInDb(), "allowed", "nothing changed yet");

      await sso("c-admin", id("climber"), { name: "Cam Climber" }); await sso("c-uw", id("late"), { name: "Lou Late" }); // promoted, and new
      assert.deepEqual((await read()).pending.map((p) => [p.name, p.change, p.role, p.wasRole]).sort(), [["Cam Climber", "role_changed", "system_admin", "underwriter"], ["Lou Late", "new_person", "underwriter", undefined]]);
      assert.equal(await completeInDb(), "LT007", "refused by the database itself");
      const first = await complete(); assert.equal(first.status, 409); assert.equal(first.body.error, "access_changed"); assert.match(first.body.message, /2 changes were added/);
      let r = await read(); assert.deepEqual(r.pending, []); const [old, cur] = r.entries.filter((e) => e.user === climber); assert.equal(old.current, false); assert.equal(old.decision.decision, "confirmed"); assert.equal(cur.role, "system_admin"); assert.equal(cur.wasRole, "underwriter"); assert.equal(cur.decision, null);
      assert.equal((await complete()).body.error, "undecided_entries"); assert.equal(await completeInDb(), "LT006");
      assert.equal(await byDb("INSERT INTO lt.access_review_entries (tenant_id, review_id, user_id, user_name, role, revision, change) VALUES ($1,$2,$3,'x','underwriter',7,'role_changed')", [C, rid, climber]), "LT008");

      // Back to underwriter while the page still shows "system administrator": the decision is not saved on the stale entry.
      await sso("c-uw", id("climber"), { name: "Cam Climber" }); const stale = await say(cur); assert.equal(stale.status, 409); assert.equal(stale.body.error, "access_changed"); assert.match(stale.body.message, /not saved/);
      r = await read(); const third = r.entries.findLast((e) => e.user === climber); assert.equal(third.role, "underwriter"); assert.equal(third.revision, 3); assert.equal((await say(cur)).body.error, "entry_replaced");
      assert.equal((await say(third, "confirmed", "Back in the old job")).status, 200); assert.equal((await say(r.entries.find((e) => e.name === "Lou Late"))).status, 200);

      // Removed outside the review after being confirmed in it: no decision to make, and the record says so. Restored: one again.
      assert.equal((await one.post("access-change", { user: goes, action: "remove", note: "Left this afternoon" })).status, 200); assert.equal(await completeInDb(), "LT007");
      assert.equal((await one.post("access-review-update", { reviewId: rid })).body.added, 1); assert.equal((await read()).entries.findLast((e) => e.user === goes).change, "access_ended"); assert.equal(await completeInDb(), "allowed");
      assert.equal((await one.post("access-change", { user: goes, action: "restore", note: "Wrong person removed" })).status, 200); assert.equal((await complete()).body.error, "access_changed"); const back = (await read()).entries.findLast((e) => e.user === goes); assert.equal(back.change, "access_restored");
      assert.equal((await say(back, "removed", "Leaving after all")).status, 200);

      // Signing in again in the same role is not a change.
      await sso("c-uw", id("late"), { name: "Lou Late" }); const done = await complete(); assert.equal(done.status, 200, done.text); assert.equal(done.body.people, 5); assert.equal(done.body.removed, 1);
      r = await read(); assert.equal(r.completed.compared, true); assert.equal(r.completed.matches, true); assert.equal(r.entries.filter((e) => !e.current).length, 4); const row = (await one.get("access")).body.reviews[0]; assert.deepEqual([row.people, row.decided, row.removed], [5, 5, 1]);
      const csv = R.accessReviewCsv(r); assert.ok(csv.includes("Replaced by a later entry") && csv.includes('"Role changed, was system administrator"') && csv.includes("Access restored after it had ended"), csv);
      assert.ok((await one.get("audit")).body.entries.some((e) => e.action === "access_review.update" && e.detail.changes === 1)); assert.equal((await one.post("access-review-update", { reviewId: rid })).body.error, "review_complete");
      assert.equal((await (await admin(await sso("b-admin", id("badmin")))).post("access-review-update", { reviewId: rid })).status, 404, "another institution");
    });
    await t("Review drift: a role change being saved at the same moment is waited for, not missed", async () => {
      const one = await admin(await sso("c-comp", id("c1"))); const two = await admin(await sso("c-admin", id("c2"))); const rid = (await one.post("access-review-start")).body.id; const me = (await one.me()).user;
      for (const e of (await one.get("access-review", "&id=" + rid)).body.review.entries) assert.equal((await (e.user === me ? two : one).post("access-review-decide", { reviewId: rid, entryId: e.entryId, decision: "confirmed", note: "Needs this role" })).status, 200);
      await owner.query("BEGIN"); await owner.query("UPDATE lt.signin_people SET role = 'executive' WHERE tenant_id = $1 AND user_name = 'Lou Late'", [C]);
      let answer = null; const asked = two.post("access-review-complete", { reviewId: rid }).then((x) => { answer = x; }); await settle(); assert.equal(answer, null, "completion waits"); await owner.query("COMMIT"); await asked;
      assert.equal(answer.status, 409, answer.text); assert.equal(answer.body.error, "access_changed"); const again = await two.post("access-review-complete", { reviewId: rid }); assert.equal(again.body.error, "access_changed"); assert.equal((await two.post("access-review-complete", { reviewId: rid })).body.error, "undecided_entries");
    });
    await t("Demo: refusals by one visitor or many open alerts that are shown in the demo only, and cannot be sent", async () => {
      await cleanLimits(); const v = new Browser(app); await v.demo("compliance_officer"); await admin(v); assert.equal((await v.post("access-change", { user: "EMP-103", action: "remove", note: "Demo removal" })).status, 200);
      for (let i = 0; i < 6; i++) assert.equal((await v.demo("underwriter", "crfcu", "EMP-103")).status, 403);
      const a = await until(async () => (await alerts("crfcu", "signin_failures")).find((x) => x.status === "open" && x.title.includes("demo person")), "the demo alert"); await settle(); assert.equal(a.demo, true); assert.equal(a.notify_count, 0);
      const seen = async (b) => (await b.fetch("/api/ops?op=overview")).body.alerts.filter((x) => x.demo).length; assert.ok((await seen(v)) >= 1, "shown in the demo");
      await assert.rejects(owner.query("UPDATE lt.ops_alerts SET notify_count = 1 WHERE id = $1", [a.id]), /demo_alerts_are_not_sent/); assert.ok((await q("SELECT demo FROM lt.ops_alert_events WHERE alert_id = $1", [a.id])).every((x) => x.demo));
      const { operationsView } = await import("../server/ops/status.js"); assert.ok((await operationsView({ tenant: "crfcu", platform: false, access: "session" })).alerts.every((x) => !x.demo), "not shown to the institution's own people"); await owner.query("UPDATE lt.ops_alerts SET status = 'recovered', recovered_at = now() WHERE id = $1", [a.id]);
    });
    await t("Overdue review: one reminder after 92 days, closed by completing a review", async () => {
      const kind = "access_review_due"; assert.equal(await V.remindAccessReview(B), "scheduled"); assert.equal((await alerts(B, kind)).length, 0);
      await owner.query("UPDATE lt.signin_people SET first_seen_at = now() - interval '100 days' WHERE tenant_id = $1", [B]); await V.remindAccessReview(B); await V.remindAccessReview(B); assert.equal((await alerts(B, kind)).length, 1); assert.equal((await alerts(B, kind))[0].status, "open");
      const b1 = await admin(await sso("b-admin", id("badmin"))); const b2 = await admin(await sso("b-admin", id("badmin2"))); const rid = (await b1.post("access-review-start")).body.id;
      for (const e of (await b1.get("access-review", "&id=" + rid)).body.review.entries) await (e.user === (await b1.me()).user ? b2 : b1).post("access-review-decide", { reviewId: rid, entryId: e.entryId, decision: "confirmed", note: "Runs the system" });
      assert.equal((await b1.post("access-review-complete", { reviewId: rid })).status, 200); await until(async () => (await alerts(B, kind))[0].status === "recovered", "the reminder to close");
    });
    await t("Retention: attempts past 180 days are deleted by the daily duty, and only those", async () => {
      await owner.query("INSERT INTO lt.signin_attempts (tenant_id, at, outcome, reason, method, is_demo, ip_hash, agent_hash) SELECT x, now() - interval '181 days', 'failure', 'test_old', 'oidc', false, repeat('a',32), repeat('a',32) FROM unnest(ARRAY[$1, NULL]) AS x", [A]);
      const before = Number((await q("SELECT count(*) AS n FROM lt.signin_attempts"))[0].n); assert.equal(await M.purgeAttempts([null, A, B], "test"), 2); assert.equal(Number((await q("SELECT count(*) AS n FROM lt.signin_attempts"))[0].n), before - 2);
      await assert.rejects(owner.query("DELETE FROM lt.signin_attempts"), /not allowed outside/);
    });
    await t("No name, note or account id in the server log", () => { const l = app.logs(); assert.ok(!/Leaver|Traveller|Compliance"|credit union on Friday|SSO-[0-9A-F]{6}/.test(l), l.split("\n").find((x) => /Leaver|Traveller|SSO-/.test(x))); });
  } finally { await cleanLimits().catch(() => {}); await owner.end(); await app.stop(); await idp.close(); }
}

let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} sign-in monitoring and access review tests passed`);
process.exit(fail ? 1 : 0);
