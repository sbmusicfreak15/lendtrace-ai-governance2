# Local restore test, 2026-12-22

> **This is a local test, not the Neon drill.** It ran on a throwaway Postgres 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1) cluster on a development machine, with a stand-in for the Neon API. It shows that the drill script works and that this schema survives point-in-time recovery. It says nothing about Neon's speed, history window or behaviour. The Neon drill has not been run; the steps are in [DR-PLAN.md](../DR-PLAN.md).

**Result: all 22 checks passed.** All data is synthetic.

## What was done

1. Started a new cluster with WAL archiving and loaded the LendTrace schema and dataset.
2. Wrote ledger events 1 to 40 for both tenants through the app's own roles, then took a base backup.
3. Wrote events 41 to 100, an encrypted note per batch and signed checkpoints. These existed only in archived WAL.
4. Ran the drill on the healthy source.
5. At 2026-12-22T18:04:14.883Z, deleted ledger events 71 to 100 for one tenant (with the append-only trigger switched off, as an owner could), deleted every application of the other tenant and dropped a table.
6. Ran the drill again with a restore point of 2026-12-22T18:04:12.930Z, just before the deletion.
7. Recovered a third time and read the deleted rows directly, without the drill. Then interrupted a fourth run.
8. Replaced LT_MASTER_KEY with a new one, checked what still worked, and put the original back.
9. Dumped the database with `pg_dump`, restored the file into a second, empty cluster and checked the app's functions there.

Each point-in-time restore replayed WAL from the base backup to the requested time in a separate cluster. 4 recoveries were completed.

## Checks

- Pass: healthy source: the drill passed, with every row count and chain head equal to the source
- Pass: healthy source: the restored copy was deleted and the source branch was left alone
- Pass: after the deletion the source chain still verifies, up to event 70: a cut-off tail is invisible to the chain check alone
- Pass: after the deletion: the drill finished and asked for review (exit code 2)
- Pass: the copy holds the 30 deleted ledger events; the drill reports them as missing from the source
- Pass: the copy holds all 903 deleted hcb applications
- Pass: the copy holds the dropped reviewer_notes table
- Pass: the signed checkpoint at event 100 exposes the cut-off tail in the source
- Pass: after the deletion: the restored copy was deleted, the source branch was not
- Pass: direct query: ledger events 71 to 100 are back
- Pass: direct query: an encrypted note from the dropped table decrypts with the same LT_MASTER_KEY
- Pass: the damaged source is unchanged: recovery built a separate copy
- Pass: interrupted with SIGTERM: the drill failed, and still deleted its branch
- Pass: original key: sign-in, decryption, checkpoint signature and API key all work
- Pass: new key, before a redeploy: the app's database roles cannot sign in
- Pass: new key, after the migration step: the roles sign in, the ledger chain still verifies and API keys still work
- Pass: new key: old encrypted text cannot be read, the old checkpoint signature cannot be verified, and the same loan gets a different pseudonym
- Pass: putting the original key back and running the migration step again restores all of it
- Pass: a pg_dump file restored into an empty cluster: app sign-in, chain, checkpoint, decryption and API key all work (20.8 s here, dump included)
- Pass: the dump kept the app roles' table grants and the row-level security settings
- Pass: the source's log shows 599 drill statements, every one inside a read-only transaction (7 BEGIN, 7 SHOW, 7 SET, 571 SELECT, 7 ROLLBACK)
- Pass: no password, key or connection string appears in the drill's output or reports

## Drill reports

### Healthy source

**Result: passed.**

| | |
|---|---|
| Started | 2026-12-22T18:04:01.480Z |
| Source | branch main (default), database neondb |
| Restore point | 2026-12-22T18:04:02.112Z (the moment the source was read) |
| Postgres | 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1) |
| Rows checked | 59,613 |

#### Times

| Step | Time | |
|---|---:|---|
| Read project settings | 0.3 s | ok |
| Read the source (read only) | 0.8 s | ok |
| Create the restore branch | 0.4 s | ok |
| Wait until the branch is ready | 2.3 s | ok |
| Verify the restored chain and data | 0.8 s | ok |
| Sign in to the copy as the app | 0.1 s | ok |
| Compare with the source (read only) | 0.5 s | ok |
| Delete the restore branch | 3.9 s | ok |
| **Whole drill** | **11.1 s** | |

#### Against the targets

Not measured: this was not Neon.

#### Checks

