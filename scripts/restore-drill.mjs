// Restore drill: proves that the database can be brought back to a point in time, and times it.
//
//   NEON_API_KEY=... NEON_PROJECT_ID=... node scripts/restore-drill.mjs
//
// It creates a branch from the source as of a moment in the past, checks the copy, compares it with the source,
// writes a report and deletes the branch it created. It only reads the source. Without both variables it is a dry run.
// Steps for the owner: docs/DR-PLAN.md, "Run the Neon drill".
// Exit codes: 0 passed or dry run, 1 failed, 2 finished with differences a person must look at, 64 wrong options.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createNeonClient, resolveApiBase } from "./lib/neon-api.mjs";
import { createScrubber, renderReport, restorePoint, runDrill } from "./lib/drill.mjs";

const HELP = `Usage: node scripts/restore-drill.mjs [options]

  --minutes-ago <n>   restore to n minutes ago (default: the moment the source is read)
  --at <time>         restore to a time with a time zone, for example 2026-12-22T17:30:00Z
  --branch <name>     source branch (default: the project's default branch)
  --database <name>   database on that branch (default: the only one, or neondb)
  --report <file>     report file (default: docs/drills/<time>-neon-drill.md)
  --dry-run           print the plan and stop, even when credentials are set

Environment: NEON_API_KEY and NEON_PROJECT_ID (both needed for a real drill), LT_MASTER_KEY (optional: also checks
checkpoint signatures and the app's own sign-in).`;

const scrub = createScrubber();
const say = (s = "") => console.log(scrub.clean(s));
let args, point, api;
const { NEON_API_KEY: apiKey, NEON_PROJECT_ID: projectId, NEON_API_BASE } = process.env;
try {
  args = parseArgs({ options: { "minutes-ago": { type: "string" }, at: { type: "string" }, branch: { type: "string" }, database: { type: "string" }, report: { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean" } } }).values;
  point = restorePoint({ at: args.at, minutesAgo: args["minutes-ago"] });
  api = resolveApiBase(NEON_API_BASE);
} catch (e) { console.error(e.message + "\n\n" + HELP); process.exit(64); }
if (args.help) { console.log(HELP); process.exit(0); }

const missing = [!apiKey && "NEON_API_KEY", !projectId && "NEON_PROJECT_ID"].filter(Boolean);
if (args["dry-run"] || missing.length) {
  say("DRY RUN: nothing was contacted, restored or checked.");
  if (missing.length) say(`Not set: ${missing.join(" and ")}.`);
  say(`
A real run would:
  1. Read the project settings and the ${args.branch ? `branch ${args.branch}` : "default branch"} from the Neon API.
  2. Read row counts and ledger chain heads from the source, in a read-only transaction.
  3. Create one new branch from the source as of ${point ? point.toISOString() : "that moment"}.
  4. Verify the ledger chain, checkpoints, triggers and row counts in the new branch.
  5. Compare the new branch with the source.
  6. Delete the new branch, also when a step fails.
  7. Write a report with the time of each step.
LT_MASTER_KEY is ${process.env.LT_MASTER_KEY ? "set: checkpoint signatures and the app sign-in would be checked" : "not set: checkpoint signatures and the app sign-in would not be checked"}.`);
  process.exit(0);
}

scrub.add(apiKey, process.env.LT_MASTER_KEY, projectId);
const abort = { reason: null };
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => {
  if (!abort.reason) say(`\n${s} received. Finishing the current step, then deleting the restore branch. Please wait.`);
  abort.reason ??= s;
});

let report;
try {
  const client = createNeonClient({ base: api.base, apiKey, projectId });
  say(api.standIn ? "Local restore test against a stand-in for Neon\n" : "Neon restore drill\n");
  report = await runDrill({ api: client, scrub, point, sourceBranch: args.branch, database: args.database, masterKey: (process.env.LT_MASTER_KEY ?? "").length >= 32, standIn: api.standIn, log: say, abort });
} catch (e) { console.error("FAILED: " + scrub.error(e)); process.exit(1); }

const stamp = report.startedAt.slice(0, 16).replace(":", "").replace("T", "-");
const file = resolve(args.report ?? fileURLToPath(new URL(`../docs/drills/${stamp}-${api.standIn ? "local-test" : "neon-drill"}.md`, import.meta.url)));
say();
for (const c of report.checks) if (c.level !== "pass") say(`${c.level.toUpperCase().padEnd(6)}  ${c.text}`);
if (report.error) say(`STOPPED: ${report.error}`);
if (!report.cleanup.deleted && report.cleanup.reason !== "no branch was created") say(`NOT DELETED: branch ${report.branchName} (${report.cleanup.reason}). Delete it in the Neon console.`);
try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, renderReport(report, scrub)); say(`Report: ${file}`); }
catch (e) { console.error("The report could not be written: " + scrub.error(e)); if (report.verdict === "passed") process.exitCode = 1; }
say(`Result: ${report.verdict} (${report.checks.filter((c) => c.level === "pass").length} of ${report.checks.length} checks passed, ${(report.totalMs / 1000).toFixed(1)} s)`);
process.exitCode ||= { passed: 0, "needs review": 2, failed: 1 }[report.verdict];
