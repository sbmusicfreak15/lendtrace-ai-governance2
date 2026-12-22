# LendTrace security design: database layer, dataset API and Encompass connector

**Status:** a prototype hardened for demonstration. It runs on synthetic data and a **mock** Encompass API.
It is **not** production-secure, not certified (SOC 2 or otherwise), and not a statement of compliance with GLBA,
ECOA/Regulation B, FCRA or any other law. This document describes the controls as built and lists what remains.

---

## 1. Architecture

```
Encompass ──signed webhook──▶ /api/encompass/webhook ──▶ receipt + job (Postgres, lt_ingest, RLS)
                                      │ 202 in ms
                                      ▼
                       worker (waitUntil / cron / operator)
                                      │ OAuth, allowlisted host only
                                      ▼
                     Encompass API (field reader, milestones, conditions)
                                      │ validate → minimize → map
                                      ▼
                     lt.append_event() → hash-chained ledger (append-only)
                                      │
                      lt_app reads ◀──┘──▶ verifier + MAC-signed checkpoints
```

The synthetic demo dataset lives in the same database:

```
build (owner) ── scripts/seed.mjs ──▶ lt.ds_* tables (one transaction per tenant, RLS forced)
                                             │
browser ── GET /api/data ──▶ lt_app (tenant set per transaction) ──▶ server views (analytics, reconstruction)
                  │                                                   └─▶ raw records for the browser store
                  └──▶ lt_fairlending (lt.ds_monitoring only, for fair lending views and protected roles)
```

| Component | Where |
|---|---|
| Schema, roles, RLS, ledger, retention | `db/migrations/001_core.sql` |
| Synthetic dataset tables (RLS forced, read-only roles) | `db/migrations/002_dataset.sql` |
| Dataset seeding (build time, owner) | `scripts/seed.mjs`, `server/seedPlan.js` |
| Dataset reads and server views | `server/dataset.js`, `api/data.js`, `src/data/views.ts` |
| Migration runner (build time, owner) | `scripts/migrate.mjs` |
| Keys, encryption, pseudonyms | `server/keys.js` |
| Webhook verification and flow | `server/encompass/signature.js`, `notification.js`, `webhook.js` |
| Encompass API client and mock | `server/encompass/client.js`, `mock.js` |
| Mapping and field minimization | `server/encompass/mapping.js`, `fields.js` |
| Queue, retry, dead-letter, reconciliation | `server/encompass/worker.js`, `connector.js` |
| Alerts, job runs, status, log export | `db/migrations/006_ops.sql`, `server/ops/`, `server/jobs/`, `api/ops.js` |
| Endpoints | `api/ingest.js`, `api/encompass/*`, `api/jobs/[job].js`, `api/ops.js`, `api/connector.js`, `api/data.js`, `api/health.js`, `api/selftest.js` |

---

## 2. Threat model (STRIDE)

