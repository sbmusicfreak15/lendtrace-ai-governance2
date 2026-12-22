// Public service status, and the operations view for signed-in or demo users.
import { config } from "../config.js";
import { probeDatabase, withRole, withTenant } from "../db.js";
import { cronExpected, ERROR_WINDOW_MINUTES, errorThreshold, lastCronRuns, MISSED_AFTER_HOURS } from "./conditions.js";
import { reminderHours } from "./alerts.js";
import { webhookState } from "./webhook.js";
import { opaqueId } from "../keys.js";

// ---- public status
// Component states only. Findings about one institution (a failed ledger verification, dead letters) are deliberately
// absent: with few institutions on the service, even "one ledger has a problem" would tell one about another.
const NAMES = { application: "Application", database: "Database", jobs: "Scheduled checks", connector: "Loan system connector" };

export function statusFrom({ databaseOk, databaseAnswers = false, openKinds = [], cron = false, connectorOn = true, monitoringOk = true }) {
  const open = (...kinds) => openKinds.some((k) => kinds.includes(k));
  const c = {
    application: !databaseOk || !monitoringOk || open("error_spike") ? "degraded" : "operational",
    // "outage" only when the database did not answer. "degraded": it answers, but this application cannot use it.
    database: databaseOk ? "operational" : databaseAnswers ? "degraded" : "outage",
    jobs: !databaseOk || !monitoringOk ? "unknown" : open("job_missed", "job_failed") ? "degraded" : cron ? "operational" : "not_scheduled",
    connector: !databaseOk || !monitoringOk ? "unknown" : connectorOn ? "operational" : "paused",
  };
  const states = Object.values(c);
  return {
    status: states.includes("outage") ? "outage" : states.includes("degraded") ? "degraded" : "operational",
    components: Object.entries(c).map(([id, status]) => ({ id, name: NAMES[id], status })),
  };
}

async function readStatus() {
  const cfg = config();
  if (!cfg.hasDatabase || !cfg.hasMasterKey) return statusFrom({ databaseOk: false });
  const within = (promise, limit) => { let timer; promise.catch(() => {}); return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error("status timeout")), limit); })]).finally(() => clearTimeout(timer)); };
  try {
    const r = await within(withRole("app", async (c) => ({ // no tenant is set, so only platform alerts are visible
      openKinds: (await c.query("SELECT DISTINCT kind FROM lt.ops_alerts WHERE status = 'open'")).rows.map((x) => x.kind),
      on: (await c.query("SELECT enabled FROM lt.connector_settings WHERE scope = 'global'")).rows[0]?.enabled !== false,
    })), 3000);
    return statusFrom({ databaseOk: true, openKinds: r.openKinds, cron: cronExpected(), connectorOn: r.on && cfg.encompass.enabledByEnv });
  } catch {
    // The monitoring tables could not be read. That alone does not say the database is down: this instance's connections
    // may all be busy, or a permission may be missing. Ask on a connection of its own before reporting an outage.
    const probe = await probeDatabase("app");
    return statusFrom({ databaseOk: probe === "ok", databaseAnswers: probe === "answers", monitoringOk: false });
  }
}
let cached = null;
export async function publicStatus(now = Date.now()) {
  if (!cached || now - cached.at > 15_000) {
    const value = readStatus().then((s) => ({ ...s, checkedAt: new Date().toISOString() }));
    cached = { at: now, value };
  }
  return cached.value;
}

// ---- operations view
const alertOut = (a) => ({
  id: opaqueId(a.tenant_id, "alert", a.id), scope: a.tenant_id ? "institution" : "platform", kind: a.kind, severity: a.severity, demo: a.demo, title: a.title, detail: a.detail, status: a.status,
  occurrences: a.occurrences, openedAt: a.opened_at, lastSeenAt: a.last_seen_at, recoveredAt: a.recovered_at, recoveryNote: a.recovery_note,
  notified: a.notify_count > 0, lastNotifiedAt: a.last_notified_at, recoveryNotifiedAt: a.recovery_notified_at, deliveryFailures: a.delivery_failures,
});
const runOut = (r) => ({ id: opaqueId(r.tenant_id, "run", r.id), scope: r.tenant_id ? "institution" : "platform", job: r.job, trigger: r.trigger, startedAt: r.started_at, finishedAt: r.finished_at, outcome: r.outcome, durationMs: r.duration_ms,
  duties: r.duties.map((d) => ({ name: d.name, outcome: d.outcome, ms: d.ms, counts: d.counts })) });
// Demo visitors see alerts caused by the demo, but not those about real people who share the synthetic institution.
// Everyone else sees the opposite: a visitor's activity is not the institution's concern.
const ALERTS = { demo: "demo OR tenant_id IS NULL OR kind !~ '^(signin|access_review)'", own: "NOT demo" };
const read = async (c, demo) => ({
  alerts: (await c.query(`SELECT * FROM lt.ops_alerts WHERE ${demo ? ALERTS.demo : ALERTS.own} ORDER BY (status = 'open') DESC, id DESC LIMIT 50`)).rows.map(alertOut),
  runs: (await c.query("SELECT * FROM lt.ops_job_runs ORDER BY id DESC LIMIT 30")).rows.map(runOut),
});

/** `platform` decides whether platform rows are included; the caller's authorization sets it. */
export async function operationsView({ tenant, platform, access }) {
  const demo = access === "demo";
  const mine = await withTenant("app", tenant, (c) => read(c, demo));
  const out = { tenant, alerts: mine.alerts, runs: mine.runs, platform: null };
  if (platform) {
    const all = await withRole("app", async (c) => ({ ...(await read(c, demo)), errors: (await c.query("SELECT coalesce(sum(errors), 0)::int AS n FROM lt.ops_error_counts WHERE minute > now() - interval '24 hours'")).rows[0].n }));
    const jobs = await lastCronRuns();
    out.alerts = [...mine.alerts, ...all.alerts].sort((a, b) => (b.status === "open") - (a.status === "open") || new Date(b.openedAt) - new Date(a.openedAt));
    out.runs = [...mine.runs, ...all.runs].sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt)).slice(0, 30);
    out.platform = {
      errors24h: all.errors, webhook: webhookState(), cronExpected: cronExpected(),
      jobs: jobs.map((j) => ({ job: j.job, lastRunAt: j.run?.started_at ?? null, outcome: j.run?.outcome ?? null, missed: cronExpected() && j.missed })),
      rules: { errorThreshold: errorThreshold(), errorWindowMinutes: ERROR_WINDOW_MINUTES, missedAfterHours: MISSED_AFTER_HOURS, reminderHours: reminderHours() },
    };
  }
  return out;
}
