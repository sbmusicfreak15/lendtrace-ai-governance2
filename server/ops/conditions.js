// The conditions that open and close alerts. Text is fixed wording plus counts.
import { config } from "../config.js";
import { withRole, withTenant } from "../db.js";
import { deliverDue, raiseAlert, recoverAlert } from "./alerts.js";
import { JOB_NAMES } from "../jobs/names.js";
import { checkAccountBursts, checkOverallFailures } from "../signin/monitor.js";
import { holdSweepAt } from "../ledger.js";

// ---- ledger verification (per tenant). `result` is what verifyAndCheckpoint() or verifyDaily() returns.
// Any check may open the alert. Only one that goes back over older events may close it: an incremental check would pass
// again the moment after the failure of an event it does not look at.
const SIGNATURE = {
  "another key": "It is marked as signed with a different LT_MASTER_KEY.", "this key": "It is marked as signed with the current LT_MASTER_KEY, so the checkpoint was altered.",
  unknown: "Either the checkpoint was altered or LT_MASTER_KEY changed.",
};
export function verificationProblem({ verification: v, checkpoint, failedCheckpoint }) {
  if (!(v.chainOk ?? v.ok)) return `First break at sequence ${v.firstBadSeq}: ${v.reason}. Records before it verify.`;
  const cp = failedCheckpoint ?? checkpoint;
  if (cp && !cp.macValid) return `The signature on the checkpoint at sequence ${cp.seq} is not valid. ${SIGNATURE[cp.signedWith] ?? SIGNATURE.unknown}`;
  if (cp && !cp.matchesChain) return `The chain no longer matches the signed checkpoint at sequence ${cp.seq}. Records were rewritten or removed.`;
  if (!v.ok) return `Verification failed at sequence ${v.firstBadSeq}: ${v.reason}.`;
  return null;
}
const noted = new Map(); // tenant -> { problem, at }: avoids a write each time someone opens the connector page
export async function noteVerification(tenant, result, { force = false } = {}) {
  const problem = verificationProblem(result);
  const { mode = "full", complete = true } = result.verification;
  if (!problem && (mode === "incremental" || (mode === "full" && !complete))) return;
  if (problem && result.holdAt) await holdSweepAt(tenant, result.holdAt);
  const last = noted.get(tenant);
  if (!force && last && last.problem === problem && Date.now() - last.at < 300_000) return;
  if (problem) await raiseAlert({ tenant, kind: "ledger_verification", key: "ledger-verification", severity: "critical", title: "Ledger verification failed", detail: problem });
  else await recoverAlert({ tenant, key: "ledger-verification", note: "Verification passes again. Confirm why before closing the incident." });
  noted.set(tenant, { problem, at: Date.now() });
}

// ---- the rolling full verification must keep finishing (per tenant)
export const FULL_PASS_DAYS = 14;
export async function noteFullPass(tenant, { sweep }, now = Date.now()) {
  if (!sweep) return;
  const days = Math.floor((now - Date.parse(sweep.startedAt)) / 86_400_000);
  if (days >= FULL_PASS_DAYS) await raiseAlert({ tenant, kind: "ledger_full_pass", key: "ledger-full-pass", severity: "warning", title: "Older ledger events are being re-verified too slowly", detail: `The current pass over the whole ledger began ${days} days ago and is not finished. New events are still verified every day.` });
  else if (sweep.passComplete) await recoverAlert({ tenant, key: "ledger-full-pass", note: "A pass over the whole ledger finished." });
}

// ---- dead letters (per tenant)
export async function checkDeadLetters(tenant) {
  const { n, demo_n: demo } = await withTenant("ops", tenant, async (c) => (await c.query("SELECT * FROM lt.ops_open_dead_letters_by_origin()")).rows[0]);
  // The demo's own sender can produce these on purpose, so a visitor's click gets an alert that is shown but not sent.
  if (demo > 0) await raiseAlert({ tenant, demo: true, kind: "dead_letters", key: "dead-letters-demo", severity: "warning", title: "Connector jobs failed permanently (demo)", detail: `${demo} dead letter${demo === 1 ? "" : "s"} from test notifications sent in the demo.` });
  else await recoverAlert({ tenant, key: "dead-letters-demo", note: "Every dead letter from the demo has been requeued or acknowledged." });
  if (n > 0) await raiseAlert({ tenant, kind: "dead_letters", key: "dead-letters", severity: "warning", title: "Connector jobs failed permanently", detail: `${n} dead letter${n === 1 ? "" : "s"} waiting for review. The evidence for ${n === 1 ? "that event" : "those events"} is not in the ledger.` });
  else await recoverAlert({ tenant, key: "dead-letters", note: "Every dead letter has been requeued or acknowledged." });
  return n;
}

