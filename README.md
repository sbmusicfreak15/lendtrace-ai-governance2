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

That evidence is usually scattered across the LOS, the model vendor, employee notes, policy binders and vendor files. Existing lending and consumer-protection law (ECOA/Regulation B, FCRA, the Fair Housing Act, GLBA, HMDA where applicable, state law, supervisory guidance) applies **whether or not AI is involved**. LendTrace helps an institution *evidence* how it meets its obligations; it does not change them.

The platform answers six questions:
1. Where is AI being used? 2. How is AI influencing decisions? 3. Are decisions consistent with institutional policy? 4. When, why and how do humans intervene? 5. Are there potentially discriminatory or concerning patterns? 6. Can historical decisions be reconstructed from preserved evidence?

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
| **Fair Lending Intelligence** | Cohort comparisons (approval, denial, counteroffer, override, exception, APR, processing time, documents) at AI and final stages; n, rates, pp differences, ratios, p-values, small-sample and missing-data indicators; configurable thresholds; Mantel–Haenszel-style **controlled comparisons**; quarterly trends; divergent-pair comparative analysis; decline-reason distribution; five documented scenarios |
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

- **Server-side, from Postgres:** the synthetic dataset (applications, decisions, AI events, alerts, complaints, incidents, reference data) is seeded into Postgres and read through `/api/data`. The read-only pages (Overview, Loan Decision Explorer and application detail, AI Activity Ledger, Human Oversight, Fair Lending, Adverse Action, Model Risk) are computed on the server with the same analytics and reconstruction code.
- **In the browser, over database records:** workflows and actions (reviews, corrections, findings, incidents, policy and vendor changes, imports, simulator), PDF/CSV generation, permissions in the action layer. Actions are journaled in the browser and replayed over the records loaded from Postgres; server-computed pages do not include them yet.
- **Functional server-side (stateless):** `/api/health`, `/api/schema`, `/api/ingest` (schema validation, role enforcement, hashing).
- **Simulated:** all external integrations and complaint sources; repayment outcomes; vendor documents; DLP feed.
- **Planned:** real authentication/SSO, multi-user database, WORM storage and external hash anchoring, production connectors.

## Technology stack

- **TypeScript** + **React 19**, bundled with **esbuild** (static SPA, hash routing)
- Hand-built design system (CSS variables) and **custom SVG charts** (no charting dependency)
- **pdf-lib** for client-side PDF generation
- **Vercel** static hosting + **Node serverless functions** (`api/`)
- **Postgres on Neon** (via the Vercel integration) with **node-postgres** for the server-side ledger, connector queue and audit trail
- Domain layer is framework-free TypeScript, shared between the browser, Node tests and (schema) the API
- Server security code uses only `node:crypto` (HMAC, HKDF, AES-256-GCM); no hand-rolled cryptography

> The synthetic dataset lives in Postgres and is read through `/api/data`; the browser keeps only its action journal. The server layer (dataset API, Encompass connector) is described in [docs/SECURITY.md](docs/SECURITY.md) and [docs/ENCOMPASS.md](docs/ENCOMPASS.md).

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
- `src/data/store.ts` — state, **append-only action journal**, hash chain, verification, every mutation (`dispatch`) with permission checks.
- `src/data/analytics.ts` — dashboard, coverage, fairness statistics, comparables, overrides, adverse action, model risk, readiness.
- `src/data/reconstruct.ts` — decision reconstruction and evidence-grounded drafting.
- `src/data/reports.ts`, `src/data/pdf.ts` — reports and evidence packages.
- `src/data/permissions.ts` — role → permission matrix and route guards.
- `shared/eventSchema.js` — ingestion schema used by the importer **and** the API.
- `server/ops/`, `server/jobs/` — alerts, webhook delivery, status, log export, and the daily duties run by `api/jobs/[job].js` (add new daily work in `server/jobs/registry.js`).
- `api/*.js` — Vercel functions: authenticated ingest, Encompass webhook and mock sender, daily jobs, operations (status, alerts, log export), connector status / kill switch, health, preview self-test.
- `db/migrations/` + `scripts/migrate.mjs` — Postgres schema applied at build time (checksummed). `002_dataset.sql` adds the tenant-scoped dataset tables; `scripts/seed.mjs` seeds them.
- `api/data.js` + `server/dataset.js` — read-only dataset API (runs as `lt_app`; monitoring data only through `lt_fairlending`).
- `server/` — keys and encryption, database roles, auth, logging, and `server/encompass/` (signature verification, SSRF-allowlisted client, mock API, mapping, queue).
- `src/ui/**` — React UI (Integrations → *Encompass connector (server)* shows the live server ledger).

