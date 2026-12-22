# LendTrace — AI governance, audit & fair lending oversight for lenders

> **Portfolio prototype.** All institutions, people, vendors and applicants are fictional. The Encompass connector runs against a mock of ICE's published API; other integrations are simulated. Not legal advice, not a compliance certification, not production-secure.

LendTrace is an independent, vendor-neutral **system of record for AI-related lending activity** — a "flight recorder" that captures how AI influenced each credit decision, how people intervened, which policy version applied, and what evidence exists when a decision is challenged. It sits beside the loan origination system (LOS), automated underwriting systems and AI vendors rather than replacing them.

**Live demo:** https://lendtrace-ai-governance2.vercel.app  ·  **Guided demo:** open the site and click *Start the guided demo*.  ·  **Server ledger and Encompass connector (mock):** Integrations → *Encompass connector (server)*.

![Overview](docs/screenshots/02-overview.png)

---

## Contents
1. [Business problem](#business-problem)
2. [Target customers](#target-customers)
3. [Implemented functionality](#implemented-functionality)
4. [Technology stack](#technology-stack)
5. [Architecture overview](#architecture-overview)
6. [Data model](#data-model)
7. [Local installation](#local-installation)
8. [Environment variables](#environment-variables)
9. [Demo dataset](#demo-dataset)
10. [Sample integration (API, CSV, JSON)](#sample-integration)
11. [Testing](#testing)
12. [Security considerations](#security-considerations)
13. [Known limitations](#known-limitations)
14. [Roadmap](#roadmap)

---

## Business problem

A borrower files a CFPB complaint years after a loan denial, alleging an automated underwriting system discriminated against them. The institution must establish whether AI was involved, which model and version ran, what it received and recommended (and why, where documented), whether a human reviewed or overrode it and why, which lending policy was in effect, whether similarly situated applicants were treated comparably, whether the adverse action notice reflected the real reasons — and whether the record is complete and unaltered.

That evidence is usually scattered across the LOS, the model vendor, employee notes, policy binders and vendor files. Existing lending and consumer-protection law (ECOA/Regulation B, FCRA, the Fair Housing Act, GLBA, HMDA where applicable, state law, supervisory guidance) applies **whether or not AI is involved**. The law on disparate impact changed in 2026; see [the methods note](docs/FAIR-LENDING-METHODS.md#1-what-to-know-first). LendTrace helps an institution *evidence* how it meets its obligations; it does not change them.

The platform answers six questions:
1. Where is AI being used? 2. How is AI influencing decisions? 3. Are decisions consistent with institutional policy? 4. When, why and how do humans intervene? 5. Do outcomes differ between groups in ways that need review? 6. Can historical decisions be reconstructed from preserved evidence?

It is designed to surface **mistakes and inconsistent treatment requiring remediation**, not merely to defend decisions.

## Target customers

Credit unions, community banks, independent mortgage lenders, consumer finance companies, fintech lenders and regional institutions. Primary users: chief compliance/risk officers, lending managers, underwriters, internal auditors, model risk managers, executives, IT administrators and vendor managers. Lending is the most developed module; the data model generalizes to enterprise AI governance.

## Implemented functionality

| Module | What works |
| --- | --- |
| **Landing page** | Problem, value proposition, launch-demo and guided-demo entry points |
| **Overview** | 14 KPIs and 8 interactive charts computed from records; filters (date range, branch, department, product, AI provider, model version); click-through to filtered records; alert triage; curated demo cases |
| **AI System Inventory** | 15 systems; approved/prohibited uses, owners, risk tier, oversight, data access, retention, validation history, vendor status; register → submit → approve/restrict/suspend workflow with history; reminders |
| **AI Activity Ledger** | ~31k events with all §7 fields; search/filter; CSV/JSON export; event drawer; append-only corrections; **SHA-256 hash chain + verification**; audit-coverage view (captured / late / attested / missing) |
| **Loan Decision Explorer** | 5,000+ applications across auto, personal, card, HELOC, mortgage; detail page with decision strip, expandable chronological timeline, **decision reconstruction** (facts vs. documented rationale vs. attested vs. missing vs. integrity concerns), factors, policy in effect, comparables + side-by-side, related cases; human review/override for pending applications; reconstruction PDF |
| **Human Oversight** | Overrides by direction, amount/rate changes, exceptions, upheld recommendations, missing reviews, insufficient documentation, beyond-authority; reviewer outlier detection vs. peer median; trends by branch/product/model; create investigation from a pattern |
| **Fair Lending Intelligence** | Cohort comparisons (approval, denial, counteroffer, override, exception, APR, processing time, documents) at AI and final stages; n, rates, pp differences, ratios, p-values, small-sample and missing-data indicators; configurable thresholds; stratified **controlled comparisons** with intervals and p-values; quarterly trends; divergent-pair comparative analysis; decline-reason distribution; five documented scenarios; **regression analysis** (approval, AI recommendation and note APR with credit controls, adjusted p-values, saved reproducible runs; [methods](docs/FAIR-LENDING-METHODS.md)) |
| **Adverse Action Review** | Missing / inconsistent / unsupported reasons, missing model codes, AI≠final, timing, delivery evidence; side-by-side decision evidence vs. notice; documented review + corrective action |
| **Policy Management** | 10 policies with version history, effective/superseded dates, rules, approvals; side-by-side compare; draft → submit → approve (segregation of duties) → publish; decisions stay linked to the historical version |
| **Model Risk & Performance** | Version table (distribution, overrides, PSI, AUC on simulated outcomes, missing records, latency); trends with deployment markers; before/after comparison; configurable indicators; **synthetic testing sandbox** |
| **Complaints & Investigations** (flagship) | Create complaints (simulated CFPB/NCUA/state/internal sources); 9-stage lifecycle with guards (legal hold, findings required, independent review); decision evidence, comparables, findings, corrective actions, notes; **evidence package PDF**; evidence-grounded **draft response** requiring approval by a second person |
| **Incidents & Remediation** | 11 incident types; create from alerts; detected → investigating → remediating → verification → closed with root cause, remediation, independent verification and history |
| **Vendor Management** | 10 vendors; documents with expiry; due diligence, assurance reports (vendor-provided, not certifications), security, BCP, renewals; reminders; record document receipt |
| **Reports & Examinations** | 12 report types as PDF and CSV respecting filters; examination-readiness score with transparent criteria; examination evidence room scoped to shared packages; report history |
| **Integrations** | Simulated connector health; **AI activity simulator** (10 scenarios that propagate to ledger, loans, dashboards and alerts); CSV/JSON import with schema validation, duplicate detection and row-level errors; documented ingestion API |
| **Administration** | Users & roles, permission matrix, activity log, monitoring thresholds, **integrity lab** (simulate out-of-band edit → detect), retention schedules & legal holds, demo reset, security posture table |
| **Cross-cutting** | 8 roles with enforced permissions; global search (`/`); notifications; institution (tenant) selector; date range; contextual help; 12-step guided demo; responsive layout |

### Fully functional vs. simulated

- **Server-side, from Postgres:** the synthetic dataset (applications, decisions, AI events, alerts, complaints, incidents, reference data) is seeded into Postgres and read through `/api/data`. Every page is computed on the server with the same analytics and reconstruction code.
- **Server-side actions:** reviews, corrections, findings, incidents, policy and vendor changes, imports and simulator runs are validated and authorized on the server, stored append-only in Postgres and included in every page. See [docs/ACTIONS.md](docs/ACTIONS.md).
- **PDFs:** reports and evidence packages are built on the server from its own records, in the background, and every download is recorded. The browser does not download the dataset.
- **Functional server-side:** `/api/health`, `/api/schema`, `/api/ingest` (schema validation, role enforcement; stores events in the Postgres ledger with a tenant API key, validates only without one in demo mode) and the versioned public API under `/v1` (ingestion, reads, chain verification, evidence packages, key rotation), described in [docs/API.md](docs/API.md).
- **Simulated:** all external integrations and complaint sources; repayment outcomes; vendor documents; DLP feed.
- **Sign-in and sessions:** server-side sessions with one-click demo personas; OpenID Connect sign-in for Okta, Entra ID and Auth0 is built and tested against a stand-in provider, and stays off until configured ([docs/AUTH.md](docs/AUTH.md)). The server takes the institution and role from the session and checks every view, report and action against the permission matrix.
- **Planned:** production connectors. Write-once storage and external timestamps are built but off by default ([docs/EVIDENCE.md](docs/EVIDENCE.md)).

## Technology stack

- **TypeScript** + **React 19**, bundled with **esbuild** (static SPA, hash routing)
- Hand-built design system (CSS variables) and **custom SVG charts** (no charting dependency)
- **pdf-lib** for client-side PDF generation
- **Vercel** static hosting + **Node serverless functions** (`api/`)
- **Postgres on Neon** (via the Vercel integration) with **node-postgres** for the server-side ledger, connector queue and audit trail
- Domain layer is framework-free TypeScript, shared between the browser, Node tests and (schema) the API
- Server security code uses only `node:crypto` (HMAC, HKDF, AES-256-GCM); no hand-rolled cryptography

> The synthetic dataset and all recorded actions live in Postgres. The server layer is described in [docs/SECURITY.md](docs/SECURITY.md), [docs/ACTIONS.md](docs/ACTIONS.md) and [docs/ENCOMPASS.md](docs/ENCOMPASS.md).

## Architecture overview

```
 Source systems (simulated)            LendTrace
 ┌─────────────────────┐      ┌──────────────────────────────────────────────────────┐
 │ LOS / AUS events     │──┐   │  Ingestion: /api/ingest • CSV/JSON import • simulator │
 │ AI vendor outputs    │──┼──▶│  → schema validation → dedupe → provenance tagging    │
 │ Staff reviews        │──┘   │  → append-only, SHA-256 hash-chained ledger           │
 │ DLP / identity feeds │      │  Domain layer: analytics • reconstruction • rules      │
 └─────────────────────┘      │  Case mgmt • policy versions • RBAC • reports (PDF/CSV)│
                               └──────────────────────────────────────────────────────┘
```

- `src/lib/core.ts` — seeded PRNG, synchronous SHA-256, canonical JSON, formatting, CSV.
- `src/data/generate.ts` — deterministic synthetic dataset and scenarios; `src/data/base.ts` builds the seeded base (hash chain, deliberately altered demo records, split into application/decision/monitoring records).
- `src/data/views.ts` — server-side page views and their access rules (bundled for the server by `scripts/build-server.mjs`).
- `src/data/store.ts` — the action engine: state, permission checks and `apply()`, the one place an action changes state. `src/data/actionSchema.ts` validates payloads.
- `api/actions.js` + `server/actions.js` + `004_actions.sql` — recording actions (role `lt_actions`).
- `src/data/analytics.ts` — dashboard, coverage, fairness statistics, comparables, overrides, adverse action, model risk, readiness.
- `src/data/reconstruct.ts` — decision reconstruction and evidence-grounded drafting.
- `src/data/reports.ts`, `src/data/pdf.ts` — reports and evidence packages.
- `src/data/permissions.ts` — role → permission matrix and route guards.
- `shared/eventSchema.js` — ingestion schema used by the importer **and** the API.
- `server/ops/`, `server/jobs/` — alerts, webhook delivery, status, log export, and the daily duties run by `api/jobs/[job].js` (add new daily work in `server/jobs/registry.js`).
- `api/*.js` — Vercel functions: authenticated ingest, Encompass webhook and mock sender, daily jobs, operations (status, alerts, log export), connector status / kill switch, health, user actions, preview self-test.
- `api/v1.js` + `server/publicApi.js` — the versioned public API. Contract in `shared/openapi.js`; reference page at `/#/docs/api`.
- `db/migrations/` + `scripts/migrate.mjs` — Postgres schema applied at build time (checksummed). `004_actions.sql` adds user actions; `019_analysis_workspace.sql` ties saved regression runs to a workspace position. `002_dataset.sql` adds the tenant-scoped dataset tables; `scripts/seed.mjs` seeds them.
- `api/data.js` + `server/dataset.js` — read-only dataset API (runs as `lt_app`; monitoring data only through `lt_fairlending`).
- `api/auth.js`, `server/session.js`, `server/oidc.js` — sign-in, sessions, permission checks, administrator access and its audit trail (role `lt_auth`); `src/data/scope.ts` cuts records down per role before they are sent.
- `server/documents/` — reports and evidence packages built after the request, with a queue in Postgres ([docs/BACKGROUND-DOCUMENTS.md](docs/BACKGROUND-DOCUMENTS.md)).
- `server/` — keys and encryption, database roles, auth, logging, and `server/encompass/` (signature verification, SSRF-allowlisted client, mock API, mapping, queue).
- `src/ui/**` — React UI (Integrations → *Encompass connector (server)* shows the live server ledger).

**Persistence model (prototype):** the base dataset is generated from a fixed seed **at build time** and stored in Postgres (`lt.ds_*` tables, one row set per tenant, RLS forced). Every user action is stored in `lt.actions` and hash-chained into `lt.ledger_events`; the server replays actions over the dataset for each page. The browser stores only display preferences. The shared demo workspace starts a new run every night without deleting anything.

**Dataset build:** `npm run build` runs `build-server` (bundles the domain code for Node), `migrate` (schema), `seed` (reseeds a tenant only when the generator version or content digest changed) and the UI build. Without `DATABASE_URL` the migrate and seed steps are skipped.

## Data model

Stored in Postgres as `lt.ds_applications` (application facts), `lt.ds_decisions` (AI recommendation, policy evaluation, human review, final decision), `lt.ds_monitoring` (restricted), `lt.ds_overrides`, `lt.ds_notices`, `lt.ds_ai_events` (with the demo hash chain), `lt.ds_alerts`, `lt.ds_complaints`, `lt.ds_incidents` and `lt.ds_reference` (AI systems, vendors, policy versions, integrations, thresholds and other reference data), each with a JSON copy of the full record.

Institution · User/Employee · Role/Permission · Vendor (+ documents) · AISystem · ModelVersion · Policy · PolicyVersion (rules) · LoanApplication (+ restricted MonitoringInfo) · LoanDecision (AI recommendation, policy checks, human review, override, exception, final) · AIEvent (ledger: hash, prevHash, provenance, coverage, related, corrects) · Override · AdverseActionNotice · AAReview · Alert/Finding · Complaint (stages, findings, corrective actions, notes, draft response, legal hold) · Incident (remediation, verification, history) · IntegrationSource · ImportBatch · ExamPackage · ActivityLog · JournalAction · Thresholds. See `src/data/types.ts`.

Relationships: each application links to its AI execution event, model version, policy version, human review/override, exception, final decision, notice, alerts, complaints and incidents; corrections link to the events they correct.

## Local installation

```bash
git clone https://github.com/sbmusicfreak15/lendtrace-ai-governance2.git
cd lendtrace-ai-governance2
npm install
npm run build      # bundles to dist/
npm run serve      # http://localhost:4173 (serves dist/ and /api/*)
# or: npm run dev  (unminified build + server)
```
Requires Node 20+.

## Environment variables

The app now reads its data from Postgres, so a local run needs `DATABASE_URL` (and `LT_MASTER_KEY`, `LT_DEMO_MODE=on`). On Vercel, no new variable is needed for the dataset. The server layer uses:

| Variable | Purpose |
|---|---|
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED` | Set by the Neon integration |
| `LT_MASTER_KEY` (secret) | Root key; HKDF derives field-encryption, pseudonym, checkpoint and database-role keys |
| `LT_ENCOMPASS_MODE` | `mock` (default) or `live` |
| `LT_ENCOMPASS_ENABLED` | Deployment-level connector switch |
| `LT_DEMO_MODE` | `on` enables one-click demo sign-in on the synthetic tenants and other demo conveniences (mock mode only) |
| `LT_OIDC_ISSUER`, `LT_OIDC_CLIENT_ID`, `LT_OIDC_CLIENT_SECRET` (secret), `LT_OIDC_GROUP_MAP`, `LT_PUBLIC_ORIGIN` | Single sign-on; off when unset. See [docs/AUTH.md](docs/AUTH.md) |
| `LT_SELFTEST_ENABLED` | `true` enables `/api/selftest` on preview deployments only |
| `LT_TSA_URL`; `LT_EVIDENCE_BUCKET`, `_REGION`, `_RETENTION_DAYS`, `_LOCK_MODE`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` (last one secret) | Optional: outside timestamps and write-once storage, see [docs/EVIDENCE.md](docs/EVIDENCE.md) |
| `CRON_SECRET` (secret) | Lets Vercel Cron call the worker and reconciliation |
| `LT_ALERT_WEBHOOK_URL` (secret) | Optional. HTTPS address that receives operational alerts in Slack's format. Production only. Unset: alerts are recorded and shown in the app |
| `LT_ALERT_WEBHOOK_HOSTS`, `LT_ALERT_REMINDER_HOURS`, `LT_ALERT_ERROR_THRESHOLD` | Optional alert settings: exact host allowlist, reminder interval (24), server errors in 10 minutes that open an alert (10) |

Live-mode Encompass variables are listed in [docs/ENCOMPASS.md](docs/ENCOMPASS.md); the MFA and passkey variables in [docs/MFA.md](docs/MFA.md). No secrets are stored in the repository.

## Demo dataset

- Seed `LT-2026-<tenant>`; generated identically every time (deterministic) and stored in Postgres at build time.
- **Cascade Ridge FCU (synthetic):** 5,018 applications (Dec 2024 – Nov 2026), ~31,000 events, 15 AI systems, 11 model versions, 10 vendors, 25 employees, 5 branches, 5 products, 15 policy versions, ~970 overrides, 24 complaints, 29 alerts, 13 incidents, 10 applications awaiting review.
- **Harborline Community Bank (synthetic):** smaller second tenant to demonstrate isolation.
- **Monitoring data** is synthetic and abstractly labeled (Cohort A/B/C, age band, sex), assigned independently of credit characteristics within each branch. It is never an input to the simulated models or decision logic. Disparities arise only from documented process scenarios — never from assuming any group is less creditworthy.
- **Scenarios:** S1 model update (UnderwriteIQ v2.5 residence-stability feature) creates an AI-stage disparity · S2 one reviewer's overrides amplify a disparity · S3 Riverside reviewers reduce it · S4 apparent disparity explained by product mix after controls · S5 insufficient data (HELOC, 62+).
- **Curated cases:** LN-DEMO-1001 (well-documented denial) · 1002 (inappropriate override) · 1003 (post-model-update pattern) · 1004 (notice mismatch) · 1005/1005B (comparable pair, potential disparity) · 1006 (missing evidence + altered record) · 1007 (superseded policy).
- **Reset:** automatic, every night. Recorded actions stay in the ledger and are no longer shown.

### Guided demo
Click **Start the guided demo** on the landing page (or *Guided demo* on the Overview). Twelve steps: dashboard → alert → analytics → affected application → historical AI output → override history → policy in effect → comparables → complaint → findings → corrective action → evidence package.

## Sample integration

**API** (deployed site):
```bash
curl -X POST https://<deployment>/api/ingest \
  -H "content-type: application/json" \
  -H "authorization: Bearer lt_<prefix>_<secret>" \
  -d '{"events":[{"eventId":"LOS-90001","eventType":"final_decision","occurredAt":"2026-11-30T18:22:00Z","sourceSystem":"LOS","sourceRecordId":"FD-90001","actor":"EMP-101","actorRole":"underwriter","department":"Consumer Lending","loanId":"LN-DEMO-1001","finalDecision":"declined","reasonCodes":["R01"]}]}'
```
With a tenant API key, accepted events are appended to that tenant's hash-chained ledger in Postgres (`202` with sequence numbers and hashes). The tenant comes from the key. The response is `401` for a missing or invalid key, `403` for a wrong role or another tenant named in the body, `422` when every event is invalid, and `429` when rate limited. Keys are created by a system administrator key through `POST /v1/keys`, or by the database owner (`SELECT lt.create_api_key(...)`); only SHA-256 hashes are stored. New integrations should use `POST /v1/events`: see [docs/API.md](docs/API.md). In demo mode, the in-app buttons use a validate-only path that stores nothing. `GET /api/schema` returns the schema.

**Encompass (mock):** Integrations → *Encompass connector (server)* sends signed synthetic notifications through the real webhook verification path. The variants are valid, replay, tampered, wrong key, stale, unknown instance, missing evidence and a failing loan. The tab shows the resulting ledger events, gaps, queue state and audit decisions.

**CSV / JSON import:** Integrations → CSV / JSON import → *Load sample* → Validate → Import. Invalid rows are reported per field; duplicates are detected against the ledger.

## Testing

```bash
npm test          # domain, server, action, sign-in and permission tests; those that need a local database or HTTP skip without DATABASE_URL
npm run typecheck # strict type-check of the domain layer
```
The server tests cover webhook signatures (valid, tampered, wrong key, rotation), replay and stale events, unknown instances, kill switches, rate-limit responses, body limits, strict JSON, the SSRF allowlist, client timeouts and retry classification, field minimization, pseudonymization, AES-256-GCM, log redaction, API keys, mapping (including evidence gaps), the retry/dead-letter logic, the dataset API's access rules, OpenID Connect sign-in against a stand-in provider (bad state, nonce, audience, expiry, signature, unmapped group, replay), sessions, CSRF, and every role against every view, report, action and route, and seed plan (tenant-scoped inserts and deletes, lossless record split, deterministic digest).

Database behaviour is tested against a real Postgres branch by `GET /api/selftest` on a preview deployment (enabled only there). It checks role attributes and TLS, schema exposure, cross-tenant reads and writes under RLS, behaviour with no tenant, the append-only ledger (privileges and triggers), the chain verifier catching an edited row, checkpoint MACs, idempotency, monitoring-data restriction, retention with legal holds, API keys, the rate limiter, the kill switch, retry and dead-letter, the SSRF allowlist, and an end-to-end signed webhook through to ledger events visible to the app. For the dataset it checks forced RLS on every `lt.ds_*` table, that a tenant cannot read another tenant's rows (every table, joins and no-tenant included), that runtime roles cannot write and `lt_ingest` cannot read, that monitoring data is readable only by `lt_fairlending` within its tenant, that the stored digest matches the deterministic generator, and that the API path loads both tenants and its verification finds only the deliberately altered demo records.
The suite covers dataset scale/determinism, SHA-256 vectors, metric recomputation, required override justification, append-only corrections, tamper detection, policy-version association, fairness statistics and scenarios, comparables, adverse action review, complaint lifecycle guards, PDFs, incidents, simulator propagation, import validation/dedupe, permissions, missing evidence, journal replay, synthetic-data checks and tenant isolation. Browser end-to-end checks (19 workflows across roles, desktop and 390-px mobile) were run with Playwright during development; see the acceptance results in the project summary.

**Performance:** `node scripts/perf-report.mjs` measures every API view and page for both institutions, cold and warm, in headless Chrome against a local database, and writes [docs/PERFORMANCE.md](docs/PERFORMANCE.md).

### Previews
Neon's free plan allows 10 database branches per project, and every Vercel preview deployment takes one. So only `main` and one shared preview branch deploy (`git.deploymentEnabled` in `vercel.json`); a push to any other branch runs the GitHub checks but creates no preview and no database branch.

1. **Test locally before pushing.** With `DATABASE_URL`, `DATABASE_URL_UNPOOLED` and `LT_MASTER_KEY` set for a local Postgres, run `npm test`, then `node scripts/selftest-local.mjs`. The second runs the same checks as `/api/selftest` on a preview.
2. **Use the shared preview branch.** Merge into `feature/server-dataset` when something has to be seen on Vercel. Everyone shares its database, so its migrations only move forward: put a schema change in a new file, never in one that has been deployed there.
3. **Changing the preview branch:** replace its name in `vercel.json`. Use the exact name, because Vercel deploys a branch when any matching rule is `true`. `tests/deploy.test.mjs` checks this.
4. **Delete old database branches in Neon.** In the Neon console, open Branches and delete the `preview/...` branches of Git branches that are no longer used. Keep the main branch and the shared preview's branch. Deleting a branch deletes its data; previews hold synthetic data only.

### Continuous integration
Every pull request and every push to `main` runs three GitHub Actions workflows:

| Workflow | Check name | What fails it |
|---|---|---|
| `ci.yml` | **Test and audit** | a failing test, a type error, a broken build, or an `npm audit` finding of high or critical severity |
| `codeql.yml` | **Analyze (javascript-typescript)**, **Analyze (actions)** | errors in the run; findings are listed under Security > Code scanning |
| `secret-scan.yml` | **Secret scan** | a credential-looking string in the pull request's history |

A fourth workflow, `terraform.yml`, checks the AWS blueprint when `infra/` changes. Do not make it a required check: it does not run on other pull requests.

Dependabot (`.github/dependabot.yml`) opens weekly grouped updates for npm packages and GitHub Actions; with security updates turned on it also opens fixes as advisories appear. Dependencies install with `npm ci` from the committed `package-lock.json`.

**Branch protection (one-time setup by the repository owner).** In GitHub: Settings > Branches > Add branch ruleset (or "Add classic branch protection rule") for `main`, then turn on "Require a pull request before merging" and "Require status checks to pass", and add **Test and audit**, **Secret scan** and **Analyze (javascript-typescript)** as required checks. Also block force pushes and deletions.

**Dependabot alerts (one-time setup).** Settings > Code security: turn on "Dependabot alerts" and "Dependabot security updates". Secret scanning and push protection are already on.

## Security considerations

See **[docs/SECURITY.md](docs/SECURITY.md)** for the STRIDE threat model, each control and what remains, and **[docs/MFA.md](docs/MFA.md)** for phishing-resistant sign-in (not yet tested with real devices or a real identity provider). [docs/INFRASTRUCTURE.md](docs/INFRASTRUCTURE.md) is a design for hosting LendTrace on AWS, as Terraform code; it has not been deployed. Backups, recovery steps and the restore drill are in **[docs/DR-PLAN.md](docs/DR-PLAN.md)** (tested locally; not yet run on Neon).

Implemented:
- **Postgres row-level security** per tenant, and **least-privilege runtime roles**: the app never connects as the owner.
- **Append-only ledger** with hashes computed in the database, a verifier and MAC-signed checkpoints.
- **Data protection:** per-tenant **pseudonymization** and **AES-256-GCM** field encryption.
- **Access and input controls:** hashed, revocable **per-tenant API keys**, rate limits, strict input limits, redacting logs.
- **Encompass connector:** signed webhooks with replay protection, an SSRF allowlist, retry with dead-letter and reconciliation, and a kill switch.
- **Retention** with legal holds and an audited purge.
- **Sign-in:** server-side sessions (15 minutes idle, 8 hours at most, revocable), server-side permission checks on every read, time-limited administrator access with an append-only audit trail.
- **Operational monitoring:** alerts for failed ledger verification, dead letters, server errors and scheduled jobs, a public status page (`/#/status`) and a log export ([format](docs/LOG-FORMAT.md), [incident runbook](docs/RUNBOOK.md)). Scheduled checks run once a day on the current hosting plan.
- **Sign-in monitoring and access reviews:** append-only sign-in records without IP addresses, alerts for bursts and unusual sign-ins, and a quarterly review of who has access, with immediate removal and CSV/PDF export ([details](docs/ACCESS-REVIEWS.md)).
- **Actions:** authorized, validated and recorded on the server; the browser never decides what is allowed.
- **In the app:** protected-data segregation, security headers/CSP, synthetic data only.

Still required for commercial deployment:
- **Identity:** testing SSO, phishing-resistant MFA and passkeys with a real provider and real devices, and a staff list with approval limits for SSO and passkey accounts.
- **Keys and evidence:** a managed KMS; write-once storage and external timestamps switched on and tested with the real services ([docs/EVIDENCE.md](docs/EVIDENCE.md)).
- **Ingestion and runtime:** mTLS or allowlisting for partners, and removal of owner credentials from the runtime.
- **Assurance:** a penetration test and a SOC 2 program.
- **Legal and vendor:** privacy review of monitoring-data collection (Reg B §1002.5) with counsel, vendor risk management, and an ICE agreement.

Regulatory references used for illustrative rules (confirm applicability with qualified counsel): [Reg B §1002.9](https://www.consumerfinance.gov/rules-policy/regulations/1002/9/) · [§1002.12](https://www.consumerfinance.gov/rules-policy/regulations/1002/12/) · [§1002.5](https://www.consumerfinance.gov/rules-policy/regulations/1002/5/) · [§1002.13](https://www.consumerfinance.gov/rules-policy/regulations/1002/13/) · [§1002.6](https://www.consumerfinance.gov/rules-policy/regulations/1002/6/) (amended July 21, 2026) · [NCUA AI resources](https://ncua.gov/regulation-supervision/regulatory-compliance-resources/super-intelligence-si).

## Known limitations

- The seeded demo ledger (`lt.ds_ai_events`, hashed by the application) and the ledger that holds connector events and user actions (`lt.ledger_events`, hashed in the database) are separate chains.
- Single sign-on has not been tested with a real identity provider, nor passkeys with real devices.
- People signed in with SSO or a passkey have no approval limit on record, so their reviews wait for a second approval that no such account can give yet ([docs/ACTIONS.md](docs/ACTIONS.md)).
- Hash chains are tamper-evident, not immutable storage. Write-once copies and outside timestamps exist only where the owner has switched them on, and so far only local stand-ins have been used.
- The Encompass connector has only been exercised against the mock API, and its field map is a placeholder until an institution confirms its fields.
- The cohort analysis is descriptive/stratified with normal-approximation tests and no multiple-comparison adjustment. The regression analysis adds controls and adjusts for multiple comparisons, but has not been reviewed by a statistician or counsel; see [docs/FAIR-LENDING-METHODS.md](docs/FAIR-LENDING-METHODS.md) for its limits.
- Adverse action timing has two checks: a configurable rule counted from the decision, and days from receipt of the application. [12 CFR 1002.9(a)(1)](https://www.consumerfinance.gov/rules-policy/regulations/1002/9/) counts from receipt of a *completed* application, a date the records do not hold, so the second check only marks files whose completion date needs looking up. Notices of incompleteness, acceptance of counteroffers within 90 days and approval notices are not checked.
- Overview counts of alerts, complaints, incidents and AI systems are institution-wide and labeled so; the page filters do not apply to them.
- Model performance uses simulated outcomes; sandbox uses stored vendor scores rather than real challenger models.
- The UI layer is type-checked during development with lightweight React shims; the domain layer is strictly type-checked.

## Roadmap

1. Test single sign-on with a real identity provider, and add a confirmation step for second approvers.
2. Pilot the Encompass connector against a real instance. Add AUS and AI-vendor connectors (the signed-ingestion and reconciliation patterns exist).
3. Write-once storage and outside timestamps in production; retention/deletion workflows.
4. Review of the fair-lending regression method by a statistician and counsel; proxy policy review with counsel.
5. Notice-reason mapping governance, HMDA module, examiner portal with expiring links.
6. Enterprise AI governance beyond lending (shadow-AI detection via authorized integrations).

---
LendTrace is a working name; trademark and domain availability are unverified.
