// Daily duties for sign-in.
import { purgeSessions } from "../../session.js";
import { purgeAttempts } from "../../signin/monitor.js";
import { remindAccessReview } from "../../signin/reviews.js";

export const sessionPurge = {
  name: "session-purge",
  async run({ tenants }) {
    const purged = await purgeSessions(await tenants()); // ended sessions and abandoned sign-in attempts
    return { counts: purged, response: { purged } };
  },
};

export const signInRetention = {
  name: "sign-in-retention",
  async run({ tenant, tenants, actor }) {
    const all = await tenants();
    return { counts: { attempts: await purgeAttempts(tenant ? all : [null, ...all], actor) } };
  },
};

export const accessReviewReminder = {
  name: "access-review-reminder",
  async run({ tenants }) {
    for (const t of await tenants()) await remindAccessReview(t);
    return {};
  },
};