| Threat | Example | Controls | Residual risk |
|---|---|---|---|
| **Spoofing** | Forged Encompass notification | HMAC-SHA256 `Elli-Signature` over the raw body, constant-time comparison, per-subscription keys (two allowed during rotation), subscription must match the instance's registration, `Elli-Environment` checked | Signing-key leak lets an attacker forge notices. They still only trigger a fetch-back from the real API, so forged loan data cannot be injected. |
| | Stolen API key used against `/api/ingest` | Keys are 256-bit random secrets; only SHA-256 hashes stored; tenant and role bound to the key; revocable; last-used tracked; rate limited per key and per IP | No IP allowlisting or mTLS yet |
| | Cross-tenant impersonation | Tenant always comes from the credential (API key or instance mapping), never the request body; a body naming another tenant gets 403 | — |
| **Tampering** | Altered webhook body | Signature covers the raw bytes; the body is parsed only after verification | — |
| | Edited or deleted ledger rows | No UPDATE/DELETE/TRUNCATE privileges for runtime roles; triggers reject them for everyone, the owner included; hashes computed inside the database; `lt.verify_chain()` recomputes the chain | An attacker with owner credentials can disable triggers and rewrite the chain. They then hit the MAC-signed checkpoints (next row). |
| | Whole chain rewritten consistently | Periodic chain-head checkpoints signed with an HMAC key derived from `LT_MASTER_KEY`, which never enters the database | Needs both database-owner and application-key compromise to defeat. External anchoring (WORM or a timestamping service) is the production target. |
| | Migration files edited after being applied | Each applied migration's SHA-256 is recorded; a mismatch stops the build | — |
| **Repudiation** | "We never received that event" | Every accept, reject, duplicate, retry and dead-letter is written to `lt.ingest_audit` with a request id; receipts are stored per event id | Audit rows are purgeable after their retention period, through the audited purge path only |
| **Information disclosure** | Tenant A reads tenant B | Postgres row-level security on every tenant table (FORCEd, so it applies to the owner too, except `connector_jobs` whose cross-tenant view is limited to tenant ids); transaction-local `lt.tenant_id`; verified by the self-test | A SQL-injection bug could reset the tenant setting. Mitigation: parameterized queries everywhere, and no dynamic SQL from input. |
| | Borrower PII in storage or logs | Field Reader requests only configured decision fields; a deny-list refuses identifier fields (names, SSNs, dates of birth); condition titles and comments are dropped; loan GUIDs and user ids are pseudonymized with per-tenant HMAC keys; the loan GUID needed for fetch-back is AES-256-GCM encrypted; free text is encrypted; the logger redacts by key name and by pattern (GUIDs, tokens, API keys, SSNs, emails, connection strings) and never logs bodies | The field map is a placeholder until an institution confirms its fields |
| | Protected-class monitoring data misuse | Separate tables (`lt.monitoring_data`, and `lt.ds_monitoring` for the synthetic dataset) readable only by `lt_fairlending`; `lt_app` and `lt_ingest` cannot read them; never a decision or mapping input. The dataset API reads monitoring data through `lt_fairlending` only for fair lending views and for demo roles allowed protected data; the cached server state never holds it; loan-level values are returned only to protected roles (aggregate-only roles get aggregates) | Demo roles are not authenticated (next row) |
| | A viewer picks another tenant or role on `/api/data` | Demo mode only (`401` otherwise); the tenant must be one of the two synthetic demo tenants; the demo role (`x-lt-role`) selects which views and fields are returned, mirroring the UI; every query runs as `lt_app` under RLS for that tenant | **No authentication yet.** Anyone who can open the deployment can read the synthetic data as any demo role, exactly as the browser-only demo allowed. SSO and server-side sessions are required before any real data |
| | Database exposed via an auto-generated API (Neon Data API) | All objects live in schema `lt`; `USAGE` is revoked from PUBLIC; the self-test confirms that no `anonymous`/`authenticated` role can reach the schema | Turn the Data API off for this project if it is not needed |
| | Secrets leaked | Secrets live only in Vercel environment variables (mark them sensitive); health and status endpoints return presence flags only; the token cache is in memory only | No managed KMS; one master key derives the others |
| **Denial of service** | Webhook flood | Body-size caps (64 KB webhook, 512 KB ingest), strict JSON with depth limit, rate limits (per instance, key and IP) in Postgres, quick 202 acknowledgement, `503 + Retry-After` so Encompass retries | Rate limits share the database; at scale move them to an edge or Redis limiter |
| | Slow or failing Encompass API | 8 s timeouts, 2 MB response cap, exponential backoff with jitter, max 5 attempts, dead-letter table, kill switch | Only daily cron on the Hobby plan; retries otherwise run when new events arrive or an operator triggers the worker |
| **Elevation of privilege** | App code gains owner rights | Runtime connects as `lt_app` / `lt_ingest` (no superuser, BYPASSRLS, CREATEROLE or CREATEDB; the migration runner verifies this). `lt_ingest` can write evidence only through `lt.append_event`. SECURITY DEFINER functions pin `search_path` and derive the tenant from the session. | The owner connection string is still present in the runtime environment (set by the Neon integration). Production target: run migrations from CI and give the runtime only role credentials. |
| | SSRF through the connector | Outbound requests only to `https://api.elliemae.com` or `https://int.api.ellielabs.com`, default port, no credentials in the URL, redirects refused; URLs built from a validated GUID; `resourceRef` from the payload is never used | — |

