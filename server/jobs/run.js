// Runs the duties of one job and records the run. Recording is best effort: if it fails, the duties still run.
import { background } from "../http.js";
import { log } from "../log.js";
import { inScope } from "../ops/alerts.js";
import { noteJobOutcome, tenantIds } from "../ops/conditions.js";

export class SkipDuty extends Error { constructor(code) { super(code); this.name = "SkipDuty"; this.code = code; } }

const BUDGET_MS = 52_000; // the function limit is 60 seconds

async function record(job, tenant, trigger) {
  try {
    return await inScope("ops", tenant, async (c) => (await c.query("INSERT INTO lt.ops_job_runs (tenant_id, job, trigger) VALUES ($1,$2,$3) RETURNING id", [tenant, job, trigger])).rows[0].id);
  } catch (e) { log("warn", "job run could not be recorded", { job, error: e }); return null; }
}
async function finish(id, tenant, outcome, ms, duties) {
  if (id == null) return;
  try {
    await inScope("ops", tenant, (c) => c.query("UPDATE lt.ops_job_runs SET finished_at = now(), outcome = $2, duration_ms = $3, duties = $4 WHERE id = $1", [id, outcome, ms, JSON.stringify(duties)]));
  } catch (e) { log("warn", "job run could not be recorded", { error: e }); }
}

export function outcomeOf(results) {
  const ran = results.filter((r) => r.outcome !== "skipped");
  if (!ran.length) return "skipped";
  const ok = ran.filter((r) => r.outcome === "ok").length;
  return ok === ran.length ? "ok" : ok ? "partial" : "failed";
}

export async function runJob(job, duties, { tenant = null, actor, requestId }) {
  const started = Date.now();
  const trigger = actor === "cron" ? "cron" : "operator";
  const runId = await record(job, tenant, trigger);
  const remainingMs = () => BUDGET_MS - (Date.now() - started);
  const ctx = { tenant, requestId, actor, remainingMs, tenants: async () => (tenant ? [tenant] : tenantIds()) };
  const results = []; const response = {};
  for (const duty of duties) {
    const at = Date.now();
    if (tenant && duty.platformOnly) { results.push({ name: duty.name, outcome: "skipped", ms: 0, code: "platform_only" }); continue; }
    if (remainingMs() < (duty.reserveMs ?? 2000)) { results.push({ name: duty.name, outcome: "failed", ms: 0, code: "no_time_left" }); continue; }
    try {
      const out = (await duty.run(ctx)) ?? {};
      Object.assign(response, out.response);
      results.push({ name: duty.name, outcome: "ok", ms: Date.now() - at, ...(out.counts ? { counts: out.counts } : {}) });
    } catch (e) {
      if (e instanceof SkipDuty) results.push({ name: duty.name, outcome: "skipped", ms: Date.now() - at, code: e.code });
      else {
        log("error", "job duty failed", { requestId, job, duty: duty.name, error: e });
        results.push({ name: duty.name, outcome: "failed", ms: Date.now() - at, code: "error" });
      }
    }
  }
  const outcome = outcomeOf(results);
  await finish(runId, tenant, outcome, Date.now() - started, results);
  if (trigger === "cron") background(() => noteJobOutcome(job, outcome, results.filter((r) => r.outcome === "failed").map((r) => r.name)));
  return { outcome, duties: results, response };
}
