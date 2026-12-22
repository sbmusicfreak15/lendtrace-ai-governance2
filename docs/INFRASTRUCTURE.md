# Running LendTrace on AWS: a blueprint

**Status: a design, written as code. Nothing has been created on AWS and nothing has been spent.** LendTrace runs on Vercel and Neon today with synthetic data. This blueprint shows what a bank-grade home for it could look like, so an institution's reviewer can read it, question it and price it. Using it would not make LendTrace production-ready or compliant with anything: [SECURITY.md](SECURITY.md) section 6 lists what is still missing.

The Terraform code is in [`infra/aws/`](../infra/aws), and the container it runs is in [`infra/container/`](../infra/container).

## What it builds

```
 internet ─▶ web application firewall ─▶ load balancer (HTTPS)          public subnets
                                              │
                                              ▼
                                   LendTrace containers                 private subnets
                                   web site + API, scheduled jobs  ──▶  out through NAT to the Encompass API
                                              │
                                              ▼
                       Aurora PostgreSQL: writer, standby, analytics    subnets with no internet route
                       copy, continuous backups

 Alongside: encryption keys (KMS), secrets, write-once evidence bucket (S3 Object Lock), logs, audit trail, alarms
```

There are three copies of this: **dev**, **staging** and **production**. Each is meant for its own AWS account, so a mistake or a stolen credential in one cannot reach another. Terraform refuses to run if it is signed in to a different account from the one named in that environment's settings.

| | Dev | Staging | Production |
|---|---|---|---|
| Availability zones | 2 | 2 | 3 |
| Web containers | 1 | 1 to 2 | 2 to 6 |
| Database instances | 1, pauses when idle | writer and standby | writer, standby and analytics copy |
| Point-in-time recovery | 7 days | 7 days | 35 days, plus monthly snapshots for a year |
| Deletion protection | off | on | on |
| Data | synthetic, demo mode | synthetic, demo mode | none until SECURITY.md section 6 is done |

### Why containers

The app is a set of Node functions plus a static site. One container image on ECS Fargate runs both, without servers to patch. The alternative was Lambda, API Gateway, CloudFront and a second S3 bucket. The container won for three reasons:
- There is one thing to build, scan, release and roll back.
- The database connection pool stays open between requests.
- The site and the API share one address, so the existing content security policy and headers work unchanged.

The cost is that at least one container is always running, even with no traffic.

[`infra/container/server.mjs`](../infra/container/server.mjs) is the small server that makes this possible. It reads `vercel.json`, so the headers and rewrites are the same as on Vercel. It trusts only the caller address the load balancer adds, because the address headers the app reads on Vercel can be forged elsewhere, which would let a caller avoid the rate limits.

## What a bank's reviewer will ask

| Question | Answer in this design | File |
|---|---|---|
| Are environments separated? | One AWS account each, with an account check before every run | `environments/*` |
| Can the database be reached from the internet? | No. Its subnets have no internet route, and it accepts connections only from the app containers | `network.tf` |
| Is data encrypted, and who holds the keys? | Database, backups, secrets, logs and evidence use customer-managed KMS keys that AWS renews yearly. The database rejects unencrypted connections. The load balancer and access logs in S3 use Amazon-managed keys, because AWS cannot deliver load balancer logs any other way | `kms.tf`, `database.tf`, `logs.tf` |
| How are passwords handled? | AWS generates the database owner password and [replaces it every seven days by default](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/rds-secrets-manager.html). Only the migration task can read it. The running app never receives it, which closes a gap listed in SECURITY.md | `database.tf`, `iam.tf` |
| Who can do what? | One role per job. The running app's only AWS permissions are for the evidence bucket: add an object with a retention date, and list names. It cannot read evidence back, delete it or shorten its period | `iam.tf` |
| What stops common web attacks? | Firewall rules maintained by AWS for known exploits, SQL injection and bad addresses, plus a limit per caller | `alb.tf` |
| What if a data center fails? | Containers and database instances run in more than one zone. The standby database takes over automatically | `app.tf`, `database.tf` |
| Can you restore to a point in time? | Yes: any second in the last 35 days up to roughly the last 5 minutes, always into a new database | `database.tf` |
| Can evidence be altered or deleted? | Object Lock blocks both for the retention period, for everyone including AWS. See the warning below | `evidence.tf` |
| What is logged, and for how long? | App, database, firewall, network and AWS account activity, for 400 days | `logs.tf` |
| Who is told when something breaks? | Ten alarms go to one topic, including a ledger that fails verification and a verification job that has stopped running | `alarms.tf` |
| Do heavy reports slow the system? | Reports can use the analytics copy, which has its own address | `database.tf` |

## Decisions worth knowing