---

## 3. Controls in detail

### Database (Neon Postgres)
- **Tenant isolation:** every tenant table (including the eleven `lt.ds_*` dataset tables) has `tenant_id`, RLS enabled and forced, and policy `tenant_id = lt.current_tenant()`. The server sets the tenant per transaction with `set_config('lt.tenant_id', $1, true)` from a server-side credential. With no tenant set, nothing is visible and appends fail.
- **Least-privilege roles:**
  - `lt_ingest`: `EXECUTE lt.append_event`, queue tables, receipts, audit inserts.
  - `lt_app`: read access, checkpoints, holds, purge and verification functions; `SELECT` (only) on the dataset tables except `lt.ds_monitoring`.
  - `lt_fairlending`: monitoring data only (`lt.monitoring_data`, `lt.ds_monitoring`). It now logs in, so the dataset API can read monitoring data without giving `lt_app` access; the migration runner and the self-test check that it has no elevated attributes.
  - `lt_ops`: writes alerts, job runs and error counts, and nothing else. `lt_app` can only read them, so code serving pages cannot raise, close or hide an alert.
  - `lt_ingest` has no access to the dataset tables.
  - Role passwords are derived from `LT_MASTER_KEY` with HKDF and set by the migration runner. They are never printed.
  - Neon permits creating roles with SQL. The owner gets `SET` (not `INHERIT`) on these roles, for the self-test only.
- **Dataset seeding:** `scripts/seed.mjs` runs at build time as the owner, under an advisory lock, one transaction per tenant with `lt.tenant_id` set. Every insert takes its tenant from `lt.require_tenant()`; every delete is filtered by it explicitly (the owner may bypass RLS, so the filter does not rely on it). A tenant is reseeded only when the stored generator version or SHA-256 content digest differs. The self-test recomputes the digest from the deterministic generator and compares.
- **Dataset reads:** `/api/data` is GET-only, rate limited per IP, parameterized throughout, and caches each tenant's built state per warm function instance, keyed by the seed digest. Full event records are fetched per request; integrity verification recomputes every stored hash and chain link.
- **Append-only ledger:** `lt.ledger_events` has no write grants. Triggers reject UPDATE, DELETE and TRUNCATE. `lt.append_event` takes a per-tenant advisory lock, links each event to the previous hash and hashes a JSON array of the chained fields (`sha256`). Corrections are new events: the connector derives event ids from the facts, so a changed decision appends a new event instead of overwriting.
- **Verification:** `lt.verify_chain()` reports the first sequence gap, broken link or content mismatch. The worker writes MAC-signed checkpoints, and the status endpoint checks both the MAC and that the chain still reproduces the checkpointed hash. A failed checkpoint raises an alert, and the worker does not write a new one over it; `scripts/ops-checkpoint.mjs` does that deliberately, after an investigation, and is audited.
- **Retention:**
  - `lt.retention_policies` sets the periods. The values are illustrative; the institution sets its own.
  - `lt.legal_holds` blocks deletion for the subjects it covers.
  - `lt.purge_expired()` is the only deletion path. It is SECURITY DEFINER, deletes only expired, unheld, purgeable rows of the current tenant, and writes to the append-only `lt.deletion_log`.
  - The ledger is not purgeable through the app.
- **Backups:** Neon keeps a point-in-time restore window. Its length depends on the plan; check the project settings. Branching gives instant restore points before risky changes. Preview deployments use their own branch.
- **Transport:** TLS with certificate verification (`rejectUnauthorized: true`), plus per-role `statement_timeout` and `idle_in_transaction_session_timeout`.