**Persistence model (prototype):** the base dataset is generated from a fixed seed **at build time** and stored in Postgres (`lt.ds_*` tables, one row set per tenant, RLS forced). The browser loads it through `/api/data`: the small collections first, so the app renders at once, then applications, decisions and the AI events in pages. Every user action is appended to a journal in the browser's `localStorage` and replayed over the database records (and hash-chained into the ledger). Actions persist **in one browser** until they move to the server; pages computed on the server say when this browser has actions they do not include.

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
| `LT_DEMO_MODE` | `on` enables demo conveniences (mock mode only), including the read-only dataset API `/api/data` |
| `LT_SELFTEST_ENABLED` | `true` enables `/api/selftest` on preview deployments only |
| `CRON_SECRET` (secret) | Lets Vercel Cron call the worker and reconciliation |
| `LT_ALERT_WEBHOOK_URL` (secret) | Optional. HTTPS address that receives operational alerts in Slack's format. Production only. Unset: alerts are recorded and shown in the app |
| `LT_ALERT_WEBHOOK_HOSTS`, `LT_ALERT_REMINDER_HOURS`, `LT_ALERT_ERROR_THRESHOLD` | Optional alert settings: exact host allowlist, reminder interval (24), server errors in 10 minutes that open an alert (10) |

Live-mode Encompass variables are listed in [docs/ENCOMPASS.md](docs/ENCOMPASS.md). No secrets are stored in the repository.

## Demo dataset

- Seed `LT-2026-<tenant>`; generated identically every time (deterministic) and stored in Postgres at build time.
- **Cascade Ridge FCU (synthetic):** 5,018 applications (Dec 2024 – Nov 2026), ~31,000 events, 15 AI systems, 11 model versions, 10 vendors, 25 employees, 5 branches, 5 products, 15 policy versions, ~970 overrides, 24 complaints, 29 alerts, 13 incidents, 10 applications awaiting review.
- **Harborline Community Bank (synthetic):** smaller second tenant to demonstrate isolation.
- **Monitoring data** is synthetic and abstractly labeled (Cohort A/B/C, age band, sex), assigned independently of credit characteristics within each branch. It is never an input to the simulated models or decision logic. Disparities arise only from documented process scenarios — never from assuming any group is less creditworthy.
- **Scenarios:** S1 model update (UnderwriteIQ v2.5 residence-stability feature) creates an AI-stage disparity · S2 one reviewer's overrides amplify a disparity · S3 Riverside reviewers reduce it · S4 apparent disparity explained by product mix after controls · S5 insufficient data (HELOC, 62+).
- **Curated cases:** LN-DEMO-1001 (well-documented denial) · 1002 (inappropriate override) · 1003 (post-model-update pattern) · 1004 (notice mismatch) · 1005/1005B (comparable pair, potential disparity) · 1006 (missing evidence + altered record) · 1007 (superseded policy).
- **Reset:** Administration → Data, retention & demo → Reset (system administrator role).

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
With a tenant API key, accepted events are appended to that tenant's hash-chained ledger in Postgres (`202` with sequence numbers and hashes). The tenant comes from the key. The response is `401` for a missing or invalid key, `403` for a wrong role or another tenant named in the body, `422` when every event is invalid, and `429` when rate limited. Keys are created by the database owner (`SELECT lt.create_api_key(...)`); only SHA-256 hashes are stored. In demo mode, the in-app buttons use a validate-only path that stores nothing. `GET /api/schema` returns the schema.