- **`LT_MASTER_KEY` does not rotate automatically.** Other keys are derived from it. Replacing it makes encrypted fields unreadable, breaks the link to existing pseudonyms and means old checkpoints can no longer be checked. Keep a copy offline, held by two people. A real rotation needs the KMS work listed in SECURITY.md.
- **The database log leaves out full statements.** The migration sets role passwords with `ALTER ROLE`, and statement logging would write them to the log. The `pgaudit` extension records schema changes instead, without the role commands.
- **Warning: evidence is locked in compliance mode.** [Nobody can delete a copy or shorten its period](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html), including the account owner and AWS, and storage is billed until the period ends. So production starts with `evidence_copies = false`. Confirm the retention period with counsel, then switch it on; the 760 days in the code is an illustration. Dev and staging have it on with one day. `terraform destroy` in dev therefore fails until the last copy is a day old. `evidence_lock_mode = "GOVERNANCE"` lets a permitted administrator lift the lock, in two recorded steps.
- **The app reaches the evidence bucket without an access key.** It uses the temporary credentials of its container role. Permission is limited to that bucket, and the bucket refuses retention dates beyond the configured period. What the copies prove is in [EVIDENCE.md](EVIDENCE.md).
- **Outside timestamps are off on AWS.** DigiCert's address needs outbound port 80, and the containers may only open connections to port 443.
- **The app does not use the analytics copy yet.** It is ready, but the code that would use it is not written.
- **HTTPS ends at the load balancer.** The last step to the container is unencrypted inside the private network. Some institutions require encryption there too; that means giving the container its own certificate.
- **The firewall counts instead of blocking in dev.** Watch the counts there with realistic requests before relying on blocking.
- **Production has demo mode off.** People can then sign in only with single sign-on, and this code does not set its variables yet ([AUTH.md](AUTH.md)). Until then the site opens but cannot load data.

## Launching it, step by step

You need: an AWS organization with three accounts, a domain name, and Terraform and Docker on your computer. Sign in with AWS IAM Identity Center rather than long-lived access keys. Start with dev, and go no further until it works.

1. **Set a budget alert** in each account (Billing > Budgets).
2. **Create the remote state storage** (next section).
3. **Request a certificate** for the host name in AWS Certificate Manager, in the same region, and wait until it is issued.
4. **Fill in the settings.** In `infra/aws/environments/dev`, copy `terraform.tfvars.example` to `terraform.tfvars`. Leave `app_count = 0` and set `image_tag` to the commit you will build.
5. **Create everything except running containers:**
   ```bash
   terraform init
   terraform plan -out=dev.tfplan   # read this before going on
   terraform apply dev.tfplan
   ```
   `terraform init` writes `.terraform.lock.hcl`. Commit that file: it pins the provider's checksums.
6. **Set the master key.** This generates it without showing it or leaving it in your shell history:
   ```bash
   openssl rand -base64 48 | tr -d '\n' | aws secretsmanager put-secret-value \
     --secret-id lendtrace-dev/lt-master-key --secret-string file:///dev/stdin
   ```
   Then store a copy offline.
7. **Build and push the image** from the repository root. `terraform output platform` shows the registry address.
   ```bash
   docker buildx build --platform linux/arm64 -f infra/container/Dockerfile -t <registry address>:<commit> --push .
   ```
8. **Run the database migration** with the `migration_command` from `terraform output platform`. Check its log says `Done`.
9. **Start the app.** Remove `app_count = 0` from `terraform.tfvars`, then plan and apply again.
10. **Point the host name** at `load_balancer_dns_name`, open the site, and check `/api/health` reports the database as reachable.
11. **Turn on schema-change logging.** Open AWS CloudShell inside the VPC (app subnets, app security group), connect as the owner and run `CREATE EXTENSION pgaudit;`.
12. **Confirm the alarm email** by clicking the link AWS sends. Then test one alarm with `aws cloudwatch set-alarm-state`.
13. **Rehearse a restore** before trusting the backups.

For later releases: build the image, change `image_tag` and apply, with the migration run first if there is a new one. If the new containers fail their health check, ECS returns to the previous version by itself. It does not undo a migration.

### Remote state

Terraform keeps a record of what it built, called state. It can contain sensitive values, and two people must not change it at once. By hand, in each account, create:
- a KMS key;
- an S3 bucket with versioning on, public access blocked, encrypted with that key, and readable only by the people who apply changes.

Then copy `backend.tf.example` to `backend.tf`, fill in the names and run `terraform init -migrate-state`. This is deliberately not automated, because Terraform cannot safely store its state in something it is still creating.

## Monthly cost estimate

**These are estimates, not quotes.** They were worked out on December 22, 2026 from public on-demand prices for the US East region, before tax, discounts and support plans. Use the AWS Pricing Calculator before committing.

| | Dev | Staging | Production |
|---|---|---|---|
| Database compute | $5 | $88 | $263 |
| Database storage and reads/writes | $1 | $1 | $3 |
| Containers | $14 | $15 | $30 |
| NAT gateways | $33 | $33 | $99 |
| Public IP addresses | $11 | $11 | $22 |
| Load balancer | $17 | $17 | $22 |
| Web application firewall | $10 | $10 | $11 |
| Encryption keys and secrets | $4 | $4 | $4 |
| Logs, metrics and alarms | $8 | $8 | $14 |
| S3, image storage, monthly snapshots (a guess, not priced) | $2 | $2 | $5 |
| **Total, rounded** | **about $105** | **about $190** | **about $475** |