// ---- server errors (platform)
export const ERROR_WINDOW_MINUTES = 10;
export function errorThreshold() {
  const n = Number.parseInt(process.env.LT_ALERT_ERROR_THRESHOLD ?? "", 10);
  return Number.isFinite(n) ? Math.min(10_000, Math.max(2, n)) : 10;
}
export async function recordErrors(counts) {
  await withRole("ops", async (c) => {
    for (const [component, n] of counts) {
      await c.query(`INSERT INTO lt.ops_error_counts AS e (minute, component, errors) VALUES (date_trunc('minute', now()), $1, $2)
                     ON CONFLICT (minute, component) DO UPDATE SET errors = e.errors + excluded.errors`, [component, n]);
    }
  });
}
/** mayClose: false when called for an error just recorded, which may hold an older count than a call running beside it. */
export async function checkErrorSpike({ mayClose = true } = {}) {
  const rows = await withRole("ops", async (c) => (await c.query(
    "SELECT component, sum(errors)::int AS n FROM lt.ops_error_counts WHERE minute > now() - make_interval(mins => $1) GROUP BY component ORDER BY n DESC, component", [ERROR_WINDOW_MINUTES])).rows);
  const total = rows.reduce((a, r) => a + r.n, 0);
  const limit = errorThreshold();
  if (total >= limit) {
    await raiseAlert({ kind: "error_spike", key: "error-spike", severity: "warning", title: "Server errors are elevated", detail: `${total} server errors in ${ERROR_WINDOW_MINUTES} minutes (alert level ${limit}). Most affected: ${rows.slice(0, 3).map((r) => `${r.component} ${r.n}`).join(", ")}.` });
  } else if (mayClose && total <= Math.floor(limit / 4)) { // well below the level, so the alert does not flap around it
    await recoverAlert({ key: "error-spike", note: `${total} server errors in the last ${ERROR_WINDOW_MINUTES} minutes.` });
  }
  return total;
}

// ---- scheduled jobs (platform)
// Hobby cron jobs run once a day, at any point within the scheduled hour. 26 hours without a run means one was missed.
export const MISSED_AFTER_HOURS = 26;
const ABANDONED_AFTER_MINUTES = 15; // functions stop after 60 seconds, so a run still "running" by then was cut off

/** Cron runs only on the production deployment. LT_OPS_EXPECT_CRON=true turns the check on elsewhere (tests, the drill). */
export const cronExpected = () => config().vercelEnv === "production" || process.env.LT_OPS_EXPECT_CRON === "true";

export async function lastCronRuns() {
  return withRole("app", async (c) => {
    const rows = (await c.query(`SELECT DISTINCT ON (job) job, outcome, duties, started_at, finished_at FROM lt.ops_job_runs WHERE trigger = 'cron' ORDER BY job, started_at DESC`)).rows;
    const since = (await c.query("SELECT applied_at FROM lt.schema_migrations WHERE version = '006_ops'")).rows[0]?.applied_at ?? new Date();
    const now = (await c.query("SELECT now() AS t")).rows[0].t;
    return JOB_NAMES.map((job) => {
      const run = rows.find((r) => r.job === job) ?? null;
      const hours = (now - (run?.started_at ?? since)) / 3600_000; // before the first run, count from installation
      return { job, run, missed: hours > MISSED_AFTER_HOURS };
    });
  });
}
export async function checkJobs() {
  await withRole("ops", (c) => c.query(
    `UPDATE lt.ops_job_runs SET outcome = 'abandoned', finished_at = now() WHERE outcome = 'running' AND started_at < now() - make_interval(mins => $1)`, [ABANDONED_AFTER_MINUTES]));
  if (!cronExpected()) return;
  for (const { job, run, missed } of await lastCronRuns()) {
    if (missed) await raiseAlert({ kind: "job_missed", key: `job-${job}-missed`, severity: "warning", title: `Scheduled job did not run: ${job}`, detail: `No scheduled run in more than ${MISSED_AFTER_HOURS} hours. Check the cron jobs and CRON_SECRET in the Vercel project.` });
    else await recoverAlert({ key: `job-${job}-missed`, note: "The job ran again on schedule." });
    await noteJobOutcome(job, run?.outcome, (run?.duties ?? []).filter((d) => d.outcome === "failed").map((d) => d.name));
  }
}
export async function noteJobOutcome(job, outcome, failedDuties = []) {
  if (["partial", "failed", "abandoned"].includes(outcome)) {
    const what = outcome === "abandoned" ? "The last run was cut off before it finished." : outcome === "failed" ? "Every step of the last run failed." : "Some steps of the last run failed; the others completed.";
    await raiseAlert({ kind: "job_failed", key: `job-${job}-failed`, severity: "warning", title: `Scheduled job had a problem: ${job}`, detail: what + (failedDuties.length ? ` Failed: ${failedDuties.join(", ")}.` : "") });
  } else if (outcome === "ok" || outcome === "skipped") {
    await recoverAlert({ key: `job-${job}-failed`, note: "The last scheduled run completed." });
  }
}

// ---- everything cheap, for the traffic hook and the daily job. Full chain verification is not here: it reads the
// whole ledger, so it runs in the daily worker and when the connector page is opened.
export async function tenantIds() {
  return withRole("ops", async (c) => (await c.query("SELECT id FROM lt.tenants ORDER BY id")).rows.map((r) => r.id));
}
export async function checkConditions({ tenant = null, only = false } = {}) {
  const failures = [];
  const attempt = async (name, fn) => { try { await fn(); } catch (e) { failures.push({ name, error: e }); } };
  if (!only) {
    await attempt("jobs", checkJobs);
    await attempt("errors", checkErrorSpike);
    await attempt("sign-in", checkOverallFailures);
    await attempt("sign-in", () => checkAccountBursts(null));
    await attempt("delivery", () => deliverDue(null));
  }
  for (const t of tenant ? [tenant] : await tenantIds()) {
    await attempt("dead-letters", () => checkDeadLetters(t));
    await attempt("sign-in", () => checkAccountBursts(t));
    // Loaded on use: the evidence code raises alerts through this folder.
    if (!only) await attempt("evidence", async () => (await import("../evidence/anchor.js")).maintain(t));
    await attempt("delivery", () => deliverDue(t));
  }
  return failures;
}
