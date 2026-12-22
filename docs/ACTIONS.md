# User actions: how they are recorded

Everything a person does in the app (a review, a finding, an incident step, a policy change, an import, a simulator run)
is recorded in Postgres and shared by everyone in the workspace. Synthetic data only.

The person acting comes from the server-side session described in [AUTH.md](AUTH.md).

## One action, one transaction

`POST /api/actions` with `{ type, payload, key, epoch?, dryRun? }`

1. The session cookie says who is acting. User, role, tenant and session never come from the body or a client header, and the request must come
   from the app's own pages (same origin and the `x-lt-request` header). Demo identities must name a synthetic employee who holds the role.
2. The payload is checked against the schema for its type (`src/data/actionSchema.ts`): unknown types and keys are refused, and
   text has length limits. Role permissions are checked next (`actionDenied` in `src/data/store.ts`). Changing monitoring thresholds also needs
   active administrator access; the change, or the refusal, is written to the admin audit trail.
3. As database role `lt_actions`: `lt.begin_action()` takes the tenant's action lock and returns the position and the time.
4. The action is applied to a copy of the current state by `apply()`, which holds the business rules (segregation of duties,
   required order, authority limits). If a rule fails, the copy is dropped and nothing is stored.
5. `lt.record_action()` stores the action in `lt.actions` and appends its events to `lt.ledger_events` (source `app`), where Postgres
   computes the hash chain. After the commit, the copy becomes the current state.

`key` is a UUID the browser makes per action. A retry or a double click with the same key records once and returns the first result.

| Answer | Meaning |
|---|---|
| 201 / 200 | Recorded / same key again, or an import check (`dryRun`) |
| 400, 413, 415 | Invalid payload, too large, not JSON |
| 401, 403 | No session / the role may not do this, administrator access is needed, or the request came from another site |
| 409 | The key was used for something else, or the workspace was reset since the page loaded |
| 422 | A business rule was not met; `message` says which |
| 429, 503 | A limit was reached / busy, safe to retry with the same key |

## Second approvals

A decision above the reviewer's authority, or approved outside policy by someone who may not grant exceptions, needs a second approver. So does
every decision by someone with no approval limit on record. Such a review is stored as a **proposal**, and the application stays pending in every
page, report and statistic until the named lending manager confirms it.

| Step | Who | Effect |
|---|---|---|
| `decision.review` with `secondApprover` | the reviewer | One ledger event. The application does not change and cannot be reviewed again while the proposal waits. |
| `proposal.confirm` | the named approver | The decision becomes final. Its events are recorded under the approver and name both people; the review stays the reviewer's. |
| `proposal.decline`, with a reason of 20+ characters | the named approver | Still pending. A later proposal shows how many were declined before. |
| `proposal.withdraw` | the reviewer who proposed it | Still pending. |
| none within 48 hours | nobody | It expires. The proposal event states the deadline; there is no separate expiry event. |

- **Checked again when confirming:** the approver's role, that the amount is within their limit, that they are not the proposer, and the deadline.
- **Backstop in the database:** a trigger on `lt.actions` (migration 018) refuses self-approval, anyone but the named approver, a second answer, a
  late answer and a false origin, even if the application code is wrong. Role is checked there too; the amount limit is not.
- **Where both steps came from** (`origin`) is worked out by the server from the stored sessions and never accepted from the browser:
  `signed_in`, `demo_same_visit` or `demo_separate_visits`. The ledger, the application page and the reconstruction state it in words.
- **In the demo** one visitor can play both people with "Continue as ..." on the application. The two personas must still differ, and the record says
  that both steps came from the same demo visit, so it does not show that two people took part. Separate visits are recorded as unverified personas,
  because one person can open two browsers. The nightly reset also clears open proposals, usually before they expire.
- **Demo and SSO do not mix:** a demo persona cannot answer a signed-in person's proposal, or the other way round.

The 48 hours are in `APPROVAL_HOURS` (`src/data/approvals.ts`) and `lt.second_approval_window()`; a test compares them. Migration 018 starts a new run
of a synthetic workspace that holds a decision made under the old rule, where naming the approver was enough.

