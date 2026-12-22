// Sign-in monitoring: records every attempt and raises alerts. Runs after the response (background() in http.js), so it
// neither slows a sign-in nor can fail one. Removing someone's access is separate and enforced in the database.
//
// What is stored: outcome, reason code, method, keyed hashes of the IP address, browser family and account, and the
// country and region Vercel derives from the address. Never a raw IP address, a user agent or the name of someone who
// was refused.
//
// Alerts (thresholds below):
//   repeated refusals for one account    demo, SSO and passkeys
//   many refusals across the service     demo, SSO and passkeys, platform alert
//   both, for demo sign-ins only         counted apart, shown in the demo, never sent to the webhook
//   sign-in from a new location          SSO and passkeys, after a minimum history
//   sign-in at an unusual hour           SSO and passkeys, after a minimum history
// Demo people are shared by many visitors, so the last two never run for them (also a database constraint).
import { createHmac } from "node:crypto";
import { withRole, withTenant } from "../db.js";
import { clientIp } from "../http.js";
import { deriveKey } from "../keys.js";
import { log } from "../log.js";
import { inScope, raiseAlert, recoverAlert } from "../ops/alerts.js";
import { rateLimit } from "../store.js";

export const RULES = Object.freeze({
  accountFailures: 5, accountWindowMinutes: 15,
  overallFailures: 20, overallWindowMinutes: 10,
  historyDays: 90,
  locationMinSignIns: 3,                          // earlier sign-ins with a known location
  hoursMinSignIns: 10, hoursMinSpanDays: 14, hoursTolerance: 2,
});
export const REVIEWABLE_KINDS = Object.freeze(["signin_new_location", "signin_unusual_hour"]);

const mac = (purpose, value) => createHmac("sha256", deriveKey("signin:" + purpose)).update(String(value)).digest("hex").slice(0, 32);
export const accountHash = (user) => mac("account", user);

/** "Chrome on Windows" and nothing finer. Hashed before it is stored. */
function agentFamily(req, label) { return label ?? String(req.headers?.["user-agent"] ?? "none").replace(/[\d.]+/g, "").slice(0, 200); }

/** Read from the request while it is still being handled. Vercel sets the two location headers itself on every request. */
export function signalsOf(req, label) {
  const h = req.headers ?? {};
  const code = (v, re) => (typeof v === "string" && re.test(v) ? v : null);
  const country = code(h["x-vercel-ip-country"], /^[A-Z]{2}$/);
  return { ip: mac("ip", clientIp(req)), agent: mac("agent", agentFamily(req, label)), country, region: country && code(h["x-vercel-ip-country-region"], /^[A-Z0-9]{1,3}$/) };
}

// ---------------------------------------------------------------- rules on a person's own history (pure, tested)

/** history: earlier successful sign-ins, [{ at, country, region }]. Returns the signals this sign-in raises. */
export function historySignals(history, now) {
  const out = [];
  const located = history.filter((h) => h.country);
  if (now.country && located.length >= RULES.locationMinSignIns && !located.some((h) => h.country === now.country && (h.region ?? "") === (now.region ?? ""))) out.push("new_location");
  const times = history.map((h) => new Date(h.at).getTime()); const at = new Date(now.at);
  if (times.length >= RULES.hoursMinSignIns && at.getTime() - Math.min(...times) >= RULES.hoursMinSpanDays * 86_400_000) {
    // Hours are compared in UTC around the clock (23 and 1 are two apart), so no time zone has to be known.
    const apart = (a, b) => { const d = Math.abs(a - b); return Math.min(d, 24 - d); };
    const hour = (t) => { const d = new Date(t); return d.getUTCHours() + d.getUTCMinutes() / 60; };
    if (!times.some((t) => apart(hour(t), hour(at)) <= RULES.hoursTolerance)) out.push("unusual_hour");
  }
  return out;
}

// ---------------------------------------------------------------- recording

/**
 * a: { outcome, reason, method, tenant, user, account, familyId, signals, requestId }
 *   user     only for someone who has or had access; account: any verified identity, kept only as a keyed hash
 */
