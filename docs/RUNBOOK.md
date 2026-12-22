# Incident runbook

For one person working alone. Each incident has the same six parts: how it shows up, the first 15 minutes, who does what, evidence to keep, what to tell people, and how to close it.

LendTrace is a prototype that holds synthetic data only, so today no incident involves a real borrower. The steps are written for the day that changes. The practice you can do now is in [Practising](#practising).

## Before anything happens

Fill these in and keep a copy somewhere that does not depend on LendTrace, Vercel or your main e-mail account.

| Item | Yours |
|---|---|
| Someone who can act if you cannot (name, phone) | |
| Legal counsel | |
| Cyber insurance hotline and policy number | |
| Contact at each customer: business, security, after hours | |
| Where secrets are kept (password manager, vault name) | |
| Uptime monitor on `https://<site>/api/ops?op=status&strict=1` | |
| Alert channel (`LT_ALERT_WEBHOOK_URL`), checked on a phone | |

**What the alerts can and cannot see.** Scheduled jobs run once a day on the current hosting plan, at any point within the scheduled hour, and Vercel does not retry one that fails or promise that every run happens ([Vercel: managing cron jobs](https://vercel.com/docs/cron-jobs/manage-cron-jobs)).

| Problem | Noticed |
|---|---|
| Permanently failed connector job, elevated server errors, bursts of refused sign-ins, sign-in from a new place or at an unusual hour | Within seconds, in the background of the request that caused it |
| Failed ledger verification | New events: seconds after the next write. Old events: at the daily pass, up to about 25 hours, or a few days for a very large ledger. Full table: [EVIDENCE.md](EVIDENCE.md), section 2 |
| Newest ledger records removed | Within about ten minutes while the site has traffic, otherwise daily; only when write-once storage is switched on |
| Missed scheduled job | After 26 hours, and only once the site gets a request |
| Database unreachable | On the next request that logs an error. Sent straight to the webhook, possibly more than once, with no recovery message |
| Whole site down | Never, from inside. Only the external uptime monitor sees it |

An uptime monitor calling the status address every five minutes also triggers the periodic checks, so a missed job is then noticed close to the 26-hour mark.

## Every incident: the same start

1. **Write down the time and what you saw.** Open a plain text file and keep adding to it with times in UTC. This is the record everything else depends on.
2. **Keep evidence before you change anything.** In Neon, create a branch of the production database named `incident-<date>`. It is an instant copy and does not affect the site.
3. **Contain, then investigate.** Stop the harm first. Finding the cause can wait an hour.
4. **Do not delete, edit or "tidy" anything**, including things that look obviously wrong.

**Who does what.** There are four jobs: lead (decides), fixer (changes systems), scribe (writes the log), communicator (talks to customers). Alone, you hold all four, so do them in this order and not at once: contain, write, tell, fix. If your second contact is reachable, make them the scribe and communicator. Do not let anyone change a system without writing it in the log first.

**SQL in this document** runs in the Neon SQL editor as the owner. Run the `set_config` line together with the query after it. Replace `crfcu` with the institution's id.

## 1. Ledger verification failed

**How it shows up.** Alert "Ledger verification failed" (critical), a red figure on Integrations → Encompass connector, or a failed check in the worker's response. It means one of three things, and the alert says which:

- a record no longer matches its hash, a link is broken or a sequence number is missing: a row was changed or removed in the database;
- the signature on a checkpoint is not valid: the checkpoint was altered, or `LT_MASTER_KEY` changed. The alert says which key the checkpoint is marked with. That mark is only a hint, because whoever can edit the row can edit it too;
- the chain no longer matches a signed checkpoint: history was rewritten so that it verifies on its own, or the newest records were removed.

The alert "Ledger differs from the archived copy" belongs here too. It means that the write-once storage holds a signed checkpoint the ledger no longer contains: records were removed or rewritten, even though the ledger verifies on its own. After a database restore it is expected ([EVIDENCE.md](EVIDENCE.md), section 5).

The application's own database roles cannot do any of these. Assume that someone has the database owner's credentials until you know otherwise.

**First 15 minutes**

1. Start the log and make the Neon branch.
2. If you or a teammate changed `LT_MASTER_KEY` today and the message is about the checkpoint signature, that is the cause. Go to incident 4, "Rotating the master key".
3. Otherwise reset the database owner's password in Neon and redeploy, so that the old one stops working. Remove any Neon user or API key you do not recognise.
4. Find the break:

   ```sql
   SELECT set_config('lt.tenant_id', 'crfcu', false);
   SELECT * FROM lt.verify_chain();   -- recomputes everything; about 5 seconds per 100,000 events on a slow machine
   SELECT id, seq, event_id, event_type, recorded_at, hash, prev_hash, hash_version FROM lt.ledger_events
    WHERE tenant_id = 'crfcu' ORDER BY seq DESC LIMIT 50;
   SELECT seq, hash, created_at FROM lt.ledger_checkpoints WHERE tenant_id = 'crfcu' ORDER BY id DESC LIMIT 5;
   ```

New events can keep arriving. They are added after the break and destroy nothing.

**Evidence to keep.** The Neon branch, the output above, Neon's operation and connection logs, Vercel's deployment list, and the last log export the customer's SIEM took: its `ledger` records hold every hash as it was at the time, so they show what changed and when.

**What to tell people.** Tell the institution the same day, even before the cause is known: which record is affected, that records before it still verify, that you are comparing with an earlier copy, and when they will hear next. Do not say the evidence is intact. Do not call it a breach or rule one out until you know.

**How to close**

- Never edit a ledger row to make the alert stop. The triggers refuse it, and it would be a second alteration.
- Restore from Neon's point-in-time history to a new branch from before the change, compare the affected rows, and decide with the institution whether to switch to the restored copy or keep the ledger with a written explanation. Neon's restore window depends on the plan and may be short: do this the same day.
- If the chain verifies and only the checkpoint is bad, sign a new one after the investigation: `node scripts/ops-checkpoint.mjs crfcu "reason"`. It needs the owner connection string and `LT_MASTER_KEY`. The daily job will not do it for you, on purpose. The old checkpoint is kept, and a signed review records why it was closed.
- If the difference from the archived copy is explained, record why: `node scripts/evidence-explain.mjs crfcu "reason" --record`. The locked copies stay, and the page keeps showing that a difference was explained.
- The alert closes itself once a full or daily check passes. Opening the connector page is not enough, because that check does not go over old events ([EVIDENCE.md](EVIDENCE.md), section 2). That is a measurement, not a conclusion: write down why it passes now.

## 2. Dead letters piling up

**How it shows up.** Alert "Connector jobs failed permanently" with a count. Each dead letter is a loan event LendTrace was told about and could not fetch after five attempts, or at once if the error cannot improve. The evidence for it is **missing from the ledger**.

**First 15 minutes**

1. See what failed and why:

   ```sql
   SELECT set_config('lt.tenant_id', 'crfcu', false);
   SELECT d.id, d.failed_at, d.reason, d.attempts, d.subject_ref FROM lt.dead_letters d
     LEFT JOIN lt.ops_dead_letter_reviews r ON r.dead_letter_id = d.id
    WHERE d.tenant_id = 'crfcu' AND r.id IS NULL ORDER BY d.id DESC LIMIT 50;
   ```

2. Read the reasons as a group. All the same and recent: one cause (step 3). A few different ones: individual loans (step 4).
3. `Upstream HTTP 401` or `403`: credentials expired or were revoked. `Upstream timeout` or `Upstream HTTP 5xx`: Encompass is having trouble. Pause the connector so that no more jobs burn through their attempts: `POST /api/connector` with `{"enabled": false, "scope": "tenant"}` and a system_admin key. While paused, the webhook answers 503 and Encompass retries.
4. `Upstream HTTP 404`: the loan was deleted or is not visible to the integration user. Ask the institution which.

**Evidence to keep.** The query output and the audit trail for the period (`GET /api/ops?op=export&stream=audit`).

**What to tell people.** If the evidence can still be fetched, the institution's integration contact needs a short note: how many events, since when, expected time. If some cannot be fetched, tell the compliance contact which pseudonymous references have a gap. A gap they know about can be explained in an examination.

**How to close.** Fix the cause, enable the connector, then either requeue everything open or record why it will stay missing. Both need a system_admin key, cover every open dead letter of that institution and are written to the audit trail:

```bash
curl -X POST https://<site>/api/ops -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"action":"requeue_dead_letters","reason":"credentials renewed"}'
curl -X POST https://<site>/api/jobs/worker -H "authorization: Bearer $KEY"     # process them now
# or, when the evidence cannot be obtained:
#  -d '{"action":"acknowledge_dead_letters","reason":"loans deleted at source, confirmed by the institution"}'
```

A requeued job that fails again opens the alert again. In the public demo, the "Loan the API cannot find" button creates a real dead letter. Those are counted apart: their alert ends in "(demo)", is shown only in the demo and is never sent.

## 3. Database unreachable

**How it shows up.** The uptime monitor reports 503, the status page says "Outage", or an alert says "Database unreachable". Almost every page and API fails; `/api/health` still answers with `"reachable": false`.

**First 15 minutes**

1. Check [Neon's status page](https://neonstatus.com) and the project in the Neon console: is the compute running, was a limit reached, was anything changed?
2. Check Vercel: was there a deployment in the last hour? If so, roll back first and read the build log second. A changed `LT_MASTER_KEY` or a reset database password makes every connection fail until a deployment has run with the new value. A rollback also brings back that deployment's old variables.
3. Read the error in Vercel's logs. `password authentication failed` is credentials. `too many connections` is load. A timeout is the network or a stopped database.
4. If Neon is down, there is nothing to repair. Write to customers and wait.

**What happens to data.** Nothing is lost inside LendTrace; writes are refused, not dropped. The Encompass webhook answers 503 and Encompass retries up to four times. After that, the daily reconciliation picks up missed events, but it only looks back **24 hours**. If the outage lasted longer than a few hours, run it as soon as the database is back: `POST /api/jobs/reconcile`. If it lasted more than a day, ask the institution for a list of loans changed in the gap. Events pushed to `/api/ingest` must be sent again by the sender; repeats are recognised and not stored twice.

**Evidence to keep.** Start and end times from the uptime monitor, the error text, the Vercel deployment list, screenshots of the provider's status page.

**What to tell people.** After 30 minutes, send one message: what is unavailable, since when, whether data is safe, when you will write next. Then keep that promise even if there is no news.

**How to close.** The status page is green, `/api/jobs/worker` and `/api/jobs/reconcile` both return 200, and verification passes for every institution. Record the total time. Consider whether the restore window and plan are still right.

## 4. Leaked API key or master key

**How it shows up.** GitHub secret scanning, someone telling you, a key in a screenshot or chat, or audit records from a key at a time or volume that makes no sense. Treat any exposure as used.

**First 15 minutes: an API key (`lt_...`)**

1. Revoke it. This works on the next request and needs no deployment. The prefix is the 12 characters after `lt_`:

   ```sql
   SELECT lt.revoke_api_key('0123456789ab');
   ```

2. See what it did:

   ```sql
   SELECT set_config('lt.tenant_id', 'crfcu', false);
   SELECT at, channel, decision, reason, request_id FROM lt.ingest_audit
    WHERE tenant_id = 'crfcu' AND actor = 'key:' || '<key prefix>' ORDER BY id DESC LIMIT 200;
   SELECT prefix, role, label, created_at, last_used_at, revoked_at FROM lt.api_keys WHERE tenant_id = 'crfcu';
   ```

   Plain reads of the status feed are not in the audit trail, refused attempts are recorded without the key, and `last_used_at` is updated for ingestion only. Check Vercel's request logs too.
3. Create a replacement and hand it over by a safe route, not by e-mail: `SELECT lt.create_api_key('crfcu', 'integration', 'LOS feed 2');`

What a key allows: `integration` can add events to one institution's ledger. `reader` can read its status and recent events. `system_admin` can also run jobs, export logs, pause the connector and review dead letters. No key can reach another institution or change existing records. False events added with a stolen key stay in the ledger; add correcting events and note their ids.

**First 15 minutes: `LT_MASTER_KEY`, `DATABASE_URL`, `CRON_SECRET` or the webhook URL**

| Secret | What it opens | Do this |
|---|---|---|
| `DATABASE_URL` | Everything in the database, as owner | Reset the owner password in Neon, redeploy, then treat as incident 1: verify every ledger |
| `LT_MASTER_KEY` | Encrypted fields, pseudonyms, checkpoint signatures, and the passwords of the runtime database roles | Rotate, below |
| `CRON_SECRET` | Running the two jobs; the global connector switch | Change it in Vercel and redeploy |
| `LT_ALERT_WEBHOOK_URL` | Posting messages to your alert channel | Revoke it at the receiver, set a new one, redeploy |

A changed variable takes effect only with a new deployment, and older deployments keep the old values. Delete the deployments that still hold a leaked secret, and do not roll back past the change.

**Rotating the master key.** This is disruptive, because everything is derived from one key. There is no gradual path yet, and the whole sequence has not been rehearsed: try it on a preview deployment with its own database branch before you need it.

1. Store the old key offline. Without it, fields encrypted so far can never be read again.
2. If the connector is healthy and you can afford a few minutes, let the queue drain first (`POST /api/jobs/worker`). Queued jobs become unreadable afterwards and end up as dead letters.
3. Set the new value in Vercel and redeploy. The build gives the runtime roles new passwords. Running instances of the old deployment lose access at that moment, so expect a short outage.
4. End old database sessions, which survive a password change. Run this once for each of `lt_app`, `lt_ingest`, `lt_fairlending` and `lt_ops`; the owner is refused without `SET ROLE`:

   ```sql
   SET ROLE lt_app;
   SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE usename = current_user AND datname = current_database() AND pid <> pg_backend_pid();
   RESET ROLE;
   ```

5. Every institution with a checkpoint now raises "Ledger verification failed" about the checkpoint signature. That is expected. Confirm that the chain itself verifies, then run `node scripts/ops-checkpoint.mjs <institution> "master key rotated"` with the new key.
   The rolling verification of older events also starts again from the first one, and a SIEM that reads the log export needs a new starting point ([LOG-FORMAT.md](LOG-FORMAT.md)).
6. Know what does not come back: notes, summaries and queued loan references written under the old key are unreadable without it, and the same loan gets a **different pseudonym** from now on. Notes in access reviews are encrypted fields too. Sign-in history can no longer be matched, so the location and hour checks start learning again. Record the rotation time, so that a later investigation can connect the two.

**Evidence to keep.** Where the secret was exposed and since when, audit records, Vercel request logs (kept only briefly on smaller plans: export them first), Neon connection logs.

**What to tell people.** The institution whose key it was: today, with the time of exposure, the time of revocation and what the audit trail shows. For the master key or database credentials: every institution, and counsel before you write.

**How to close.** The old secret is confirmed dead by trying it. Every ledger verifies. You know how it leaked and have closed that route.

## 5. Suspicious sign-ins, or one institution seeing another's data

**How it shows up.** A customer reports seeing something that is not theirs, a user reports a sign-in they did not make, an alert reports a sign-in from a new location, at an unusual hour or a burst of refusals, or audit records show someone acting outside their institution. Take one credible report as enough. Nothing alerts on cross-institution exposure by itself, and wrong passwords or failed MFA show only in the identity provider's log. The rules are in [ACCESS-REVIEWS.md](ACCESS-REVIEWS.md).

**First 15 minutes: possible cross-institution exposure**

1. Take the affected feature offline before you look for the bug. The database keeps institutions apart by itself, so an exposure means a wrong tenant was set, a cache mixed answers, or an export went to the wrong person.
   - If a deployment caused it, roll back in Vercel.
   - If you cannot tell, pause the project in Vercel. An outage is better than continued exposure.
   - For the demo pages only: remove `LT_DEMO_MODE` and redeploy.
2. Ask the person who reported it for the time, the page address and a screenshot. Ask them not to share it further. Thank them.
3. Test the database's own separation: this must return 0.

   ```sql
   BEGIN;
   SET LOCAL ROLE lt_app;
   SELECT set_config('lt.tenant_id', 'crfcu', true);
   SELECT count(*) FROM lt.ledger_events WHERE tenant_id <> 'crfcu';
   ROLLBACK;
   ```

   If it returns anything else, keep the project paused and treat it as the most serious incident in this document.

**First 15 minutes: suspicious sign-in**

1. For one account, remove its access first and ask afterwards: Administration → Access reviews → request administrator access → **Remove** next to the person. Their open sessions end at once, and LendTrace refuses new ones until someone restores access. You cannot do this to your own account; another reviewer has to.
2. Have the institution's administrator disable the account or reset its sessions and MFA **at the identity provider**. LendTrace cannot do that, and the provider is where a stolen password is still valid. For someone who signs in with a passkey there is no provider: remove their access in Administration, Access reviews, which stops their passkeys at once.
3. Call the person on a number you already have. Do not use contact details from the suspicious message or account. If the sign-in was theirs, restore access and mark the alert as reviewed, with a note.
4. List what the account did from its first unusual sign-in, not from the report: Sign-in activity, the admin audit trail, and the `signin` stream of the log export. The same network code on other accounts means the same address was used there.
5. For a burst across the service, look at the reasons. Many different networks with `sign_in_expired` or `verification_failed` is probing: nobody got in, and the rate limits are holding. Many `not_assigned` is usually a wrong group setting at one institution.

Nobody left who can use the page? As the database owner, this ends every open session of an institution. It does not stop new sign-ins; for that, change the group map (`LT_OIDC_GROUP_MAP`) and redeploy.

   ```sql
   SELECT set_config('lt.tenant_id', 'crfcu', false);
   UPDATE lt.auth_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_admin'
    WHERE tenant_id = 'crfcu' AND revoked_at IS NULL;
   ```

**Evidence to keep.** Vercel request logs for the period, the audit and sign-in exports for **both** institutions, the deployment that was live, the screenshot, and the exact list of records shown.

**What to tell people.** Counsel first, then both institutions: the one whose data was shown and the one that saw it. Say what was exposed, to whom, from when to when, what you have done, and what you do not know yet. Never tell one institution the other's name without counsel's agreement.

**How to close.** You can state exactly which records were exposed and to whom. A test that fails on the old code and passes on the new one is in the test suite. The database self-test passes. Both institutions have a written summary.

## Telling customers and regulators

Institutions have their own reporting deadlines, and what you tell them can start their clock. Confirm all of this with counsel and in each contract; it is background, not legal advice.

- **Credit unions:** a federally insured credit union reports to the NCUA within 72 hours of reasonably believing that a reportable incident happened. For an incident at a third party, the clock can start when that third party notifies them ([12 CFR 748.1(c)](https://www.law.cornell.edu/cfr/text/12/748.1)).
- **Banks:** a bank has 36 hours after determining that a notification incident occurred. A bank service provider must tell each affected bank as soon as possible once it determines that an incident has disrupted, or is likely to disrupt, covered services for four hours or more ([OCC Bulletin 2021-55](https://occ.gov/news-issuances/bulletins/2021/bulletin-2021-55.html)).
- State breach laws and contracts can be stricter.

First message, to adapt:

> At [time, with time zone] we found [what, in one sentence]. It affects [what of yours]. We have [what you did]. We do not yet know [be specific]. The next update comes by [time], sooner if something changes. Reach me at [phone].

Write only what you know. Leave out guesses about the cause, words like "minor", and promises you cannot keep.

## After every incident

Within a week, write one page: timeline, cause, how it was noticed and how long that took, what worked, what changes and by when. Send it to the customers you told. If the alert came later than the harm, the first change is to the alert.

## Practising

`node scripts/ops-drill.mjs` runs against a database on your own machine and refuses any other. It alters a ledger record, fails connector jobs, misses a job and breaks a checkpoint, and checks that a local receiver gets each alert once and then the recovery. Add `--show` to read the messages.

Twice a year, pick one incident above and walk through it on a Neon branch with a clock running. Correct this document where it was wrong.