## Reading

Server views use the seeded dataset plus the recorded actions, replayed in order. A warm instance caches the state under the seed
digest, workspace epoch and last action, and asks the database for that position on every request, so another person's action
shows up on the next one. Open pages refresh after an action and when their tab gets focus again.

**Each role sees its own part.** `scopeState` (`src/data/scope.ts`) removes what a role may not see before any page, search, alert list or report is
computed, and `scopeEvent` does the same for ledger records. An external examiner sees only packages a compliance officer has shared, and only as
long as they are shared.

Replay is deterministic: ids and times derive from the stored action, and nothing replayed reads a clock or a random source.
What only the server can produce (draft letters, import checks, verification results, report titles) is computed once and stored
with the action. A stored action that no longer applies is skipped and logged; its ledger events remain.

Measured on a shared 2-core machine with a local Postgres and the larger tenant (5,018 applications, 31,481 events): about 4 s for a cold
start, 15 ms to confirm a warm state is current, and 126 ms (median) to record an action. Copying the state takes 10 ms, against
273 ms for a full deep copy. Expect more over a network.

## Two hash chains, shown together

| | Seeded demo history | Recorded actions |
|---|---|---|
| Table | `lt.ds_ai_events` | `lt.ledger_events`, source `app` |
| Chain computed by | the application, when the dataset is generated | Postgres, when the action is recorded |
| In the app | no mark | "Recorded" badge; the detail view shows the ledger position |

Each ledger event carries the SHA-256 of the stored action payload. `lt.verify_chain()` checks the chain and `lt.verify_actions()` checks
that every stored action still matches it. "Run verification" runs both plus the demo history, and records the result as an action.

This is tamper evidence, not immutable storage. Someone with owner credentials could disable the triggers and rewrite both tables; the
signed checkpoints described in SECURITY.md are the control for that.

## Shared demo workspace

- **Limits per minute:** 30 actions per visit, 60 per address, 240 per workspace.
- **Limits per workspace run:** 2,000 actions and 10,000 events, and 200 actions per visit. The database enforces these too. Switching persona
  does not start a new visit.
- **Limits per address and day (demo):** 400 actions, of which 15 imports. This needs the rate limiter from migration 010; the one in 001 forgets
  windows longer than an hour.
- **Imports:** 200 rows and 256 KB. Other actions: 32 KB.
- **Text** is shown as text only. Control and hidden characters are refused, and so is anything that looks like a Social Security or card
  number. CSV exports neutralize spreadsheet formulas. There is no filter for offensive wording: it stays visible until the reset.
- **Nightly reset:** `resetDemoWorkspaces()` in `server/actions.js`, called by the scheduled run of `/api/jobs/worker`, starts a new
  workspace epoch. Nothing is deleted: earlier actions stay in the ledger and still verify, and the app stops showing them. The database
  refuses a reset for any tenant without a seeded synthetic dataset. Reseeding a tenant also starts a new epoch.
- **No reset button:** one visitor could clear what others are working on.
- **Tamper simulation:** works on a copy of one record and stores nothing.

## Known gaps

- **Nobody signed in with SSO can finish a review yet.** SSO accounts have no approval limit on record, so every review they record is a proposal, and
  no SSO account can confirm one. Proposals expire. An institution needs a staff list that links accounts to roles and limits first.
- Actions of people signed in with SSO are recorded under their user id, not their name.
- Approvers are not notified outside the app; the number in the navigation is the only signal.
- One lock per tenant means actions are recorded one after another. That suits a demo or one institution's staff, not bulk ingestion.

## Tests

`tests/actions.test.mjs`, `tests/approvals.test.mjs` and `tests/core-permissions.test.mjs` (every role against every view, report and action) run with `npm test`; the parts
that need a database use a `DATABASE_URL` on localhost, because they commit. The preview self-test adds the checks in `server/selftest/actions.js`.
`tests/browser/actions_check.py` and `approvals_check.py` drive signed-in browsers against `scripts/serve.mjs`; the top of the file says how to run it. No new
environment variable is needed.