### Connector
- **Order of checks:**
  1. Deployment kill switch
  2. Signature
  3. Strict JSON and schema
  4. Freshness (15 minutes by default, 2 minutes of future skew)
  5. Instance mapping and mode
  6. Database kill switch
  7. Rate limit
  8. Idempotent receipt and job

  Nothing from an unsigned body is stored.
- **Notice only:** a webhook never carries loan data into LendTrace. The worker fetches the authoritative data.
- **OAuth:**
  - ICE documents the token endpoint `https://api.elliemae.com/oauth2/v1/token` with scope `lp`.
  - ICE states that lenders use the `password` grant and ISV partners `client_credentials`; both are supported.
  - Tokens are cached in memory until 60 seconds before expiry and refreshed once on a 401.
- **Kill switches:**
  - `LT_ENCOMPASS_ENABLED`: deployment-level, needs a redeploy.
  - `lt.connector_settings`: global or per tenant, instant. Use `POST /api/connector` (global scope needs the platform operator's `CRON_SECRET`; tenant scope needs a system_admin key for that tenant) or `SELECT lt.set_connector_enabled(...)`.

### Monitoring and alerts
Incident steps are in [RUNBOOK.md](RUNBOOK.md) and the export format in [LOG-FORMAT.md](LOG-FORMAT.md).
- **Conditions:** failed ledger verification or checkpoint, unreviewed dead letters, 10 server errors in 10 minutes, a scheduled job that failed or has not run for 26 hours. One alert stays open per condition; recovery is recorded. The alert history is append-only.
- **Detection time:** cron runs once a day on the Hobby plan. Dead letters and errors are evaluated when they happen, and ordinary traffic triggers a check of the cheap conditions at most every five minutes, after the response is sent. A changed ledger row can go unnoticed for about a day. An external uptime monitor is needed for a full outage.
- **Scope:** alerts and job runs belong to one tenant or to the platform, and row-level security keeps the two apart. Platform rows hold totals and fixed text only. The public status leaves out findings about a single institution, because with few institutions even "one ledger has a problem" would tell one about another.
- **Webhook:** HTTPS on port 443, no IP-address hosts, every resolved address must be public and the connection is made to the address that was checked, redirects refused, 5 second limit, up to three attempts. The address is treated as a secret and never logged. Alert text is fixed wording, counts and a tenant id. Delivery is once in normal operation, and at least once if an instance stops between sending and recording.
- **Failure:** monitoring runs in the background and its errors are swallowed, so it cannot fail a request. If the database is down, a message goes straight to the webhook without deduplication across instances.
- **Demo:** the Operations tab is readable without sign-in while demo mode is on (synthetic data). Who may read it is decided in one function, `authorizeOperationsView` in `api/ops.js`.

### API keys
- **Creation (owner only):** `SELECT lt.create_api_key('crfcu', 'integration', 'LOS feed');` returns `lt_<prefix>_<secret>` once.
- **Revocation:** `SELECT lt.revoke_api_key('<prefix>');`
- **Roles:**
  - `integration`: ingest events
  - `reader`: status feed
  - `system_admin`: worker, reconciliation, log export, dead-letter review and the tenant kill switch

### Build pipeline and supply chain
Branch protection and Dependabot alerts are repository settings the owner turns on (see the README).
- **CI on every pull request and push to `main`** (`.github/workflows/ci.yml`): `npm ci` from the committed lockfile, the 58 tests, a strict typecheck, a production build, and `npm audit --audit-level=high`, which fails the run on any high or critical advisory.
- **Code scanning:** CodeQL with the `security-extended` queries for JavaScript/TypeScript and for the workflow files themselves, on pull requests, on `main` and weekly.
- **Secret scanning:** GitHub secret scanning and push protection are enabled on the repository, and a gitleaks job checks every pull request's history for credential-looking strings.
- **Dependabot:** weekly grouped update pull requests for npm packages and for the GitHub Actions used here (`.github/dependabot.yml`). Dependabot alerts and security updates are repository settings the owner turns on (see the README).
- **Workflow hardening:** every action is pinned to a full commit SHA, workflows default to `contents: read`, checkout does not keep the token (`persist-credentials: false`), and no workflow uses `pull_request_target` or repository secrets, so a pull request from a fork cannot reach credentials.
- **Not covered by CI:** the database self-test needs a real Postgres branch and still runs on a Vercel preview (`GET /api/selftest`).

### Demo mode (mock only)
`LT_DEMO_MODE=on` is honoured only while `LT_ENCOMPASS_MODE=mock`. It allows:
- validate-only ingestion (nothing stored), so the app's demo buttons work without embedding a key;
- a read-only status feed for the synthetic demo tenant;
- the read-only dataset API `/api/data` for the two synthetic demo tenants;
- `POST /api/encompass/mock-send`, which signs synthetic notifications with the mock key and sends them through the real verification path.

---

## 4. What is real and what is mocked

| Real | Mocked |
|---|---|
| Postgres schema, roles, RLS, triggers, hash chain, checkpoints, retention, API keys, rate limits, audit | The Encompass API and webhook sender (`server/encompass/mock.js`) |
| Signature verification, validation, SSRF allowlist, OAuth client logic, queue, backoff, dead-letter, reconciliation logic | Encompass credentials and signing keys (the mock key is derived from the master key) |
| Field encryption, pseudonymization, redaction | All loan data (synthetic, deterministic) |
| Preview self-test against the real database | Encompass field ids (placeholders until an institution confirms them) |
| The synthetic dataset stored in Postgres, read through `/api/data`; analytics and reconstruction computed on the server | User actions in the demo (reviews, findings, incidents, imports) are still journaled in the browser (`localStorage`) and replayed over the database records; server-computed figures do not include them yet |

---

## 5. Where ICE's documentation is unclear (to confirm during onboarding)
1. **Signed bytes:** the pages describe a base64 HMAC-SHA256 in `Elli-Signature` but do not state whether it covers the raw body. We verify the raw body.
2. **Header name:** one page names the header `X-Elli-Signature`, others `Elli-Signature`. Both are accepted.
3. **Signing-key encoding:** the key is used as UTF-8 bytes; confirm whether ICE expects base64-decoded bytes.
4. **Event History API:** `GET /webhook/v1/events?resourceType=Loan` is documented. The time-range parameter names (`start`/`end` here) and the response shape need confirming.
5. **Enhanced vs. legacy conditions:** `GET /encompass/v3/loans/{id}/conditions` (enhanced) is used. Lenders on legacy conditions need `/encompass/v1/loans/{id}/conditions/underwriting`.
6. **Retry timing:** ICE retries up to four times; a notification is a failure on a 5xx, an invalid response, no response in 30 seconds or a connection error. Delays between retries are not stated, so the freshness window is configurable (`LT_WEBHOOK_MAX_AGE_SECONDS`) and reconciliation is the backstop.

---

## 6. What remains before production

| Area | Needed |
|---|---|
| Keys | Managed KMS with envelope encryption, separate keys per purpose and tenant, documented rotation (the field-key id rotation path exists) |
| Runtime credentials | Remove owner credentials from the runtime; run migrations from CI with a separate secret |
| Pipeline | Signed commits and required reviews on `main`; deploy to production only from a protected branch; SBOM and build provenance |
| People | SAML/OIDC SSO with phishing-resistant MFA; server-side authorization for every UI read (the dataset API currently trusts the demo role header) |
| Actions | Move the browser action journal to server-side, authorized writes (planned next) |
| Ingestion | mTLS or IP allowlisting for partners; a managed queue; an edge rate limiter |
| Evidence | WORM storage for evidence packages and checkpoints; external anchoring of chain heads |
| Monitoring | Checks more often than daily, an external uptime monitor, an on-call arrangement beyond one person, alerts on suspicious sign-ins, a log export tested with a real SIEM |
| Assurance | Independent penetration test, SOC 2 Type II program, vendor risk documentation |
| Vendor | Agreement and API access with ICE Mortgage Technology; confirmation of the open questions above |
| Legal | Review of the mapping, retention periods and the adverse-action timing report by qualified counsel |
