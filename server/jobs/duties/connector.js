// Encompass connector duties: drain the queue, and compare received notifications with Encompass's event history.
import { config } from "../../config.js";
import { reconcile, runDueJobs } from "../../encompass/connector.js";
import { SkipDuty } from "../run.js";

const tally = (jobs) => Object.fromEntries(["done", "retry", "dead"].map((s) => [s, jobs.filter((j) => j.status === s).length]));

export const connectorQueue = {
  name: "connector-queue", reserveMs: 5000,
  async run({ tenant, remainingMs }) {
    // Leaves time for the duties after it; anything still queued waits for the next run.
    const jobs = await runDueJobs({ tenant, maxJobs: 25, budgetMs: Math.min(30_000, remainingMs() - 5000) });
    return { counts: tally(jobs), response: { jobs } };
  },
};

// Encompass discards a notification after four failed deliveries, so this is the backstop.
export const connectorReconcile = {
  name: "connector-reconcile", reserveMs: 10_000,
  async run({ tenant }) {
    if (!config().encompass.enabledByEnv) throw new SkipDuty("connector_disabled");
    const reconciliation = await reconcile({ hours: 24, tenant });
    return { counts: { checked: reconciliation.historyEvents, enqueued: reconciliation.enqueued }, response: { reconciliation } };
  },
};

// Processes what reconciliation enqueued, in the same run.
export const queueAfterReconcile = {
  name: "connector-queue-after-reconcile", reserveMs: 5000,
  async run({ tenant, remainingMs }) {
    if (!config().encompass.enabledByEnv) throw new SkipDuty("connector_disabled");
    const jobs = await runDueJobs({ tenant, maxJobs: 10, budgetMs: Math.min(30_000, remainingMs() - 5000) });
    return { counts: tally(jobs), response: { jobs } };
  },
};