export async function recordAttempt(a) {
  const isDemo = a.method === "demo"; const tenant = a.tenant ?? null; const who = a.user ?? a.account ?? null; const account = who ? accountHash(who) : null;
  // One address hammering sign-in is already refused by the rate limiter; one record a minute is enough evidence.
  if (["rate_limited", "too_many_failures"].includes(a.reason) && !(await rateLimit("signin-log:" + a.signals.ip, 1, 60))) return null;
  // The same for refusals that name nobody: anyone can cause them without passing the sign-in limits (a request from
  // another site is refused before those run), so one address gets ten records a minute.
  if (a.outcome === "failure" && !who && !(await rateLimit("signin-anon:" + a.signals.ip, 10, 60))) return null;
  const done = await inScope("auth", tenant, async (c) => {
    let signals = []; let accountFailures = 0;
    if (account) await c.query("SELECT pg_advisory_xact_lock(hashtextextended('lt.signin:' || $1, 0))", [account]); // so parallel attempts count each other
    if (a.outcome === "success" && !isDemo) {
      const history = (await c.query("SELECT at, country, region FROM lt.signin_attempts WHERE account_hash = $1 AND outcome = 'success' AND NOT is_demo AND at > now() - make_interval(days => $2) ORDER BY id DESC LIMIT 500", [account, RULES.historyDays])).rows;
      signals = historySignals(history, { at: Date.now(), country: a.signals.country, region: a.signals.region });
    }
    const { id } = (await c.query(`INSERT INTO lt.signin_attempts (tenant_id, outcome, reason, method, is_demo, family_id, user_id, account_hash, ip_hash, agent_hash, country, region, signals, request_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [tenant, a.outcome, a.reason, a.method, isDemo, a.familyId ?? null, a.user ?? null, account, a.signals.ip, a.signals.agent, a.signals.country, a.signals.region, signals, a.requestId ? String(a.requestId).slice(0, 130) : null])).rows[0];
    if (a.outcome === "failure") {
      if (account) accountFailures = await countAccount(c, account);
      // A burst on one account has its own alert, so only its first failures count towards the overall one.
      if (accountFailures <= RULES.accountFailures) {
        await c.query("INSERT INTO lt.signin_failure_counts AS f (minute, failures, demo_failures) VALUES (date_trunc('minute', now()), $1, $2) ON CONFLICT (minute) DO UPDATE SET failures = f.failures + excluded.failures, demo_failures = f.demo_failures + excluded.demo_failures", isDemo ? [0, 1] : [1, 0]);
      }
    }
    return { id: Number(id), signals, accountFailures };
  });
  if (a.outcome === "failure") {
    if (done.accountFailures >= RULES.accountFailures) await accountAlert(tenant, account, done.accountFailures, isDemo);
    await checkOverallFailures({ mayClose: false });
  }
  const key = account?.slice(0, 16);
  const see = "Open Administration, Sign-in activity, to see which account and to mark it reviewed.";
  if (done.signals.includes("new_location")) await raiseAlert({ tenant, kind: "signin_new_location", key: `signin-location-${key}`, severity: "warning", title: "Sign-in from a new location", detail: `An account signed in from a country or region it has not used in the last ${RULES.historyDays} days. ${see}` });
  if (done.signals.includes("unusual_hour")) await raiseAlert({ tenant, kind: "signin_unusual_hour", key: `signin-hour-${key}`, severity: "warning", title: "Sign-in at an unusual hour", detail: `An account signed in more than ${RULES.hoursTolerance} hours away from any time of day it has used in the last ${RULES.historyDays} days. ${see}` });
  return done;
}

/** Records after the response. A failure to record is logged as an error, which the error alert counts. */
export async function recordAttemptSafely(a) {
  try { return await recordAttempt(a); }
  catch (e) { log("error", "sign-in attempt not recorded", { requestId: a.requestId, error: e }); return null; }
}

// ---------------------------------------------------------------- bursts

const countAccount = async (c, hashOrPrefix) => (await c.query("SELECT count(*)::int AS n FROM lt.signin_attempts WHERE outcome = 'failure' AND account_hash LIKE $1 || '%' AND at > now() - make_interval(mins => $2)", [hashOrPrefix, RULES.accountWindowMinutes])).rows[0].n;
// A demo person and a real one never share an account hash, so an account's alert is wholly one or the other.
const accountAlert = (tenant, account, n, demo) => raiseAlert({ tenant, demo, kind: "signin_failures", key: `signin-account-${account.slice(0, 16)}`, severity: "warning", title: demo ? "Repeated refused sign-ins for one demo person" : "Repeated refused sign-ins for one account", detail: `${n} refused sign-ins in ${RULES.accountWindowMinutes} minutes.` });

/**
 * mayClose: false when called for a refusal that was just recorded. Such a call can hold an older, lower count than one
 * running beside it, and would close the alert the other has just opened. Closing is left to the periodic check.
 */
export async function checkOverallFailures({ mayClose = true } = {}) {
  const { n, demo } = await withRole("auth", async (c) => (await c.query("SELECT coalesce(sum(failures), 0)::int AS n, coalesce(sum(demo_failures), 0)::int AS demo FROM lt.signin_failure_counts WHERE minute > now() - make_interval(mins => $1)", [RULES.overallWindowMinutes])).rows[0]);
  const judge = async (count, extra, title, where) => {
    if (count >= RULES.overallFailures) await raiseAlert({ kind: "signin_failures", severity: "warning", title, detail: `${count} refused sign-ins in ${RULES.overallWindowMinutes} minutes ${where} (alert level ${RULES.overallFailures}).`, ...extra });
    else if (mayClose && count <= RULES.overallFailures / 4) await recoverAlert({ key: extra.key, note: `${count} refused sign-ins in the last ${RULES.overallWindowMinutes} minutes.` });
  };
  await judge(n, { key: "signin-failures" }, "Many refused sign-ins", "across the service");
  await judge(demo, { key: "signin-failures-demo", demo: true }, "Many refused demo sign-ins", "in the demo");
  return n;
}

/** Closes account bursts that have gone quiet. Called by the periodic check, for a tenant or (null) unattributed attempts. */
export async function checkAccountBursts(tenant) {
  const open = await inScope("ops", tenant, async (c) => (await c.query("SELECT dedupe_key FROM lt.ops_alerts WHERE status = 'open' AND dedupe_key LIKE 'signin-account-%'")).rows);
  for (const { dedupe_key: key } of open) {
    const n = await inScope("auth", tenant, (c) => countAccount(c, key.slice("signin-account-".length)));
    if (n === 0) await recoverAlert({ tenant, key, note: `No refused sign-ins for this account in ${RULES.accountWindowMinutes} minutes.` });
  }
}

// ---------------------------------------------------------------- the activity page

/** familyId: a demo visitor sees only their own visit. */
export async function signInActivity(tenant, { familyId = null, isDemo }) {
  const { rows, totals, learning } = await withTenant("auth", tenant, async (c) => ({
    rows: (await c.query(`SELECT a.id, a.at, a.outcome, a.reason, a.method, a.user_id, a.account_hash, a.ip_hash, a.country, a.region, a.signals, p.user_name
      FROM lt.signin_attempts a LEFT JOIN lt.signin_people p ON p.tenant_id = a.tenant_id AND p.user_id = a.user_id
      WHERE a.is_demo = $2 AND ($1::uuid IS NULL OR a.family_id = $1) ORDER BY a.id DESC LIMIT 200`, [familyId, isDemo])).rows,
    totals: (await c.query(`SELECT count(*) FILTER (WHERE outcome = 'success')::int AS success, count(*) FILTER (WHERE outcome = 'failure')::int AS failure
      FROM lt.signin_attempts WHERE is_demo = $2 AND ($1::uuid IS NULL OR family_id = $1) AND at > now() - interval '24 hours'`, [familyId, isDemo])).rows[0],
    learning: isDemo ? null : (await c.query(`SELECT count(*)::int AS people, count(*) FILTER (WHERE n >= $1 AND first < now() - make_interval(days => $2))::int AS hours_ready, count(*) FILTER (WHERE located >= $3)::int AS location_ready
      FROM (SELECT account_hash, count(*) AS n, count(country) AS located, min(at) AS first FROM lt.signin_attempts WHERE outcome = 'success' AND NOT is_demo AND at > now() - make_interval(days => $4) GROUP BY account_hash) x`,
    [RULES.hoursMinSignIns, RULES.hoursMinSpanDays, RULES.locationMinSignIns, RULES.historyDays])).rows[0],
  }));
  let alerts = [];
  if (!isDemo) {
    const names = new Map((await withTenant("auth", tenant, async (c) => (await c.query("SELECT user_id, user_name FROM lt.signin_people")).rows)).map((p) => [accountHash(p.user_id).slice(0, 16), p.user_name]));
    alerts = (await withTenant("app", tenant, async (c) => (await c.query("SELECT id, kind, dedupe_key, title, detail, opened_at FROM lt.ops_alerts WHERE status = 'open' AND NOT demo AND kind LIKE 'signin%' ORDER BY id DESC LIMIT 50")).rows))
      .map((a) => ({ id: Number(a.id), kind: a.kind, title: a.title, detail: a.detail, openedAt: a.opened_at, person: names.get(a.dedupe_key.split("-").pop()) ?? null, reviewable: REVIEWABLE_KINDS.includes(a.kind) }));
  }
  return {
    rules: RULES, totals, learning, alerts,
    attempts: rows.map((r) => ({ id: Number(r.id), at: r.at, outcome: r.outcome, reason: r.reason, method: r.method, user: r.user_id, userName: r.user_name, network: r.ip_hash.slice(0, 6), country: r.country, region: r.region, signals: r.signals })),
  };
}
/** The dedupe key of an open alert a person may close by hand, or null. */
export async function reviewableAlert(tenant, id) {
  return withTenant("app", tenant, async (c) => (await c.query("SELECT dedupe_key, title FROM lt.ops_alerts WHERE id = $1 AND status = 'open' AND kind = ANY ($2)", [id, REVIEWABLE_KINDS])).rows[0] ?? null);
}

/** Retention: called by the daily job for each tenant and for unattributed attempts. */
export async function purgeAttempts(tenants, actor) {
  let n = 0;
  for (const t of tenants) n += await inScope("auth", t, async (c) => (await c.query("SELECT lt.purge_signin_attempts($1) AS n", [actor])).rows[0].n);
  return n;
}
