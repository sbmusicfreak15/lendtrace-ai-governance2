# LendTrace — AI governance, audit & fair lending oversight for lenders

> **Portfolio prototype.** All institutions, people, vendors and applicants are fictional. Integrations are simulated. Not legal advice, not a compliance certification, not production-secure.

LendTrace is an independent, vendor-neutral **system of record for AI-related lending activity** — a "flight recorder" that captures how AI influenced each credit decision, how people intervened, which policy version applied, and what evidence exists when a decision is challenged. It sits beside the loan origination system (LOS), automated underwriting systems and AI vendors rather than replacing them.

**Live demo:** https://lendtrace-ai-governance2.vercel.app  ·  **Guided demo:** open the site and click *Start the guided demo*.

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

- **Fully functional (in-browser, tested):** all analytics, workflows, permissions in the action layer, hash chain & verification, PDF/CSV generation, imports, simulator, persistence via action journal.
- **Functional server-side (stateless):** `/api/health`, `/api/schema`, `/api/ingest` (schema validation, role enforcement, hashing; no persistence).
- **Simulated:** all external integrations and complaint sources; repayment outcomes; vendor documents; DLP feed.
- **Planned:** real authentication/SSO, multi-user database, WORM storage and external hash anchoring, production connectors.

## Technology stack

- **TypeScript** + **React 19**, bundled with **esbuild** (static SPA, hash routing)
- Hand-built design system (CSS variables) and **custom SVG charts** (no charting dependency)
- **pdf-lib** for client-side PDF generation
- **Vercel** static hosting + **Node serverless functions** for the ingestion API
- Domain layer is framework-free TypeScript, shared between the browser, Node tests and (schema) the API

> Why not Next.js + Postgres? The build environment had no package-registry access and no provisioned database, so the stack uses only dependencies that could be built and tested end to end. The domain layer is isolated so it can move behind a Next.js/Postgres backend without rewriting business logic.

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
- `src/data/generate.ts` — deterministic synthetic dataset and scenarios.
- `src/data/store.ts` — state, **append-only action journal**, hash chain, verification, every mutation (`dispatch`) with permission checks.
- `src/data/analytics.ts` — dashboard, coverage, fairness statistics, comparables, overrides, adverse action, model risk, readiness.
- `src/data/reconstruct.ts` — decision reconstruction and evidence-grounded drafting.
- `src/data/reports.ts`, `src/data/pdf.ts` — reports and evidence packages.
- `src/data/permissions.ts` — role → permission matrix and route guards.
- `shared/eventSchema.js` — ingestion schema used by the importer **and** the API.
- `api/*.js` — Vercel functions.
- `src/ui/**` — React UI.

**Persistence model (prototype):** base data is regenerated from a fixed seed on load; every user action is appended to a journal in the browser's `localStorage` and replayed on load (and hash-chained into the ledger). This persists across sessions **in one browser**; it is not a shared or secure multi-user database, and the UI says so.

## Data model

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

None are required. See `.env.example` (only an optional `PORT` for the local server; other entries are reserved for a future production backend and are unused). No secrets are stored in the repository.

## Demo dataset

- Seed `LT-2026-<tenant>`; regenerated identically on every load (deterministic).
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
  -H "x-lendtrace-role: integration" -H "x-lendtrace-tenant: crfcu" \
  -d '{"events":[{"eventId":"LOS-90001","eventType":"final_decision","occurredAt":"2026-11-30T18:22:00Z","sourceSystem":"LOS","sourceRecordId":"FD-90001","actor":"EMP-101","actorRole":"underwriter","department":"Consumer Lending","loanId":"LN-DEMO-1001","finalDecision":"declined","reasonCodes":["R01"]}]}'
```
Returns `202` with per-event SHA-256 hashes, `403` for non-ingestion roles, `422` when every event is invalid. `GET /api/schema` returns the schema. The endpoint is stateless by design in the prototype.

**CSV / JSON import:** Integrations → CSV / JSON import → *Load sample* → Validate → Import. Invalid rows are reported per field; duplicates are detected against the ledger.

## Testing

```bash
npm test          # 21 domain acceptance tests (Node)
npm run typecheck # strict type-check of the domain layer
```
The suite covers dataset scale/determinism, SHA-256 vectors, metric recomputation, required override justification, append-only corrections, tamper detection, policy-version association, fairness statistics and scenarios, comparables, adverse action review, complaint lifecycle guards, PDFs, incidents, simulator propagation, import validation/dedupe, permissions, missing evidence, journal replay, synthetic-data checks and tenant isolation. Browser end-to-end checks (19 workflows across roles, desktop and 390-px mobile) were run with Playwright during development; see the acceptance results in the project summary.

## Security considerations

Implemented in the prototype: role-based permissions in the action layer (every state change), route guards, server-side role enforcement on the ingestion API, protected-data segregation from decision roles, append-only records, tamper-evident hashing, activity logging, security headers/CSP, synthetic data only.

Required for commercial deployment: SSO (SAML/OIDC) and MFA; server-side authorization on every read; tenant isolation (row-level security, per-tenant keys); encryption at rest with KMS; WORM evidence storage and external anchoring of chain heads; signed/mTLS ingestion with idempotency and rate limiting; configurable retention with authorized deletion and legal holds; backups and tested recovery; SOC 2 program; privacy review of monitoring-data collection (Reg B §1002.5) with counsel; vendor risk management; penetration testing.

Regulatory references used for illustrative rules (confirm applicability with qualified counsel): [Reg B §1002.9](https://www.consumerfinance.gov/rules-policy/regulations/1002/9/) · [§1002.12](https://www.consumerfinance.gov/rules-policy/regulations/1002/12/) · [§1002.5](https://www.consumerfinance.gov/rules-policy/regulations/1002/5/) · [§1002.13](https://www.consumerfinance.gov/rules-policy/regulations/1002/13/) · [NCUA AI resources](https://ncua.gov/regulation-supervision/regulatory-compliance-resources/super-intelligence-si).

## Known limitations

- Single-browser persistence (localStorage journal); no shared database or real authentication.
- UI permission checks run client-side (the action layer); only the ingestion API enforces server-side.
- Hash chain is application-level tamper evidence, not immutable storage.
- Statistics are descriptive/stratified with normal-approximation tests and no multiple-comparison adjustment; not regression-based disparate-impact analysis.
- Adverse action timing is a simplified configurable rule (counteroffers, incomplete applications and other provisions not modeled).
- Model performance uses simulated outcomes; sandbox uses stored vendor scores rather than real challenger models.
- The UI layer is type-checked during development with lightweight React shims; the domain layer is strictly type-checked.

## Roadmap

1. Next.js/Postgres backend with server-side RBAC/ABAC and tenant isolation; SSO.
2. Production connectors (LOS webhooks, AUS, AI vendor APIs) with signed ingestion and reconciliation.
3. WORM storage, external hash anchoring, retention/deletion workflows.
4. Regression-based fair lending analysis, BISG-free proxy policy review with counsel, pricing models.
5. Notice-reason mapping governance, HMDA module, examiner portal with expiring links.
6. Enterprise AI governance beyond lending (shadow-AI detection via authorized integrations).

---
LendTrace is a working name; trademark and domain availability are unverified.