**Encompass (mock):** Integrations → *Encompass connector (server)* sends signed synthetic notifications through the real webhook verification path. The variants are valid, replay, tampered, wrong key, stale, unknown instance, missing evidence and a failing loan. The tab shows the resulting ledger events, gaps, queue state and audit decisions.

**CSV / JSON import:** Integrations → CSV / JSON import → *Load sample* → Validate → Import. Invalid rows are reported per field; duplicates are detected against the ledger.

## Testing

```bash
npm test          # 21 domain acceptance tests + 37 server tests (Node, no database needed)
npm run typecheck # strict type-check of the domain layer
```
The server tests cover webhook signatures (valid, tampered, wrong key, rotation), replay and stale events, unknown instances, kill switches, rate-limit responses, body limits, strict JSON, the SSRF allowlist, client timeouts and retry classification, field minimization, pseudonymization, AES-256-GCM, log redaction, API keys, mapping (including evidence gaps), the retry/dead-letter logic, and the dataset API's access rules (demo mode, tenant allowlist, demo-role page restrictions, monitoring data only where allowed) and seed plan (tenant-scoped inserts and deletes, lossless record split, deterministic digest).

Database behaviour is tested against a real Postgres branch by `GET /api/selftest` on a preview deployment (enabled only there). It checks role attributes and TLS, schema exposure, cross-tenant reads and writes under RLS, behaviour with no tenant, the append-only ledger (privileges and triggers), the chain verifier catching an edited row, checkpoint MACs, idempotency, monitoring-data restriction, retention with legal holds, API keys, the rate limiter, the kill switch, retry and dead-letter, the SSRF allowlist, and an end-to-end signed webhook through to ledger events visible to the app. For the dataset it checks forced RLS on every `lt.ds_*` table, that a tenant cannot read another tenant's rows (every table, joins and no-tenant included), that runtime roles cannot write and `lt_ingest` cannot read, that monitoring data is readable only by `lt_fairlending` within its tenant, that the stored digest matches the deterministic generator, and that the API path loads both tenants and its verification finds only the deliberately altered demo records.
The suite covers dataset scale/determinism, SHA-256 vectors, metric recomputation, required override justification, append-only corrections, tamper detection, policy-version association, fairness statistics and scenarios, comparables, adverse action review, complaint lifecycle guards, PDFs, incidents, simulator propagation, import validation/dedupe, permissions, missing evidence, journal replay, synthetic-data checks and tenant isolation. Browser end-to-end checks (19 workflows across roles, desktop and 390-px mobile) were run with Playwright during development; see the acceptance results in the project summary.

### Continuous integration
Every pull request and every push to `main` runs three GitHub Actions workflows:

| Workflow | Check name | What fails it |
|---|---|---|
| `ci.yml` | **Test and audit** | a failing test, a type error, a broken build, or an `npm audit` finding of high or critical severity |
| `codeql.yml` | **Analyze (javascript-typescript)**, **Analyze (actions)** | errors in the run; findings are listed under Security > Code scanning |
| `secret-scan.yml` | **Secret scan** | a credential-looking string in the pull request's history |

Dependabot (`.github/dependabot.yml`) opens weekly grouped updates for npm packages and GitHub Actions; with security updates turned on it also opens fixes as advisories appear. Dependencies install with `npm ci` from the committed `package-lock.json`.

**Branch protection (one-time setup by the repository owner).** In GitHub: Settings > Branches > Add branch ruleset (or "Add classic branch protection rule") for `main`, then turn on "Require a pull request before merging" and "Require status checks to pass", and add **Test and audit**, **Secret scan** and **Analyze (javascript-typescript)** as required checks. Also block force pushes and deletions.

**Dependabot alerts (one-time setup).** Settings > Code security: turn on "Dependabot alerts" and "Dependabot security updates". Secret scanning and push protection are already on.

## Security considerations

