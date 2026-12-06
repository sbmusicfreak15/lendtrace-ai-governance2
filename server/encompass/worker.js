// Connector queue: claim due jobs, fetch the authoritative loan evidence from Encompass, map it, append it to the
// ledger, and handle failure with exponential backoff and a dead-letter table.
import { LIMITS } from "../config.js";
import { redactString } from "../log.js";

export function backoffSeconds(attempt, { base = 30, cap = 3600, random = Math.random } = {}) {
  const exp = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp * (0.8 + 0.4 * random())); // ±20% jitter
}

// Claims up to `limit` due jobs for the tenant in the current transaction (client is tenant-scoped).
export async function claimJobs(client, limit) {
  const { rows } = await client.query(
    `UPDATE lt.connector_jobs j SET status = 'processing', attempts = j.attempts + 1, locked_until = now() + interval '2 minutes', updated_at = now()
     WHERE j.id IN (SELECT id FROM lt.connector_jobs
                    WHERE (status IN ('queued','retry') AND next_attempt_at <= now()) OR (status = 'processing' AND locked_until < now())
                    ORDER BY id FOR UPDATE SKIP LOCKED LIMIT $1)
     RETURNING j.*`, [limit]);
  return rows;
}

// Runs one claimed job. Network calls happen outside any database transaction; only the outcome is written
// inside one (deps.withTenantTx), so no connection sits idle in a transaction while Encompass responds.
export async function runJob(job, deps) {
  let outcome;
  try {
    const loanGuid = deps.decrypt(job.loan_ref_enc, `${job.tenant_id}|connector_jobs|loan_ref`);
    const evidence = await deps.fetchEvidence(loanGuid);
    outcome = { ok: true, mapped: deps.map(evidence, { subjectRef: job.subject_ref, receiptEventId: job.receipt_event_id, tenant: job.tenant_id }) };
  } catch (e) {
    outcome = { ok: false, error: e };
  }
  return deps.withTenantTx(job.tenant_id, (client) => recordOutcome(client, job, outcome, deps));
}

export async function recordOutcome(client, job, outcome, deps) {
  const tenant = job.tenant_id;
  if (outcome.ok) {
    await client.query("SAVEPOINT lt_job");
    try {
      const { events, gaps } = outcome.mapped;
      const appended = await deps.appendEvents(client, events);
      const result = { events: appended.length, newEvents: appended.filter((a) => !a.duplicate).length, gaps, eventIds: appended.map((a) => a.eventId) };
      await client.query("UPDATE lt.connector_jobs SET status = 'done', locked_until = NULL, last_error = NULL, result = $2, updated_at = now() WHERE id = $1", [job.id, JSON.stringify(result)]);
      await deps.audit(client, { tenant, channel: "worker", decision: "processed", reason: `fetched loan evidence: ${result.newEvents} new event(s), ${gaps.length} gap(s)`, subjectRef: job.subject_ref, detail: { jobId: Number(job.id) } });
      await client.query("RELEASE SAVEPOINT lt_job");
      return { status: "done", ...result };
    } catch (e) {
      await client.query("ROLLBACK TO SAVEPOINT lt_job");
      outcome = { ok: false, error: Object.assign(new Error("ledger write failed: " + (e?.message || "error")), { retryable: true }) };
    }
  }
  const e = outcome.error;
  const retryable = e?.retryable !== false;
  const attempts = Number(job.attempts);
  const message = redactString(e?.message || "error").slice(0, 200);
  if (!retryable || attempts >= LIMITS.maxJobAttempts) {
    await client.query("UPDATE lt.connector_jobs SET status = 'dead', locked_until = NULL, last_error = $2, updated_at = now() WHERE id = $1", [job.id, message]);
    await client.query("INSERT INTO lt.dead_letters (tenant_id, job_id, subject_ref, reason, attempts) VALUES ($1,$2,$3,$4,$5)", [tenant, job.id, job.subject_ref, message, attempts]);
    await deps.audit(client, { tenant, channel: "worker", decision: "dead", reason: `moved to dead-letter after ${attempts} attempt(s): ${message}`, subjectRef: job.subject_ref, detail: { jobId: Number(job.id), retryable } });
    return { status: "dead", error: message };
  }
  const delay = backoffSeconds(attempts);
  await client.query("UPDATE lt.connector_jobs SET status = 'retry', locked_until = NULL, last_error = $2, next_attempt_at = now() + make_interval(secs => $3), updated_at = now() WHERE id = $1", [job.id, message, delay]);
  await deps.audit(client, { tenant, channel: "worker", decision: "retry", reason: `attempt ${attempts} failed; retrying in ${delay}s: ${message}`, subjectRef: job.subject_ref, detail: { jobId: Number(job.id) } });
  return { status: "retry", error: message, delaySeconds: delay };
}
