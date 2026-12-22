// Background monitoring called from server/http.js after a response. Nothing here may throw into a request.
import { withRole } from "../db.js";
import { log } from "../log.js";
import { formatAlert } from "./alerts.js";
import { checkConditions, checkErrorSpike, recordErrors } from "./conditions.js";
import { sendWebhook } from "./webhook.js";

// Error messages are counted under a fixed component name, never as free text, so a message that happens to contain
// personal data cannot reach the database or an alert. A new message counts as "other" until it is added here.
export const COMPONENTS = Object.freeze({
  "ingest failed": "ingest-api", "data endpoint failed": "dataset-api", "connector endpoint failed": "connector-status",
  "webhook failed": "connector-webhook", "mock-send failed": "connector-demo", "ops endpoint failed": "operations-api", "public api failed": "public-api",
  "auth endpoint failed": "sign-in", "sign-in attempt not recorded": "sign-in-monitoring",
  "document failed": "documents",
  "job duty failed": "scheduled-jobs", "job failed": "scheduled-jobs", "selftest crashed": "self-test",
});
// Not a server error, and it has its own alert, addressed to the institution. Counting it here would show one
// institution's finding in platform-wide totals.
const NOT_COUNTED = new Set(["ledger verification failed"]);
export const componentOf = (msg) => (Object.hasOwn(COMPONENTS, msg) ? COMPONENTS[msg] : "other");

// Errors are batched: while one write is in progress, further errors wait in memory and go out in the next write.
const pending = new Map();
let flushing = null;
export function onError(msg) {
  if (NOT_COUNTED.has(msg)) return Promise.resolve();
  const c = componentOf(msg);
  pending.set(c, (pending.get(c) ?? 0) + 1);
  return (flushing ??= flush().finally(() => { flushing = null; }));
}
async function flush() {
  while (pending.size) {
    const batch = [...pending]; pending.clear();
    try { await recordErrors(batch); await checkErrorSpike({ mayClose: false }); }
    catch (e) { await monitoringFailed(e); }
  }
}

/** At most once per 5 minutes across all instances (and once a minute per instance, see http.js). */
export async function onTraffic() {
  try {
    const mine = await withRole("ops", async (c) => (await c.query("SELECT lt.rate_limit_hit('ops-check', 1, 300) AS ok")).rows[0].ok);
    if (!mine) return;
    for (const f of await checkConditions()) log("warn", "monitoring check failed", { check: f.name, error: f.error });
  } catch (e) { await monitoringFailed(e); }
}

// With the database down there is nowhere to record or deduplicate an alert, so this one goes straight to the webhook,
// at most every 30 minutes per running instance. Several instances can each send one, and no recovery notice follows.
export function isUnreachable(e) {
  return ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "57P01", "57P02", "57P03", "53300", "08001", "08006"].includes(e?.code)
    || /connection timeout|timeout exceeded when trying to connect|Connection terminated/i.test(String(e?.message));
}
let lastDirect = 0;
async function monitoringFailed(e) {
  // "warn", not "error": an error line would come back here.
  log("warn", "monitoring could not reach or write to the database", { error: e });
  if (!isUnreachable(e) || Date.now() - lastDirect < 1_800_000) return;
  lastDirect = Date.now();
  await sendWebhook(formatAlert({ kind: "database_unreachable", severity: "critical", status: "open", title: "Database unreachable", detail: "Requests that need the database are failing. This message is sent directly, without a stored alert.", notify_count: 0, opened_at: new Date() }));
}