- Pass: Ledger crfcu: the restored chain verifies (100 events, head 100)
- Pass: Ledger crfcu: the copy matches the source up to event 100
- Pass: Checkpoint crfcu (copy): signature valid at event 100
- Pass: Checkpoint crfcu (source): signature valid at event 100
- Pass: Ledger hcb: the restored chain verifies (100 events, head 100)
- Pass: Ledger hcb: the copy matches the source up to event 100
- Pass: Checkpoint hcb (copy): signature valid at event 100
- Pass: Checkpoint hcb (source): signature valid at event 100
- Pass: Row counts: all 50 match the source, table by table and tenant by tenant
- Pass: Schema: 2 migrations, same versions and checksums as the source
- Pass: Append-only triggers are switched on in the copy
- Pass: Dataset crfcu: every table holds the row count recorded when it was loaded
- Pass: Dataset hcb: every table holds the row count recorded when it was loaded
- Pass: App sign-in: lt_app can use the copy, sees 200 ledger events with a tenant set and none without

#### Chain heads

| Tenant | Copy: event | Copy: hash | Source: event | Source: hash | Newest event in the copy |
|---|---:|---|---:|---|---|
| crfcu | 100 | feeca046f24a7792 | 100 | feeca046f24a7792 | 2026-12-22T18:04:00.804Z |
| hcb | 100 | d6b221ae878ab792 | 100 | d6b221ae878ab792 | 2026-12-22T18:04:01.073Z |

#### Clean-up

The drill deleted the branch it created (lt-drill-20261222180404-47c83cc5). It deleted nothing else.

#### What this does not show

Ledger content is compared through its hash chain. Other tables are compared by row count, which does not show whether a row's content is right. The drill never pointed the app at the copy.

### After the deletion

**Result: needs review.**

| | |
|---|---|
| Started | 2026-12-22T18:04:15.263Z |
| Source | branch main (default), database neondb |
| Restore point | 2026-12-22T18:04:12.930Z |
| Postgres | 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1) |
| Rows checked | 59,613 |

#### Times

| Step | Time | |
|---|---:|---|
| Read project settings | 0.3 s | ok |
| Read the source (read only) | 1.0 s | ok |
| Create the restore branch | 0.4 s | ok |
| Wait until the branch is ready | 2.4 s | ok |
| Verify the restored chain and data | 0.7 s | ok |
| Sign in to the copy as the app | 0.1 s | ok |
| Compare with the source (read only) | 0.4 s | ok |
| Delete the restore branch | 3.1 s | ok |
| **Whole drill** | **8.4 s** | |

#### Against the targets

Not measured: this was not Neon.

#### Checks

- Pass: Ledger crfcu: the restored chain verifies (100 events, head 100)
- **Review**: Ledger crfcu: the source ends at event 70, but the copy reaches 100. 30 event(s) are missing from the source
- Pass: Checkpoint crfcu (copy): signature valid at event 100
- **Review**: Checkpoint crfcu (source): the ledger no longer contains the signed event 100, so events were removed or rewritten after it was signed
- Pass: Ledger hcb: the restored chain verifies (100 events, head 100)
- Pass: Ledger hcb: the copy matches the source up to event 100
- Pass: Checkpoint hcb (copy): signature valid at event 100
- Pass: Checkpoint hcb (source): signature valid at event 100
- **Review**: Row counts: 44 match; the copy has rows or tables that the source no longer has (table below)
- Pass: Schema: 2 migrations, same versions and checksums as the source
- Pass: Append-only triggers are switched on in the copy
- Pass: Dataset crfcu: every table holds the row count recorded when it was loaded
- Pass: Dataset hcb: every table holds the row count recorded when it was loaded
- Pass: App sign-in: lt_app can use the copy, sees 200 ledger events with a tenant set and none without

#### Chain heads

| Tenant | Copy: event | Copy: hash | Source: event | Source: hash | Newest event in the copy |
|---|---:|---|---:|---|---|
| crfcu | 100 | feeca046f24a7792 | 70 | ba0abeefa5d5dd67 | 2026-12-22T18:04:00.804Z |
| hcb | 100 | d6b221ae878ab792 | 100 | d6b221ae878ab792 | 2026-12-22T18:04:01.073Z |

#### Row counts that differ

| Table | Tenant | Source | Copy | Meaning |
|---|---|---:|---:|---|
| ds_applications | hcb | 0 | 903 | 903 row(s) exist only in the restored copy |
| ds_decisions | hcb | 0 | 903 | 903 row(s) exist only in the restored copy |
| ds_monitoring | hcb | 0 | 903 | 903 row(s) exist only in the restored copy |
| ledger_events | crfcu | 70 | 100 | 30 row(s) exist only in the restored copy |
| reviewer_notes | - | no table | present | table exists only in the restored copy |

#### Clean-up

The drill deleted the branch it created (lt-drill-20261222180416-59a397d0). It deleted nothing else.

#### What this does not show

Ledger content is compared through its hash chain. Other tables are compared by row count, which does not show whether a row's content is right. The drill never pointed the app at the copy.
