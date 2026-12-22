// Scheduled jobs. Each has a cron entry in vercel.json (/api/jobs/<name>), at most daily on the Hobby plan.
export const JOB_NAMES = Object.freeze(["worker", "reconcile"]);
