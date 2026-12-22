# Tamper evidence: timestamps, write-once copies and offline checks

**Status on 2026-12-22:** built and tested against local stand-ins. No real timestamp authority and no AWS account has been used yet. Both parts are off until you set their variables. LendTrace is a prototype with synthetic data, and nothing here is a certification or legal advice.

---

## 1. The idea in one minute

Each ledger event contains the hash of the one before it. Change an old event and every later hash stops matching. That alone has two weak spots: someone who controls the database could rebuild the whole chain, or cut off its newest events. So LendTrace puts proof where the database owner cannot reach it.

| Step | What it is | Where it lives |
|---|---|---|
| **Signed checkpoint** | After every write: the ledger's last hash, signed with a key that is not in the database | Database |
| **Timestamp** | An outside authority signs that hash together with the time ([RFC 3161](https://www.rfc-editor.org/rfc/rfc3161)). It receives only a hash, never data | Database and archive |
| **Write-once copy** | Each checkpoint and timestamp, stored in a bucket where it cannot be changed or deleted for a set period | Your AWS account |
| **Comparison** | The ledger is compared with the list of checkpoints in the bucket | An alert if they differ |
| **Evidence package** | The ledger as plain files that an examiner can check with `openssl` | Wherever you send it |

All of this runs after the response has been sent, so it adds nothing to a caller's wait.

---

## 2. What it proves, and what it does not

**It proves**

- The events in a package are exactly those that existed at the time in the timestamp. One changed character is found.
- No event is missing between the first and last one in the package.
- If events are removed from the database later, the bucket still shows how far the ledger had reached.

**It does not prove**

- **That an event was true.** Wrong data recorded on time is still wrong data.
- **That everything was recorded.** An event that was never sent leaves no trace here.
- **Who recorded it.** That depends on API keys and sign-in.
- **Anything about the demo dataset** (the ~31,000 events on the Ledger page). That is a separate, generated ledger. This page is about the server ledger under Integrations.
- **That the authority's certificate was never revoked.** Revocation is not checked.

### What each check detects, and the window that remains

This is the one description of the checks; the other documents point here. "Owner" means someone with the database owner's credentials. The application's own database roles cannot change or delete a ledger row at all.

| Check | When it runs | What it reads | Detects | Window that remains |
|---|---|---|---|---|
| **After every write** (also the connector page, and `mode=incremental` in the API) | Seconds after a write, in the background | Every event after the newest good checkpoint; the 500 newest checkpoints, and any beyond the end of the ledger | An edited, missing or relabelled event among the new ones. Events cut off or rewritten while a checkpoint for them still exists | An older event whose content was edited while its stored hash was left alone. Newest events removed **together with** their checkpoints |
| **Comparison with the bucket** | After writes and page visits, at most every 10 minutes; and daily | The ledger's stored hash at every archived checkpoint: the newest 1,000, daily 20,000 | Events removed from the end, even with every trace in the database. A chain rewritten consistently, even by someone who also holds the signing key | Events not copied yet: normally seconds after a write (not measured with AWS yet), longer during an outage. **With the bucket switched off, all of this row** |
| **Rolling full pass** | Daily, as long as there is time; continues the next day | Every event and every checkpoint, in order | Any edited, missing or relabelled event, however old, and any checkpoint that no longer fits | Up to one pass. Normally a day: a ledger of 400,000 events with 100,000 checkpoints took 13 to 17 seconds on a small test machine, and the job has about 30 for all institutions together. Larger ones take several days. An alert opens after 14 |
| **Full check on request** (`GET /v1/chain/verification`) | When asked | Every event and every checkpoint | The same as the rolling pass, now | A consistent rewrite whose checkpoints were deleted: only the bucket shows that. No answer if it takes over 40 seconds |
| **Offline check of a package** | When an examiner runs it | Every event in the package, and the timestamp | Any change since the time in the timestamp, without trusting LendTrace | Events after that timestamp: up to 15 minutes while there are writes |

**How they fit together.** Each check covers what another cannot see. The full pass proves that the content matches the hashes, and the bucket proves that the hashes are the original ones. An archived checkpoint at event 500 therefore fixes all 500 events, so older copies that were missed do not have to be made up.

**What none of them detects**

- An owner who changes an event **and** recomputes its hash before it is signed and copied, within seconds of the write.
- With the bucket switched off: an owner who removes or rewrites events and also deletes every later checkpoint. Timestamps do not reveal this, because they are stored in the same database. A package exported earlier does.
- A change to the time an event was recorded, for events stored before migration 016. Later events have a hash (version 2) that covers it.

**After a failure** an alert opens and stays open until a full or daily check passes. Opening the connector page never closes it. A check that found a failure signs nothing. The check after each write does not look at old events, though, so it keeps signing new ones while an older failure is open; that does not hide the older failure, because every full pass meets it again. A failed checkpoint stays failed until the owner reviews it ([RUNBOOK.md](RUNBOOK.md), incident 1).

If the bucket or network is down, the copy is retried at the next write, at the check that ordinary traffic triggers every five minutes, and daily. An alert opens after 60 minutes.

**Someone who controls the running application** (its code and keys) can stop it from recording. They cannot change what is already locked. **Someone who controls the AWS account** cannot delete copies in compliance mode either, except by [closing the whole account](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html). Use a separate AWS account that nobody uses for daily work.

---

## 3. For an examiner: check a package

You need the package, `openssl` (tested with 3.0; use 1.1.1 or newer, because the LibreSSL in macOS cannot check a timestamp whose certificate has expired since) and a terminal: macOS, Linux, or Git Bash on Windows. No LendTrace software and no network.

```bash
tar -xzf lendtrace-evidence-<institution>-<number>.tar.gz
sh verify-evidence.sh lendtrace-evidence-<institution>-<number> --root <root-certificate>.pem
```

1. **Get `verify-evidence.sh` separately**, from the LendTrace site (`/verify-evidence.sh`) or repository. There is a copy in the package, but someone who alters a package can alter that too. It is about 130 lines; read it.
2. **Get the authority's root certificate yourself.** For DigiCert it is "DigiCert Trusted Root G4", listed on [DigiCert's timestamp page](https://knowledge.digicert.com/general-information/rfc3161-compliant-time-stamp-authority-server). Its SHA-256 fingerprint is `55:2F:7B:DC:F1:A7:AF:9E:6C:E6:72:01:7F:4F:12:AB:F7:72:40:C7:8E:76:1A:C2:03:D1:D9:D2:0A:C8:99:88`. Without `--root`, the script uses the copy in the package, but accepts it only if it is this DigiCert certificate. Anybody can make a certificate and sign any date with it.

| Result | Exit code | Meaning |
|---|---|---|
| "these events existed, exactly as shown, at ..." | 0 | Everything matches |
| "internally consistent, with no outside proof ..." | 2 | The chain is intact but has no timestamp, so it could have been rebuilt before export |
| "internally consistent, with no trusted proof ..." | 2 | The timestamp comes from an authority the script does not know. Run it again with `--root` |
| "does NOT verify" | 1 | Something was changed. The line above says what |

The check covers `events.txt`, `checkpoint.txt` and `timestamp.tsr`. **`README.txt` and `manifest.json` are descriptions and are not covered**: take dates and counts from the script's output.

To check the timestamp without the script: `openssl ts -verify -data checkpoint.txt -in timestamp.tsr -CAfile <root-certificate>.pem`

**Two kinds of line.** A line in `events.txt` that starts with `[2,` also contains the time the event was recorded. Older lines do not, and the script says up to which event that is.

**If a package has more than about 3.5 MB of events**, it holds the newest ones and says where it starts. Free-text summaries stay encrypted in a package.

**To export one:** Integrations → Encompass connector (server) → **Evidence package**. It holds every event exactly as it was hashed, including what people wrote in recorded actions, so it needs a role that may read all of that: compliance or audit. Or use a `system_admin` key. Every export is written to the audit trail.

```bash
curl -OJ -H "authorization: Bearer <api-key>" "https://<site>/api/ops?op=evidence-package"
# Store the same package write-once as well:
curl -X POST -H "authorization: Bearer <api-key>" -H "content-type: application/json" \
  -d '{"action":"archive_evidence_package"}' https://<site>/api/ops
```

Only this package is archived. The PDF reports are made in the browser and are not stored on the server, so they are not archived.

---

## 4. For the owner: switch it on

### Timestamps (no account needed)

1. In Vercel, add `LT_TSA_URL` with the value `http://timestamp.digicert.com`, for **Preview** first, and redeploy.
2. Open `/api/selftest` on that preview. "A timestamp from the configured authority verifies" must pass and name DigiCert. "NOT TESTED" means the variable did not arrive. This is the first real call ever made, so treat a failure as a finding about this code.
3. Add it for **Production** and redeploy.

DigiCert publishes this address with [http only](https://knowledge.digicert.com/general-information/rfc3161-compliant-time-stamp-authority-server). That is safe for this purpose: the answer is signed and tied to a random number sent with the request, so a forged or old answer is refused. The published page states no usage limits, and also no promise of service. For customers, get a contract with an authority. Any other authority needs its root certificate added in `server/evidence/tsa.js`.

### Write-once storage (AWS)

**Read this first.** In compliance mode, [nobody can delete a copy or shorten its period](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html), not even you or AWS support. A mistake stays, and is billed, until the period ends. Start with `LT_EVIDENCE_RETENTION_DAYS=1` and raise it when everything works.

1. **Account.** Create an AWS account used only for this. Turn on MFA for the root user, and create a budget alert.
2. **Bucket.** S3 → **Create bucket**. Name: `lendtrace-evidence-<something unique>`, using lowercase letters, digits and hyphens, no dots. Keep **Block all public access** on. **Bucket Versioning: Enable**. Under **Advanced settings**, [**Object Lock: Enable**](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock-configure.html). Do not set a default retention; LendTrace sets it on each copy.
3. **Cap the period**, so that a stolen key cannot lock junk for decades. Bucket → **Permissions** → **Bucket policy** (from [AWS's own example](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock-managing.html)):

   ```json
   { "Version": "2012-10-17", "Statement": [{
     "Sid": "LimitRetention", "Effect": "Deny", "Principal": "*", "Action": "s3:PutObjectRetention",
     "Resource": "arn:aws:s3:::<bucket>/*",
     "Condition": { "NumericGreaterThan": { "s3:object-lock-remaining-retention-days": "761" } } }] }
   ```

4. **Key with the least access.** IAM → **Users** → **Create user** `lendtrace-evidence`, without console access. Add this inline policy, then create an access key for it:

   ```json
   { "Version": "2012-10-17", "Statement": [
     { "Sid": "AddEvidence", "Effect": "Allow", "Action": ["s3:PutObject", "s3:PutObjectRetention"], "Resource": "arn:aws:s3:::<bucket>/*" },
     { "Sid": "CompareCheckpoints", "Effect": "Allow", "Action": "s3:ListBucketVersions", "Resource": "arn:aws:s3:::<bucket>" } ] }
   ```

   It can add copies and list their names. It cannot read, delete or replace a copy, or shorten its period.
5. **Vercel variables.** Mark the last two as Secret.

   | Variable | Value |
   |---|---|
   | `LT_EVIDENCE_BUCKET` | The bucket's name |
   | `LT_EVIDENCE_REGION` | For example `us-east-1` |
   | `LT_EVIDENCE_RETENTION_DAYS` | `1` while testing. If unset: 760, the period in the AWS blueprint. The institution decides the real one |
   | `LT_EVIDENCE_LOCK_MODE` | Leave unset for `COMPLIANCE`. `GOVERNANCE` lets a specially permitted AWS user remove copies |
   | `LT_EVIDENCE_ACCESS_KEY_ID` | From step 4. Not needed in an Amazon ECS container that has a role |
   | `LT_EVIDENCE_SECRET_ACCESS_KEY` | From step 4 |

6. **Test on a preview.** `/api/selftest` must pass "the bucket locks an object, refuses to replace it and can be listed" with no "NOT TESTED".
7. **Production only from then on.** Remove the variables from Preview: preview databases come and go, and each would leave locked copies behind.
8. After the next event, Integrations → Encompass connector shows "Stored" beside the checkpoint. In S3, open the object, choose **Properties** and confirm the retention mode and date. The app cannot read those back itself.

In demo mode, a visitor's test notification creates a ledger event, and so one or two small locked files (a checkpoint, sometimes a timestamp), under 10 KB together. Rate limits apply.

### With the AWS blueprint

`infra/aws` creates this bucket, its policy and the permissions, so skip the steps above. The containers get no access key: they use the temporary credentials of their own role. To switch it on, set `evidence_copies = true` for the environment ([INFRASTRUCTURE.md](INFRASTRUCTURE.md)). Not covered there: `LT_TSA_URL`. DigiCert's address needs outbound port 80, and the containers may only open connections to port 443.

---

## 5. When an alert opens

| Alert | Meaning | Do |
|---|---|---|
| **Ledger differs from the archived copy** (critical) | The bucket has a checkpoint that the ledger no longer contains, or a stored copy is hidden or missing | [RUNBOOK.md](RUNBOOK.md), incident 1 |
| **Evidence copies are behind** (warning) | Something has waited for more than 60 minutes, or the newest checkpoint has had no timestamp for 26 hours | Check the settings and the provider. Nothing is lost; the copies catch up by themselves |

After a **database restore**, the first alert is expected: the bucket remembers events the restored ledger does not have. Locked copies never go away, so record the reason:

```bash
node scripts/evidence-explain.mjs <institution> "Restored on <date> after <incident>"            # lists the differences
node scripts/evidence-explain.mjs <institution> "Restored on <date> after <incident>" --record   # records them, for good
```

The connector page then shows how many differences were explained. A database owner could misuse this to hide a deletion, which is why the count is always visible and the locked copies stay.

---

## 6. How it is built

| Choice | Why |
|---|---|
| `pkijs` 4.0.1 with `asn1js` 4.1.0, for timestamps | Maintained, BSD-licensed, and it verifies signed messages and certificate chains. The smaller `@peculiar/asn1-tsp` only parses, so the verification would have been ours to write |
| Extra checks around it | `pkijs` leaves out some of what RFC 3161 requires. The code also checks the nonce, the time, the timestamping-only key usage, the signing-certificate attribute and the algorithms, and checks the chain a second time with Node's own crypto |
| Root certificate compiled in | No setting can change whom the app trusts |
| `aws4fetch` 1.0.20, for signing S3 requests | Small and without dependencies. The AWS SDK would bring many packages for two kinds of request |
| Container credentials read directly (`server/evidence/credentials.js`) | One request to the [fixed address Amazon ECS provides](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/security-iam-roles.html). The host is compiled in, answers are kept in memory only, and it is never used on Vercel |
| One module signs and checks checkpoints (`server/ledger.js`, `server/checkpoints.js`) | The write path, the daily job, the page and the API cannot disagree about what "verified" means |
| Upload only if the name is free | [S3 refuses a second write](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) to the same name |
| Sequence number and hash in the file name | The comparison needs only a list of names, so the app never needs permission to read copies |
| Listing includes hidden files | A [delete marker](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock-managing.html) can hide a locked file from an ordinary list |

**Tested:** wrong hash, wrong or missing nonce, old answer, expired certificate, unknown root, certificate for another purpose, altered bytes, oversized and refused answers; locking, overwriting, outages and missing permissions; deletion and rewriting of the newest events with every trace in the database; and alterations of the covered files in a package. The timestamp authority was made with `openssl ts`. The S3 stand-in is our own; the same calls also passed once against the independent `moto` emulator. Temporary credentials were tested against a stand-in for the container address. **Not tested:** Amazon S3, Amazon ECS, DigiCert, the IAM policies above, and macOS's or Windows's own tools. The self-test names every outside service that it did not call.

**Limits:** copies that the database notes as stored but the bucket does not list raise the same alert and are stored again; this also happens once after changing buckets. A difference found by the daily comparison stays open until a full comparison passes.
