# LendTrace — Internal PRD, Implementation Plan & Acceptance Test Plan

Status: working document for the portfolio prototype. Synthetic data only. Not legal advice.

## 1. Problem statement

Lenders are adding AI to underwriting, pricing, document review, fraud, collections, compliance research and member service. When a decision is challenged (for example, a CFPB complaint filed years after a denial), the evidence needed to reconstruct it is spread across the loan origination system, the model vendor, employee notes, policy binders and vendor files. Institutions struggle to show which model and version ran, what it recommended, whether a human reviewed or overrode it and why, which policy was in force, whether similar applicants were treated alike, and whether the adverse action notice matched the real reasons.

Existing law (ECOA / Regulation B, FCRA, Fair Housing Act, GLBA, HMDA where applicable, state law, supervisory guidance) applies whether or not AI is involved. LendTrace does not change any obligation; it helps an institution evidence how it meets them.

## 2. Product thesis

A vendor-independent "flight recorder" for AI in lending: an append-only, tamper-evident system of record that sits beside the LOS, AUS and AI vendors, links AI events to human actions and policy versions, surfaces review signals (never legal conclusions), and assembles investigation-ready evidence with explicit gaps.

Six questions the product must answer:

1. Where is AI being used? → AI System Inventory, Ledger, Integrations coverage.
2. How is AI influencing decisions? → Loan Decision Explorer, Overview, Model Risk.
3. Are decisions consistent with institutional policy? → Policy Management, policy evaluations per loan.
4. When, why and how do humans intervene? → Human Oversight.
5. Do outcomes differ between groups in ways that need review? → Fair Lending Intelligence, Adverse Action Review.
6. Can historical decisions be reconstructed from preserved evidence? → Decision reconstruction, evidence packages, integrity verification.

## 3. Users and primary jobs

| Role | Primary job in LendTrace |
| --- | --- |
| Chief compliance officer / compliance officer | Triage fairness and AA alerts, run complaint investigations, export evidence |
| Chief risk officer / risk manager | Model risk, AI inventory approvals, incidents |
| Lending manager | Exceptions, override oversight for their team |
| Underwriter | Record documented overrides (cannot alter AI records) |
| Internal auditor | Read-only historical review, integrity verification |
| Executive | Aggregate governance posture, board reporting (no borrower-level detail) |
| System administrator | Integrations, imports, users, demo reset |
| External examiner | Only explicitly shared examination evidence |

## 4. Architecture decision

Constraints discovered at build time: the build workspace has no package-registry access, so only locally available packages can be used and tested (React 19, esbuild, pdf-lib). No hosted database is provisioned for this project.

Decision:

- **Client**: React 19 + TypeScript, bundled with esbuild, hand-built design system (CSS variables), custom SVG charts, hash router.
- **Domain layer** (`src/data`): pure TypeScript, deterministic, framework-free; the same modules run in Node tests.
- **Persistence**: deterministic seeded base dataset (regenerated identically on every load) + an **append-only action journal** persisted in the browser (localStorage), replayed on load. Every user action becomes a linked, hash-chained ledger event. This is clearly labeled in the UI as single-browser demo persistence, not a multi-user database. *(Superseded: actions are now recorded on the server, see [ACTIONS.md](ACTIONS.md).)*
- **Server**: Vercel serverless functions (`/api/health`, `/api/schema`, `/api/ingest`) using the same event-schema validator as the client; ingestion enforces a role/permission check server-side and returns validation results plus SHA-256 hashes. The API is stateless by design in the prototype (documented).
- **Exports**: PDF (pdf-lib) and CSV generated client-side from the current filtered data.

Production target (documented, not built): Postgres with row-level tenant isolation, WORM/object-lock evidence storage with externally anchored hashes, SSO/SAML, server-side RBAC/ABAC, KMS encryption, queue-based ingestion.

## 5. Data model (logical)

Institution, User, Role/Permission, Vendor, AISystem, ModelVersion, PolicyDocument, PolicyVersion (rules), LoanApplication (+ restricted MonitoringInfo), LoanDecision (AI recommendation, human review, override, final), AIEvent (ledger), Evidence, AdverseActionNotice, FairnessAnalysis/Finding, Alert, Complaint, Investigation (stage history, findings, corrective actions), Incident (+ remediation, status history), IntegrationSource, ImportBatch, ReportRecord, ActivityLog, JournalAction.