All three together come to roughly **$770 a month**. The quickest saving is to remove dev with `terraform destroy` when nobody is using it. Dev alone is set up to allow that; it deletes dev's data and master key for good.

**Assumptions:** 730 hours a month; every production database instance at its minimum size of 1 unit all month, staging at 0.5; dev's database awake 40 hours; about 10 GB stored and 1 million requests in production; 10 GB of logs. If traffic keeps all three production database instances at 4 units instead of 1, production rises by about $790. A paid AWS support plan, a penetration test and a SOC 2 audit are not included.

**Prices used**

| Item | Price | Source |
|---|---|---|
| Aurora compute | $0.12 per capacity unit per hour | [Aurora pricing](https://aws.amazon.com/rds/aurora/pricing) |
| Aurora storage; reads/writes | $0.10 per GB per month; $0.20 per million | [Aurora pricing](https://aws.amazon.com/rds/aurora/pricing) |
| Fargate, ARM | about $0.0324 per vCPU-hour and $0.0036 per GB-hour | [Fargate pricing](https://aws.amazon.com/fargate/pricing/) |
| NAT gateway | $0.045 per hour plus $0.045 per GB (the page's example is US East, Ohio) | [VPC pricing](https://aws.amazon.com/vpc/pricing/) |
| Public IPv4 address | $0.005 per hour | [VPC pricing](https://aws.amazon.com/vpc/pricing/) |
| Load balancer | $0.0225 per hour plus $0.008 per capacity unit | [Elastic Load Balancing pricing](https://aws.amazon.com/elasticloadbalancing/pricing/) |
| Firewall | $5 per web ACL, $1 per rule, $0.60 per million requests | [WAF pricing](https://aws.amazon.com/waf/pricing) |
| KMS key; secret | $1 per month; $0.40 per month | [KMS](https://aws.amazon.com/kms/pricing/), [Secrets Manager](https://aws.amazon.com/secrets-manager/pricing/) |
| Logs; alarms; custom metrics | $0.50 per GB; $0.10 each; $0.30 each | [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/) |

All pages were last updated by AWS on December 16, 2026 and read December 21 to 22. Two changes are already known:
- **The firewall gets cheaper.** From February 1, 2027, [AWS drops the per-ACL and per-rule charges](https://aws.amazon.com/blogs/security/introducing-aws-waf-simplified-pricing/) and bills about $7.30 a month per protected resource plus the same request price. Production's firewall would be about $8.
- **Encryption keys get dearer.** Each of a key's first two yearly renewals [adds $1 a month](https://aws.amazon.com/kms/pricing/), so three keys rise from $3 to $9.

## What has and has not been checked

**Checked on December 22, 2026:**
- Every file parses with HashiCorp's own HCL parser and matches its formatter.
- Every argument, block and attribute reference was compared with the published schema of AWS provider 6.25.0, the exact version pinned in the code. There were no mismatches.
- The security scanner checkov 3.4.15 reports 0 failed checks. Each accepted exception has its reason written next to the resource (search for `checkov:skip`).
- The container's server, jobs and migration ran locally against PostgreSQL 16, including with a database owner that cannot bypass row-level security.

**Not checked:**
- **`terraform validate` has not run**, because the Terraform download is blocked where this was written. The `Terraform` GitHub Actions workflow runs it on the first pull request that touches `infra/`. Treat the code as unproven until that passes.
- **`terraform plan` and `apply` have never run.** Only a real account shows quota limits, name clashes and permission gaps.
- **The container image has not been built**, because Docker was not running here.
- The database settings, firewall rules and alarms have not been tried on AWS.

**Expect on Aurora:**
- The seeding script reloads the synthetic data on every run instead of skipping it, and one self-test check ("seeded content matches the deterministic generator") reports a failure even though the data is correct. Both read a table as the owner without naming a tenant, which works on Neon only because its owner can bypass row-level security.
- After dev's database has paused, the first request can fail. [Waking takes about 15 seconds](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html) and the app waits 8. Try again.

## Not covered, on purpose

- **A region-wide outage.** Everything is in one region. A second region roughly doubles the cost; the institution's recovery targets should decide it.
- **Copies of backups in another account.** An administrator of the production account could still harm them. This is the first thing to add before real data.
- **Security monitoring services:** GuardDuty, Security Hub, AWS Config and sending logs to a SIEM. These normally belong to the whole AWS organization.
- **Limiting outbound traffic by host name.** The app has its own allowlist for Encompass hosts. The network allows any HTTPS destination.
- **Automatic deployment.** Applying changes is a manual step by a person. A pipeline would need its own narrowly scoped role.
- **The live Encompass connector.** Its credentials are not wired in, and the blueprint fixes it in mock mode.
- **DNS, email, staff access to AWS and incident response.** These depend on the institution.
