// Operational alerts: raise, recover, and deliver to the webhook. Everything here runs as lt_ops.
//
// scope: a tenant id, or null for the platform. Platform alerts must not name a tenant or carry a per-tenant figure.
// One alert is open per (scope, key): raising it again updates the open one. Delivery is claimed in the database before
// sending, so two instances do not both send. If an instance dies between sending and recording, the claim expires and
// the message is sent again: delivery is once in normal operation and at least once after a crash.
//
// demo: true marks an alert caused only by demo visitors. It is shown in the demo and never sent. Give it a key of its own,
// because an alert keeps the mark it was raised with.
//
// Other tracks: call raiseAlert({ tenant, kind, key, severity, title, detail }) with fixed text and counts (no names,
// e-mail addresses, IP addresses or loan numbers), and recoverAlert({ tenant, key, note }) when the condition clears.
import { withRole, withTenant } from "../db.js";
import { log, redactString } from "../log.js";
import { sendWebhook, webhookState } from "./webhook.js";

export const inScope = (role, tenant, fn) => (tenant ? withTenant(role, tenant, fn) : withRole(role, fn));
const clean = (s, max) => redactString(s ?? "").slice(0, max);

export function reminderHours() {
  const n = Number.parseInt(process.env.LT_ALERT_REMINDER_HOURS ?? "", 10);
  return Number.isFinite(n) ? Math.min(168, Math.max(1, n)) : 24;
}

// ---- state changes, on a client already in scope (used directly by the self-test)
export async function raiseOn(client, { tenant = null, kind, key, severity, title, detail = "", demo = false }) {
  const { rows } = await client.query(
    `INSERT INTO lt.ops_alerts AS a (tenant_id, kind, dedupe_key, severity, title, detail, demo) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT ((coalesce(tenant_id, '')), dedupe_key) WHERE status = 'open'
     DO UPDATE SET last_seen_at = now(), occurrences = a.occurrences + 1, detail = excluded.detail, severity = excluded.severity
     RETURNING id, occurrences`,
    [tenant, kind, key, severity, clean(title, 160), clean(detail, 600), demo]);
  return { id: Number(rows[0].id), opened: rows[0].occurrences === 1 };
}
export async function recoverOn(client, { key, note = "" }) {
  const { rowCount } = await client.query(
    `UPDATE lt.ops_alerts SET status = 'recovered', recovered_at = now(), recovery_note = $2, next_attempt_at = now(), claimed_until = NULL
     WHERE dedupe_key = $1 AND status = 'open'`, [key, clean(note, 300)]);
  return rowCount > 0;
}

/** Raises (or refreshes) an alert and delivers what is due in that scope. */
export async function raiseAlert(alert) {
  const r = await inScope("ops", alert.tenant ?? null, (c) => raiseOn(c, alert));
  await deliverDue(alert.tenant ?? null);
  return r;
}
/** Marks the open alert for `key` recovered, if there is one, and sends the recovery notice. */
export async function recoverAlert({ tenant = null, key, note }) {
  const changed = await inScope("ops", tenant, (c) => recoverOn(c, { key, note }));
  if (changed) await deliverDue(tenant);
  return changed;
}

// ---- delivery
// Due: an open alert never announced, or announced longer ago than the reminder interval; or a recovery whose opening
// was announced. An alert that opened and cleared unannounced stays in the app and is not sent.
export async function claimDue(client, hours = reminderHours()) {
  const { rows } = await client.query(
    `UPDATE lt.ops_alerts a SET claimed_until = now() + interval '1 minute'
     WHERE a.id = (SELECT id FROM lt.ops_alerts
                   WHERE NOT demo AND next_attempt_at <= now() AND (claimed_until IS NULL OR claimed_until < now())
                     AND ((status = 'open' AND (last_notified_at IS NULL OR last_notified_at < now() - make_interval(hours => $1)))
                       OR (status = 'recovered' AND notify_count > 0 AND recovery_notified_at IS NULL))
                   ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING a.*`, [hours]);
  return rows[0] ?? null;
}
export async function recordDelivery(client, alert, result) {
  if (result.ok && alert.status === "recovered") {
    await client.query("UPDATE lt.ops_alerts SET recovery_notified_at = now(), claimed_until = NULL WHERE id = $1", [alert.id]);
  } else if (result.ok) {
    await client.query("UPDATE lt.ops_alerts SET notify_count = notify_count + 1, last_notified_at = now(), last_delivery_error = NULL, claimed_until = NULL WHERE id = $1", [alert.id]);
  } else {
    // Next try after 5, 10, 20 ... minutes, at most 6 hours apart.
    await client.query(
      `UPDATE lt.ops_alerts SET delivery_failures = delivery_failures + 1, last_delivery_error = $2, claimed_until = NULL,
         next_attempt_at = now() + make_interval(mins => least(360, 5 * (2 ^ least(delivery_failures, 10)))::int) WHERE id = $1`, [alert.id, result.code]);
  }
}

// After a failed send this instance stops sending for a minute, so an unresponsive receiver cannot use up a job's time.
// Alerts not sent stay due and go out with the next check.
let pausedUntil = 0;
export function resumeDelivery() { pausedUntil = 0; } // used by tests and the drill

export async function deliverDue(tenant = null, { max = 5, send = sendWebhook } = {}) {
  if (webhookState() === "not_configured" || Date.now() < pausedUntil) return { sent: 0, failed: 0 };
  let sent = 0; let failed = 0;
  for (let i = 0; i < max; i++) {
    const alert = await inScope("ops", tenant, (c) => claimDue(c));
    if (!alert) break;
    const result = await send(formatAlert(alert));
    await inScope("ops", tenant, (c) => recordDelivery(c, alert, result));
    if (result.ok) sent++;
    else { failed++; pausedUntil = Date.now() + 60_000; log("warn", "alert delivery failed", { alertId: Number(alert.id), code: result.code, attempts: result.attempts }); break; }
  }
  return { sent, failed };
}

const RUNBOOK = { ledger_verification: 1, evidence_mismatch: 1, dead_letters: 2, database_unreachable: 3, signin_failures: 5, signin_new_location: 5, signin_unusual_hour: 5 };
const utc = (d) => new Date(d).toISOString().slice(0, 16).replace("T", " ") + " UTC";
export function duration(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 120) return `${min} min`;
  return min < 2880 ? `${Math.round(min / 60)} h` : `${Math.round(min / 1440)} days`;
}
export function formatAlert(a, now = Date.now()) {
  const recovered = a.status === "recovered";
  const label = recovered ? "RECOVERED" : a.notify_count > 0 ? "STILL OPEN" : a.severity.toUpperCase();
  const lines = [`[LendTrace ${process.env.VERCEL_ENV || "local"}] ${label}: ${a.title}`];
  if (a.tenant_id) lines.push(`Institution: ${a.tenant_id}`);
  if (recovered) { lines.push(`Open for ${duration(new Date(a.recovered_at) - new Date(a.opened_at))}.`); if (a.recovery_note) lines.push(a.recovery_note); }
  else {
    if (a.detail) lines.push(a.detail);
    if (a.notify_count > 0) lines.push(`Open for ${duration(now - new Date(a.opened_at))}.`);
    if (RUNBOOK[a.kind]) lines.push(`Runbook: docs/RUNBOOK.md, incident ${RUNBOOK[a.kind]}.`);
  }
  lines.push(`Alert ${a.id ?? "-"}, opened ${utc(a.opened_at)}.`);
  return lines.join("\n");
}