## 6. Synthetic dataset plan

Seeded PRNG (mulberry32, seed `LT-2026`). Primary tenant: Cascade Ridge Federal Credit Union (synthetic) — 5,000 applications over 24 months (Dec 2024 – Nov 2026), ~30k ledger events, 15 AI systems, 10 vendors, 25 employees, 5 branches, 5 products, versioned policies, several hundred overrides, 24 complaints, 30+ alerts/incidents. Secondary tenant: Harborline Community Bank (smaller) to demonstrate tenant isolation.

Monitoring (protected) attributes are synthetic, abstractly labeled (Cohort A/B/C, Not provided; age band), assigned independently of credit characteristics within each branch. Observable disparities are produced only by documented process scenarios (a model version's feature weighting, a reviewer's override pattern, product mix), never by assuming any group is less creditworthy.

Five fairness scenarios: (1) AI model disparity after v2.5; (2) human overrides amplify a disparity; (3) human review reduces a disparity; (4) disparity shrinks after controlling for product mix; (5) insufficient data.

Seven curated demo cases (LN-DEMO-1001 … 1007) per brief §24.

## 7. Implementation phases

1. Foundation: design system, shell/navigation, dataset, journal persistence, dashboard, inventory, ledger + hash chain, loan explorer + timeline + reconstruction, overrides, policy versioning.
2. Flagship: fair lending analytics + comparables, complaint center + lifecycle + PDF evidence package + draft response, AA review, simulator, CSV/JSON import, ingestion API.
3. Governance: model risk + sandbox, incidents, vendors, reports + exam readiness, role permissions, admin + integrity lab.
4. QA: Node unit tests on the domain layer, Playwright acceptance run across roles and viewports, deployment verification.

## 8. Acceptance test plan (maps to brief §26)

| # | Criterion | Test method |
| --- | --- | --- |
| 1 | Dashboard metrics computed from data | Unit: metrics equal recount of records; UI: simulator event changes KPI |
| 2 | Search/filter loans and AI activity | Playwright: filter + search narrow row counts |
| 3 | Chronological decision histories | Loan detail renders ordered timeline |
| 4 | AI rec distinct from final decision | Detail + table columns separate |
| 5 | Overrides require justification | Unit: action rejected without justification; UI: submit disabled + error |
| 6 | No silent modification of history | Unit: corrections append; no update API on events |
| 7 | Integrity check catches altered records | Unit: verify flags seeded tampered events; Integrity lab tamper detected |
| 8 | Decisions keep policy version | Unit: LN-DEMO-1007 linked to v3.2 after v4.0 published |
| 9 | Fair lending analytics respond to filters | Unit: stats change by product; UI filter |
| 10 | Disparities are review signals | Terminology check on UI copy |
| 11 | Compare similar applications | Comparable finder returns matches; side-by-side view |
| 12 | AA discrepancies identified/reviewed | Unit: LN-DEMO-1004 flagged; review workflow persists |
| 13 | Complaint investigations | Create complaint, advance stages |
| 14 | Evidence package download | PDF bytes generated, starts with %PDF |
| 15 | Incidents & remediation | Create from alert, advance lifecycle |
| 16 | Simulated events propagate | Ledger count + KPI change after simulator |
| 17 | CSV/JSON imports validate | Unit: invalid rows rejected with reasons; duplicates detected |
| 18 | Permissions restrict | Unit: can() matrix; UI: underwriter cannot see cohort data; API 403 |
| 19 | Missing evidence identified | Reconstruction lists missing items for LN-DEMO-1006 |
| 20 | Changes persist | Reload preserves journal actions |
| 21 | Links/filters/buttons work | Playwright route sweep, no console errors |
| 22 | No real borrower info | Data generator review; synthetic labels |
| 23 | Simulated vs production labeled | UI labels on integrations/simulator/events |
| 24 | Desktop + mobile | Playwright 1440px and 390px screenshots |
| 25 | No broken routes / secrets | Live route sweep on Vercel; repo secret scan |
