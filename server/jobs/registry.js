// Daily duties run by /api/jobs/worker and /api/jobs/reconcile. The Hobby plan allows only daily cron jobs, so new
// daily work is added here instead of as a new cron.
//
// To add a duty: create a module that exports { name, run } and add it to the list of one job below.
//   name          short and fixed, e.g. "access-review-reminders" (shown on the operations page)
//   run(ctx)      ctx = { tenant, tenants(), requestId, actor, remainingMs() }
//                 tenant is null for a scheduled run, or the caller's tenant for an operator key: respect it.
//                 Return { counts, response }: counts are totals for the run record and must not name a tenant;
//                 response is merged into the endpoint's JSON for the operator. Both are optional.
//                 Throw to fail the duty. Other duties still run, the run is marked partial and an alert opens.
//                 Throw new SkipDuty(code) when there is nothing to do because something is switched off.
//   platformOnly  true if the duty must not run for a tenant's key.
//   reserveMs     time the duty needs; it is reported as not run if less remains (default 2 seconds).
// Duties run in order and share one 60-second function, so keep them short and stop when remainingMs() is low.
import { connectorQueue, connectorReconcile, queueAfterReconcile } from "./duties/connector.js";
import { evidenceCopies } from "./duties/evidence.js";
import { ledgerVerification } from "./duties/ledger.js";
import { idempotencyPurge } from "./duties/publicApi.js";
import { accessReviewReminder, sessionPurge, signInRetention } from "./duties/signin.js";
import { documentQueue } from "./duties/documents.js";
import { retentionPurge } from "./duties/retention.js";
import { workspaceReset } from "./duties/workspaces.js";
import { operationsCheck, operationsPrune } from "./duties/operations.js";

export const JOBS = {
  worker: [connectorQueue, workspaceReset, ledgerVerification, evidenceCopies, idempotencyPurge, sessionPurge, signInRetention, retentionPurge, accessReviewReminder, documentQueue, operationsPrune, operationsCheck],
  reconcile: [connectorReconcile, queueAfterReconcile, operationsCheck],
};
