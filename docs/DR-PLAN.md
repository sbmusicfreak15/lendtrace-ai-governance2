# Backup and recovery plan

**Status on 2026-12-22:** written, and tested on a local Postgres ([result](drills/2026-12-22-local-restore-test.md)). **The restore drill has not been run on Neon yet.** Until it has, the targets below are goals, not results. LendTrace is a prototype with synthetic data only.

Neon and Vercel facts were read from their documentation on 2026-12-22 and are linked. Plans change, so check them again at each yearly test.

---

## 1. Targets, and whether they hold

| Target | Holds when | Does not hold when |
|---|---|---|
| **Lose at most 15 minutes of data** | The problem is noticed while the moment before it is still in Neon's history window. A branch can be restored [to the millisecond](https://neon.com/docs/introduction/branch-restore). | It is noticed after the window has passed. The Neon region, project or account is lost: the only copy left is your last off-site dump (section 4), and nothing makes those dumps automatically today. |
| **Working again within 4 hours** | You are available and start straight away. The database part should take minutes; the Neon drill will measure it. | You are asleep, travelling or without access to your accounts. One person cannot promise 4 hours around the clock. |

### What each Neon plan gives

| | Free | Launch | Scale |
|---|---|---|---|
| Longest [history window](https://neon.com/docs/introduction/restore-window) | 6 hours, and at most 1 GB of changes | 7 days | 30 days |
| Window you get without changing anything | 6 hours | **1 day** | **1 day** |
| [Snapshots](https://neon.com/docs/introduction/plans.md) | 1, by hand | 100, by hand | 100, by hand |
| [Scheduled snapshots](https://neon.com/docs/introduction/backup-restore), kept up to 35 days | No | Yes | Yes |
| [Uptime commitment](https://neon.com/docs/introduction/plans.md) | None | None | Yes |

What this means here:

- **Free does not support a 15-minute promise.** Data deleted at 22:00 can no longer be recovered at 08:00. Heavy writes can use up the 1 GB sooner than 6 hours.
- **Launch or Scale supports it only after you raise the window**: Neon console, project **Settings > Postgres > History window**. History is billed at [$0.20 per GB-month](https://neon.com/docs/introduction/plans.md).
- **Neon does not copy data to another region.** It protects against [failures inside one region](https://neon.com/docs/introduction/high-availability).
- **Before real customer data:** use a paid plan with a 7-day window or longer, turn on scheduled snapshots and keep a weekly off-site dump.

This project's plan and window were not checked while writing this. The drill prints the window.

---

## 2. Who does what

| Job | Now | Before a pilot |
|---|---|---|
| Notice the problem | Owner | Alerts that reach a phone, not only a dashboard |
| Decide to restore, and to which moment | Owner | Owner |
| Do the restore | Owner | Owner, or a named second person following this file |
| Tell customers | Owner | Owner, with contact details kept outside LendTrace |
| Stand in when the owner is unreachable | **Nobody** | A trusted person with sealed emergency access to Vercel, Neon, GitHub and the password manager |

Keep these outside Vercel, Neon and GitHub, so that losing one account does not lose them: `LT_MASTER_KEY`, account recovery codes, a copy of this file, the latest off-site dump and the latest drill report.

---

## 3. Scenarios

### In every case

1. Write down the time and what you saw.
2. **Record each tenant's chain head**: `headSeq` and `headHash` under `ledger.verification` in the answer from `/api/connector` (needs that tenant's reader key outside demo mode). After a restore the shorter chain verifies perfectly, so only a separate record shows what was cut off.
3. Turn the connector off with the global kill switch ([SECURITY.md](SECURITY.md)). Ask API senders to pause. The app has no maintenance mode.
4. Fix, then check: `/api/health` shows `reachable: true`, the connector status shows a valid chain and checkpoint, and one loan opens.
5. Write down the restore point, what was lost and what was sent again. A restore removes evidence recorded after the restore point, so customers must be told.

### Vercel is down

The data is safe in Neon. Check [vercel-status.com](https://www.vercel-status.com) and wait. If only your latest deployment is broken, use **Instant Rollback**; on Hobby that reaches [only the previous deployment](https://vercel.com/docs/instant-rollback).

- A rolled-back deployment keeps its [old environment variables](https://vercel.com/docs/instant-rollback). If you changed `LT_MASTER_KEY` or the database password since, it cannot reach the database.
- After a rollback, new pushes [do not go live](https://vercel.com/docs/instant-rollback) until you promote a deployment.
- Encompass drops a notification after four failed deliveries. The daily reconciliation fetches missed ones, but looks back **24 hours only** (`api/jobs/reconcile.js`). After a longer outage, raise that value once.

### Neon is down

Stored ingestion fails instead of accepting events it cannot keep, so senders must retry. Check [Neon's status page](https://neon.com/docs/introduction/status).

- **One availability zone fails:** Neon moves the database itself, usually in [1 to 10 minutes](https://neon.com/docs/introduction/high-availability).
- **The region fails:** wait for it to return, or restore the off-site dump elsewhere (section 4). You lose everything since that dump.
- **The project was deleted:** Neon can [recover it for 7 days](https://neon.com/docs/reference/api/projects/recover-project), including branches and connection strings.

### A bad migration

A migration that **fails** is rolled back and stops the build. The old version stays live and nothing needs restoring.

A migration that **succeeds but damages data**:

1. **Revert the commit on `main` first.** Otherwise the next deployment applies it again.
2. Roll Vercel back. This does not touch the database.
3. If data was damaged, restore Neon to just before the deployment (steps below).
4. Deploy the reverted code.

Before a risky migration, create a Neon branch or snapshot by hand.

### Deleted or damaged data

Decide between two repairs:

| | Copy the rows back | Rewind the whole database |
|---|---|---|
| Use when | Few tables are affected and good data has arrived since | Most data is wrong, or almost nothing arrived since |
| Cost | More care, more time | **Loses everything written after the restore point**, in every table |

**Look first.** Run the drill with a time just before the damage. It shows what the copy has that the source lacks, and changes nothing:

`node scripts/restore-drill.mjs --at 2026-12-22T17:30:00Z`

**To rewind:** Neon console > **Backup & restore** > choose the time > restore. Neon [keeps the state from before the restore](https://neon.com/docs/introduction/branch-restore) as a branch named `..._old_...`, and the connection string stays the same. Keep that branch: it is evidence. Then redeploy, so that the database role passwords match the current `LT_MASTER_KEY`.

**To copy rows back:** create a branch in the console from just before the damage, and copy from it.

- **Ledger rows cannot be put back in place** once new events have followed. Each event contains the previous one's hash. Have the source systems send the missing events again; they join the end of the chain, and repeats are ignored by event id.
- The `lt.ds_*` demo tables need no restore. Delete the tenant's `lt.ds_meta` row and redeploy; the build loads them again.

**A gap to know about:** if the last events are deleted from the end of the ledger together with their checkpoints, nothing inside the database shows it. The write-once copies described in [EVIDENCE.md](EVIDENCE.md) do, once they are switched on. After a restore they also report the events that the restore removed: that is correct, and EVIDENCE.md section 5 says how to record the reason.

### A leaked key

| Leaked | Do this | Then check |
|---|---|---|
| Database password (`DATABASE_URL`) | [Reset it](https://neon.com/faqs/rotate-database-password-after-leak) in Neon, restart the compute to end open sessions, make sure both database variables in Vercel hold the new one, redeploy | Everything. The owner can read all tables and switch off the append-only triggers. Compare chain heads with your last record |
| `NEON_API_KEY` | [Revoke it](https://neon.com/docs/manage/api-keys.md) in Neon | Branches you do not recognise: each is a full copy |
| `LT_MASTER_KEY` | Set a new key and redeploy. **Keep the old one offline.** The effects are the same as losing it (next section), except that you can still read old data with the old key | Whether the attacker also had database access. The key alone gives the passwords of all the app's `lt_*` database roles, and lets its holder forge checkpoints |
| A tenant's API key | `SELECT lt.revoke_api_key('<prefix>');`, then create a new one | Events received with it since the leak |
| `CRON_SECRET` | Replace it in Vercel and redeploy | Connector switch history in the audit log |
| Encompass signing key | Add the new key next to the old one, switch, then remove the old one | Rejected notifications in the audit log |

`LT_FIELD_KEY_ID` does not help after a master key leak: every field key it selects comes from the same master key.

### LT_MASTER_KEY is lost

**There is no recovery without a copy.** If the variable is saved in Vercel as a Secret (or older "Sensitive") variable, Vercel [does not show it again](https://vercel.com/docs/environment-variables/sensitive-environment-variables). The running app keeps working, so you may not notice until you need the key.

From `server/keys.js` and every place that uses it, with a new key:

| What | Effect | Permanent? |
|---|---|---|
| Free-text summaries sent to `/api/ingest` or `/v1/events` (`summaryEnc` in ledger events) | Unreadable | **Yes** |
| Reviewer notes (`lt.reviewer_notes.note_enc`) | Unreadable | **Yes** |
| Encompass loan ids in the queue (`lt.connector_jobs.loan_ref_enc`) | Unreadable. Waiting jobs fail five times and move to the dead-letter table | Yes for those rows. Encompass can supply the events again |
| Existing signed checkpoints | Signatures cannot be verified, so ledger verification fails and no new checkpoint is written. Once you have confirmed the chain itself, `scripts/ops-checkpoint.mjs` closes the old checkpoints and signs again | **Yes.** You lose the proof that nobody with owner access rewrote the ledger before the change |
| Pseudonyms of Encompass loans and users | The same loan gets a new pseudonym, so its history splits in two. You can no longer find a loan's old events from its Encompass id | **Yes** |
| Legal holds on Encompass loans | They stop matching new records of the same loan, so the retention purge could delete those | Until you add new holds |
| Passwords of the `lt_*` runtime roles | The app cannot sign in to the database | No. The next deployment sets new ones |
| Mock Encompass signing key | Changes | No |

**Not affected:** the ledger itself and its hash chain (still verifiable, encrypted fields included), API keys, loan ids sent through `/api/ingest`, monitoring data, the database password, and real Encompass signing keys.

What to do: search password managers, old `.env` files and the machine where the key was made. If it is gone, set a new key, redeploy, write down the last chain heads and the date of the change, and add legal holds again. When a key is replaced for good, also change `CHECKPOINT_KEY_ID` in `server/keys.js`, so that each checkpoint records which key signed it.

**Do now:** confirm that the copy in your password manager is the real one. The Neon drill does this if you give it the key: "Checkpoint ... signature valid" and "App sign-in" both pass only with the right key.

---

## 4. Off-site dump

This is the only protection against losing the Neon account or region. It runs by hand; nothing schedules it.

```bash
# Use the direct (not pooled) connection string. The client must be the same major version as the server, or newer.
pg_dump -Fc --schema=lt --no-owner -d "$DATABASE_URL_UNPOOLED" -f lendtrace-$(date +%F).dump
```

- The file holds **every tenant's data**, monitoring data included. Store it encrypted, away from Neon and Vercel, and delete it when it is no longer needed.
- `LT_MASTER_KEY` is not in it. Without the key, the encrypted fields stay unreadable. Store the two separately.
- If `pg_dump` reports that a query would be affected by row-level security, the user cannot read every tenant. Use the owner role.

To restore into an empty Postgres of the same major version or newer, with TLS and a publicly trusted certificate:

```bash
for r in lt_app lt_ingest lt_fairlending; do psql -d "$NEW_DATABASE_URL" -c "CREATE ROLE $r NOLOGIN"; done
pg_restore --no-owner --exit-on-error -d "$NEW_DATABASE_URL" lendtrace-YYYY-MM-DD.dump
# With DATABASE_URL set to the new database and LT_MASTER_KEY set to the same key as before:
node scripts/migrate.mjs     # sets the role passwords
```

Add any role that later migrations introduce (see `ROLES` in `scripts/migrate.mjs`). Then point `DATABASE_URL` and `DATABASE_URL_UNPOOLED` in Vercel at the new database and redeploy. These steps passed in the local test, into a second empty cluster.

---

## 5. Run the Neon drill

The drill makes a temporary branch from a past moment, checks it, compares it with the source, writes a report and deletes that branch. It only reads the source, and it can delete only the branch it created. The branch counts toward your plan's branch and compute limits. On Free the limit is [10 branches](https://neon.com/docs/introduction/plans.md), previews included.

1. **Get the code.** In your copy of the repository, on `main`, with Node 20 or newer: `npm ci`
2. **Find the project ID** in the Neon console, on the project's settings page. If the database was added through Vercel, open Neon from the Vercel **Storage** tab.
3. **Create an API key** in Neon: organization **Settings > API keys > Create new > Project-scoped**, and choose this project. This kind of key [cannot delete the project](https://neon.com/docs/manage/api-keys.md). If you do not see that option, use a personal key and revoke it straight afterwards.
4. **Set the values in your terminal** (macOS or Linux). Typing them this way keeps them out of your shell history. `LT_MASTER_KEY` is optional, but it proves that your saved copy is right.

   ```bash
   read -rs NEON_API_KEY && export NEON_API_KEY        # paste, then Enter; nothing is shown
   read -rs LT_MASTER_KEY && export LT_MASTER_KEY      # from your password manager
   export NEON_PROJECT_ID=your-project-id
   ```

   In PowerShell 7: `$env:NEON_API_KEY = Read-Host -MaskInput`, and the same for the others.
5. **See the plan:** `node scripts/restore-drill.mjs --dry-run`
6. **Run it:** `node scripts/restore-drill.mjs`
7. **Run it for an earlier moment:** `node scripts/restore-drill.mjs --minutes-ago 60`. Notes about newer rows in the source are normal here.
8. **Read the result.**

   | Result | Exit code | Meaning |
   |---|---|---|
   | passed | 0 | The copy matches. Notes are for information |
   | needs review | 2 | The copy is sound but differs in a way a person must explain, for example rows missing from the source |
   | failed | 1 | A check failed, the drill stopped, or the branch was not deleted. The report says which |

   If your main branch is [protected](https://neon.com/docs/guides/protected-branches) (paid plans), Neon gives the copy new role passwords. The app sign-in check then asks for review, which is expected.

9. **Check** that no branch starting with `lt-drill-` is left in the Neon console. If your computer lost power during the drill, delete it there.
10. **Clean up:** revoke the API key, then `unset NEON_API_KEY LT_MASTER_KEY NEON_PROJECT_ID`.
11. **Keep the report.** It is in `docs/drills/`. It has row counts, branch and database names and shortened hashes, but no keys or connection strings. Commit it, and fill in the table below.

The script follows Neon's published API but has only met a local stand-in so far. If the first real run stops with an API error, that is a finding about the script, not about your data.

---

## 6. Yearly test

Every year, and also after changing Neon plan, before the first real customer data, and after any change to `server/keys.js`:

- [ ] Run the Neon drill twice (section 5) and keep both reports.
- [ ] Confirm the saved `LT_MASTER_KEY` through the drill.
- [ ] Make an off-site dump and restore it into an empty database (section 4).
- [ ] Check the history window, plan limits and links in this file.
- [ ] Confirm that you can sign in to Vercel, Neon and GitHub with your recovery codes.
- [ ] Check that new uses of the master key are in the "lost" table: `grep -rn "deriveKey(\|encryptField(\|pseudonymize(" server api`
- [ ] Walk through one scenario, with a clock running from "noticed" to "working again".

| Date | What | Result | Time to a usable copy | Report |
|---|---|---|---|---|
| 2026-12-22 | Local test with a stand-in for Neon | passed | not measured for Neon | [report](drills/2026-12-22-local-restore-test.md) |
| **Not done yet** | First Neon drill | | | |

To repeat the local test (needs Postgres 16 server programs): `node scripts/local-pitr-test.mjs`

---

## 7. Still open

- The Neon drill has not been run, and the plan and history window have not been confirmed.
- No scheduled off-site dumps.
- No second person with emergency access.
- No tool to encrypt existing data again under a new master key.
- Write-once copies of the chain heads are built but not switched on ([EVIDENCE.md](EVIDENCE.md)).
- Reconciliation looks back a fixed 24 hours.