See **[docs/SECURITY.md](docs/SECURITY.md)** for the STRIDE threat model, each control and what remains.

Implemented:
- **Postgres row-level security** per tenant, and **least-privilege runtime roles**: the app never connects as the owner.
- **Append-only ledger** with hashes computed in the database, a verifier and MAC-signed checkpoints.
- **Data protection:** per-tenant **pseudonymization** and **AES-256-GCM** field encryption.
- **Access and input controls:** hashed, revocable **per-tenant API keys**, rate limits, strict input limits, redacting logs.
- **Encompass connector:** signed webhooks with replay protection, an SSRF allowlist, retry with dead-letter and reconciliation, and a kill switch.
- **Retention** with legal holds and an audited purge.
- **Operational monitoring:** alerts for failed ledger verification, dead letters, server errors and scheduled jobs, a public status page (`/#/status`) and a log export ([format](docs/LOG-FORMAT.md), [incident runbook](docs/RUNBOOK.md)). Scheduled checks run once a day on the current hosting plan.
- **From the browser app:** role-based permissions, protected-data segregation, security headers/CSP, synthetic data only.

Still required for commercial deployment:
- **Identity:** SSO (SAML/OIDC) with phishing-resistant MFA, and server-side authorization for every UI read.
- **Keys and evidence:** a managed KMS, WORM evidence storage and external anchoring.
- **Ingestion and runtime:** mTLS or allowlisting for partners, and removal of owner credentials from the runtime.
- **Assurance:** a penetration test and a SOC 2 program.
- **Legal and vendor:** privacy review of monitoring-data collection (Reg B §1002.5) with counsel, vendor risk management, and an ICE agreement.

Regulatory references used for illustrative rules (confirm applicability with qualified counsel): [Reg B §1002.9](https://www.consumerfinance.gov/rules-policy/regulations/1002/9/) · [§1002.12](https://www.consumerfinance.gov/rules-policy/regulations/1002/12/) · [§1002.5](https://www.consumerfinance.gov/rules-policy/regulations/1002/5/) · [§1002.13](https://www.consumerfinance.gov/rules-policy/regulations/1002/13/) · [NCUA AI resources](https://ncua.gov/regulation-supervision/regulatory-compliance-resources/super-intelligence-si).

## Known limitations

- User actions in the demo still persist per browser (localStorage journal) over the database records; server-computed pages do not include them until actions move to the server. The demo ledger (`lt.ds_ai_events`, hashed by the application) and the connector's ledger (`lt.ledger_events`, hashed in the database) are separate.
- No user sign-in: the dataset API trusts the demo role chosen in the UI (demo mode only), the UI's action checks run client-side, and machine APIs authenticate with API keys.
- Hash chains are tamper-evident, not immutable storage (no WORM or external anchoring yet).
- The Encompass connector has only been exercised against the mock API, and its field map is a placeholder until an institution confirms its fields.
- Statistics are descriptive/stratified with normal-approximation tests and no multiple-comparison adjustment; not regression-based disparate-impact analysis.
- Adverse action timing is a simplified configurable rule (counteroffers, incomplete applications and other provisions not modeled).
- Model performance uses simulated outcomes; sandbox uses stored vendor scores rather than real challenger models.
- The UI layer is type-checked during development with lightweight React shims; the domain layer is strictly type-checked.

## Roadmap

1. Move the browser app's actions onto the Postgres layer (the dataset and read-only pages are done), with server-side RBAC/ABAC and SSO.
2. Pilot the Encompass connector against a real instance. Add AUS and AI-vendor connectors (the signed-ingestion and reconciliation patterns exist).
3. WORM storage, external hash anchoring, retention/deletion workflows.
4. Regression-based fair lending analysis, BISG-free proxy policy review with counsel, pricing models.
5. Notice-reason mapping governance, HMDA module, examiner portal with expiring links.
6. Enterprise AI governance beyond lending (shadow-AI detection via authorized integrations).

---
LendTrace is a working name; trademark and domain availability are unverified.
