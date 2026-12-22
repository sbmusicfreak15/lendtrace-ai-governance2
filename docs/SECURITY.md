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
browser ── GET /api/data ──▶ session (lt_auth) ──▶ lt_app (tenant set per transaction) ──▶ server views (analytics, reconstruction)
                  │                                                        plus recorded actions, replayed; scoped to the role
                  └──▶ lt_fairlending (lt.ds_monitoring only, for fair lending views and protected roles)
```

| Component | Where |
|---|---|
| Schema, roles, RLS, ledger, retention | `db/migrations/001_core.sql`, fixes in `010_review_fixes.sql` |
| Synthetic dataset tables (RLS forced, read-only roles) | `db/migrations/002_dataset.sql` |
| Dataset seeding (build time, owner) | `scripts/seed.mjs`, `server/seedPlan.js` |
| Sign-in, sessions, permissions | `db/migrations/003_auth.sql`, `server/session.js`, `server/oidc.js`, `api/auth.js`, `src/data/scope.ts` |
| Dataset reads and server views | `server/dataset.js`, `api/data.js`, `src/data/views.ts` |
| Migration runner (build time, owner) | `scripts/migrate.mjs` |
| Keys, encryption, pseudonyms | `server/keys.js` |
| Webhook verification and flow | `server/encompass/signature.js`, `notification.js`, `webhook.js` |
| Encompass API client and mock | `server/encompass/client.js`, `mock.js` |
| Mapping and field minimization | `server/encompass/mapping.js`, `fields.js` |
| Queue, retry, dead-letter, reconciliation | `server/encompass/worker.js`, `connector.js` |
| Public API (`/v1`) | `api/v1.js`, `server/publicApi.js`, `db/migrations/007_public_api.sql`, [API.md](API.md) |
| Alerts, job runs, status, log export | `db/migrations/006_ops.sql`, `server/ops/`, `server/jobs/`, `api/ops.js` |
| Endpoints | `api/ingest.js`, `api/encompass/*`, `api/jobs/[job].js`, `api/ops.js`, `api/connector.js`, `api/data.js`, `api/health.js`, `api/selftest.js` |

---

## 2. Threat model (STRIDE)

| Threat | Example | Controls | Residual risk |
|---|---|---|---|
| **Spoofing** | Forged Encompass notification | HMAC-SHA256 `Elli-Signature` over the raw body, constant-time comparison, per-subscription keys (two allowed during rotation), subscription must match the instance's registration, `Elli-Environment` checked | Signing-key leak lets an attacker forge notices. They still only trigger a fetch-back from the real API, so forged loan data cannot be injected. |
| | Stolen API key used against `/api/ingest` | Keys are 256-bit random secrets; only SHA-256 hashes stored; tenant and role bound to the key; revocable; last-used tracked; rate limited per key and per IP | No IP allowlisting or mTLS yet |
| | Cross-tenant impersonation | Tenant always comes from the credential (API key or instance mapping), never the request body; a body naming another tenant gets 403 | — |
| | Stolen or guessed session, forged sign-in | OpenID Connect code flow with PKCE, state, nonce, signature, issuer, audience and expiry checks (`openid-client`); one-time sign-in attempts bound to the browser; 256-bit session tokens stored as SHA-256; `__Host-` cookie, HttpOnly, Secure, SameSite=Lax; 15 minutes idle, 8 hours at most, revocable, rotated at sign-in and persona change; Origin and custom-header checks on every state change | SSO has been exercised only against a stand-in provider. MFA is left to the identity provider. A stolen live cookie works until the session ends |
| **Tampering** | Altered webhook body | Signature covers the raw bytes; the body is parsed only after verification | — |
| | Forged or altered user action | User, role, tenant, session and time come from the server; strict payload schemas; `lt.record_action` refuses out-of-order and back-dated writes; the ledger carries each payload's SHA-256, checked by `lt.verify_actions()` | A compromised application server could record actions under any user. In the demo, a second approval does not show that two people took part; the record says so. |
| | Edited or deleted ledger rows | No UPDATE/DELETE/TRUNCATE privileges for runtime roles; triggers reject them for everyone, the owner included; hashes computed inside the database; `lt.verify_chain()` recomputes the chain | An attacker with owner credentials can disable triggers and rewrite the chain. They then hit the MAC-signed checkpoints (next row). |
| | Whole chain rewritten consistently | A checkpoint after every write, signed with an HMAC key derived from `LT_MASTER_KEY`, which never enters the database | An owner who also deletes the checkpoints leaves no trace in the database. With write-once storage switched on, the archived checkpoints reveal it, even if the signing key is known too ([EVIDENCE.md](EVIDENCE.md), section 2). |
| | Newest events deleted together with their checkpoints | A checkpoint is signed after every write and copied to write-once storage; the ledger is compared with that list after writes and daily | Not detected while the storage is off. A short gap between a write and its copy; longer during an outage, with an alert after 60 minutes |
| | Migration files edited after being applied | Each applied migration's SHA-256 is recorded; a mismatch stops the build | — |
| **Repudiation** | "We never received that event" | Every accept, reject, duplicate, retry and dead-letter is written to `lt.ingest_audit` with a request id (for `/v1` calls without a valid key, the first 20 a minute from each address); receipts are stored per event id | Audit rows are purgeable after their retention period, through the audited purge path only |
| **Information disclosure** | Tenant A reads tenant B | Postgres row-level security on every tenant table (FORCEd, so it applies to the owner too, except `connector_jobs` whose cross-tenant view is limited to tenant ids); transaction-local `lt.tenant_id`; verified by the self-test | A SQL-injection bug could reset the tenant setting. Mitigation: parameterized queries everywhere, and no dynamic SQL from input. |
| | Borrower PII in storage or logs | Field Reader requests only configured decision fields; a deny-list refuses identifier fields (names, SSNs, dates of birth); condition titles and comments are dropped; loan GUIDs and user ids are pseudonymized with per-tenant HMAC keys; the loan GUID needed for fetch-back is AES-256-GCM encrypted; free text is encrypted; the logger redacts by key name and by pattern (GUIDs, tokens, API keys, SSNs, emails, connection strings) and never logs bodies | The field map is a placeholder until an institution confirms its fields |
| | Protected-class monitoring data misuse | Separate tables (`lt.monitoring_data`, and `lt.ds_monitoring` for the synthetic dataset) readable only by `lt_fairlending`; `lt_app` and `lt_ingest` cannot read them; never a decision or mapping input. The dataset API reads monitoring data through `lt_fairlending` only for fair lending views and for demo roles allowed protected data; the cached server state never holds it; loan-level values are returned only to protected roles. For every other role no record holds both a group name and an application: fair lending alerts lose their application list, and group names are masked in complaints, cases, overrides, notes, ledger entries, search results and documents about one application, including text people typed in recorded actions (`src/data/scope.ts`, scanned by `tests/group-privacy.test.mjs`). Aggregate-only roles choose from fixed tables (product or branch, whole quarters) that are offered only when every cell is safe, so subtracting one selection from another cannot isolate an applicant | Demo personas are open to any visitor (next row). Combining many different statistics, or regression runs saved by compliance officers, could still leak something about an individual; production needs query auditing or a formal privacy method. See [FAIR-LENDING-METHODS.md](FAIR-LENDING-METHODS.md#11-who-can-see-what) |
| | A viewer picks another tenant or role on `/api/data` | Tenant and role come only from the server-side session; no header or parameter can change them. Every view, report and action is checked against the permission matrix, and records are cut down on the server for roles that may not see them in full. A hand-written table of every role against every view, report, action and route runs in `npm test` | Any visitor can still become any demo persona on the synthetic tenants, by design. The ledger's one-line summaries of findings and alerts are visible to every role with ledger access, with group names masked when they concern one application. Masking looks for the known group names, so a group described in other words would not be caught |
| | Database exposed via an auto-generated API (Neon Data API) | All objects live in schema `lt`; `USAGE` is revoked from PUBLIC; the self-test confirms that no `anonymous`/`authenticated` role can reach the schema | Turn the Data API off for this project if it is not needed |
| | Secrets leaked | Secrets live only in Vercel environment variables (mark them sensitive); health and status endpoints return presence flags only; the token cache is in memory only | No managed KMS; one master key derives the others |
| **Denial of service** | Webhook flood | Body-size caps (64 KB webhook, 512 KB ingest), strict JSON with depth limit, rate limits (per instance, key and IP) in Postgres, quick 202 acknowledgement, `503 + Retry-After` so Encompass retries | Rate limits share the database; at scale move them to an edge or Redis limiter |
| | Flooding the shared demo workspace | Write limits per address, session and workspace; caps per workspace run enforced in the database; nightly reset | One visitor can still use up the shared budget until the reset |
| | Slow or failing Encompass API | 8 s timeouts, 2 MB response cap, exponential backoff with jitter, max 5 attempts, dead-letter table, kill switch | Only daily cron on the Hobby plan; retries otherwise run when new events arrive or an operator triggers the worker |
| **Elevation of privilege** | App code gains owner rights | Runtime connects only as its `lt_*` roles (no superuser, BYPASSRLS, CREATEROLE or CREATEDB; the migration runner verifies this). `lt_ingest` can write evidence only through `lt.append_event`. SECURITY DEFINER functions pin `search_path` with `pg_temp` last, runtime roles have no `TEMP` privilege, and no function in schema `lt` is executable by PUBLIC; the migration runner re-applies this after every run. | The owner connection string is still present in the runtime environment (set by the Neon integration). Production target: run migrations from CI and give the runtime only role credentials. |
| | SSRF through the connector | Outbound requests only to `https://api.elliemae.com` or `https://int.api.ellielabs.com`, default port, no credentials in the URL, redirects refused; URLs built from a validated GUID; `resourceRef` from the payload is never used | — |
| | A phished password or code opens a privileged account | Privileged roles sign in only with phishing-resistant MFA: proven by the identity provider's claims, or a passkey with user verification. A second person confirms every invitation into such a role. Refused by the application and by the database. See [MFA.md](MFA.md) | Tested with a stand-in provider and Chrome's virtual authenticator, not yet with real devices. A synced passkey is as safe as the account that syncs it. The operator's command creates invitations without a second person |

---

## 3. Controls in detail

### Database (Neon Postgres)
- **Tenant isolation:** every tenant table (including the eleven `lt.ds_*` dataset tables) has `tenant_id`, RLS enabled and forced, and policy `tenant_id = lt.current_tenant()`. The server sets the tenant per transaction with `set_config('lt.tenant_id', $1, true)` from a server-side credential. With no tenant set, nothing is visible and appends fail.
- **Least-privilege roles:**
  - `lt_ingest`: `EXECUTE lt.append_event`, queue tables, receipts, audit inserts.
  - `lt_app`: read access, checkpoints, holds, purge and verification functions; `SELECT` (only) on the dataset tables except `lt.ds_monitoring`.
  - `lt_fairlending`: monitoring data only (`lt.monitoring_data`, `lt.ds_monitoring`). It now logs in, so the dataset API can read monitoring data without giving `lt_app` access; the migration runner and the self-test check that it has no elevated attributes.
  - `lt_keys`: administers one tenant's API keys through the `lt.keys_*` functions. It can read no table and write only new rows of `lt.admin_audit`. No other runtime role can create, rotate or revoke keys.
  - `lt_ops`: writes alerts, job runs and error counts, and nothing else. `lt_app` can only read them, so code serving pages cannot raise, close or hide an alert.
  - `lt_ingest` has no access to the dataset tables.
  - `lt_actions`: records user actions, only through `lt.begin_action` and `lt.record_action`. It has no table write privilege and cannot read the dataset, the ledger or monitoring data. `lt.append_event` refuses the `app` source, so the connector cannot forge user actions.
  - `lt_auth`: sessions, sign-in attempts and the admin audit trail (insert and read), nothing else. Before a tenant is known it can see only the one live session whose token hash it presents; expired, idle and revoked sessions are hidden by the row-level policy itself.
  - Role passwords are derived from `LT_MASTER_KEY` with HKDF and set by the migration runner. They are never printed.
  - Neon permits creating roles with SQL. The owner gets `SET` (not `INHERIT`) on these roles, for the self-test only.
- **Dataset seeding:** `scripts/seed.mjs` runs at build time as the owner, under an advisory lock, one transaction per tenant with `lt.tenant_id` set. Every insert takes its tenant from `lt.require_tenant()`; every delete is filtered by it explicitly (the owner may bypass RLS, so the filter does not rely on it). A tenant is reseeded only when the stored generator version or SHA-256 content digest differs. The self-test recomputes the digest from the deterministic generator and compares.
- **Dataset reads:** `/api/data` is GET-only (except saving a regression run), rate limited per IP, parameterized throughout, and caches each tenant's built state per warm function instance, keyed by the seed digest and brought up to date with recorded actions on each request. Roles limited to aggregates get group figures from the decisions as last loaded: figures read before and after one recorded decision would otherwise give away that applicant's group. Full event records are fetched per request; integrity verification recomputes every stored hash and chain link and compares the record count with the seeded count. Its result is reused for up to one minute.
- **Append-only ledger:** `lt.ledger_events` has no write grants. Triggers reject UPDATE, DELETE and TRUNCATE. `lt.append_event` takes a per-tenant advisory lock, links each event to the previous hash and hashes a JSON array of the chained fields (`sha256`). Corrections are new events: the connector derives event ids from the facts, so a changed decision appends a new event instead of overwriting.
- **Fair-lending regression runs** (`lt.analysis_runs`, migrations 005 and 019): append-only, tenant RLS forced, written only through `lt.record_analysis_run`, which numbers, times and hashes the record in the database. Runs hold aggregates, never application ids or loan-level monitoring data; groups under 10 are not counted out. The data fingerprint is an HMAC, so it cannot be used to test guesses about an applicant's group. Saving is a same-origin JSON `POST /api/data?op=analysis` limited to roles with fairness management; the person and role come from the session. Each run records the workspace position it used, and the database refuses one that does not exist. Reproducing reads everything from the database again, so a changed record cannot hide behind a cache. Roles limited to aggregates do not get the results of runs that include later recorded decisions or an unsafe selection: two runs one decision apart gave away the applicant's group even after rounding. The row does not carry an application-held MAC, so an attacker with owner access could rewrite a run and its hash together; "Reproduce" would then report a difference. See [FAIR-LENDING-METHODS.md](FAIR-LENDING-METHODS.md).
- **Verification:** a checkpoint of the ledger's end is signed after every write, with a key that never enters the database, and by the daily job if one is missing. Five checks use them, from a quick one after each write to a rolling pass over every event and a comparison with write-once storage. What each one detects, and what it does not, is in **one table in [EVIDENCE.md](EVIDENCE.md), section 2**. A mismatch fails verification and raises an alert that only a full or daily check can close, and a check that found one signs nothing (changing `LT_MASTER_KEY` has the same effect). After an investigation the owner closes it with `scripts/ops-checkpoint.mjs`, which verifies the whole ledger, signs its end and records a signed review of the failed checkpoint (`lt.ledger_checkpoint_reviews`). A review counts only while its replacement still matches the chain. A preview database is a copy of production with a different `LT_MASTER_KEY`, so its build (only when `VERCEL_ENV` is `preview`) records the copied checkpoints as reviewed if they still match the chain.
  - **Hash versions.** Events stored since migration 016 have a hash that also covers `recorded_at` (`hash_version` 2). Older events keep version 1 and still verify, but a change to their `recorded_at` is not detected.
- **Retention:**
  - `lt.retention_policies` sets the periods. The values are illustrative; the institution sets its own.
  - `lt.legal_holds` blocks deletion for the subjects it covers.
  - The daily job runs the purge for every institution (`retention-purge`). Audit rows with no institution (rejected requests) follow the same period through `lt.purge_unassigned_audit()`; a row that names a subject is left alone. No legal hold can cover them, because a hold belongs to an institution.
  - `lt.purge_expired()` is the only deletion path for an institution's records. It is SECURITY DEFINER, deletes only expired, unheld, purgeable rows of the current tenant, and writes to the append-only `lt.deletion_log`.
  - The ledger is not purgeable through the app.
- **Backups:** Neon keeps a point-in-time restore window. Its length depends on the plan; check the project settings. Branching gives instant restore points before risky changes. Preview deployments use their own branch. Recovery steps, targets, the restore drill and what losing `LT_MASTER_KEY` costs are in [DR-PLAN.md](DR-PLAN.md). The drill has passed locally and has not yet been run on Neon.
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

  Nothing from an unsigned body is stored. Rejected unsigned requests are audited at up to 30 per minute per address. In live mode only the instance in `LT_ENCOMPASS_INSTANCE_ID` is accepted, and it must be registered with its subscription id.
- **Notice only:** a webhook never carries loan data into LendTrace. The worker fetches the authoritative data.
- **OAuth:**
  - ICE documents the token endpoint `https://api.elliemae.com/oauth2/v1/token` with scope `lp`.
  - ICE states that lenders use the `password` grant and ISV partners `client_credentials`; both are supported.
  - Tokens are cached in memory until 60 seconds before expiry and refreshed once on a 401.
- **Kill switches:**
  - `LT_ENCOMPASS_ENABLED`: deployment-level, needs a redeploy. Stops new notifications, queued jobs and reconciliation.
  - `lt.connector_settings`: global or per tenant, instant. Use `POST /api/connector` (global scope needs the platform operator's `CRON_SECRET`; tenant scope needs a system_admin key for that tenant, or a signed-in system administrator with active administrator access; not available to demo sessions) or `SELECT lt.set_connector_enabled(...)` as the owner. Of the runtime roles only `lt_ops` may call it; `lt_app`, which serves the pages, cannot.

### Sessions and administrator access
- **Interface:** `server/session.js`. Setup, provider steps and limits: [AUTH.md](AUTH.md).
- **Elevation:** `manage_sessions`, `manage_connector`, `manage_settings`, `manage_api_keys` and `review_access` need the role and an elevation from the last 60 minutes, with a written reason. It is self-service: the control is the time limit and the record, not a second person.
- **Audit:** `lt.admin_audit` is append-only (no UPDATE, DELETE or TRUNCATE grants, rejecting triggers) and tenant-scoped. Reasons are stored as AES-256-GCM ciphertext. Entries are not purged yet.
- **Purge:** the daily worker job deletes ended demo sessions after a day and ended staff sessions after 30 days.

### Monitoring and alerts
Incident steps are in [RUNBOOK.md](RUNBOOK.md) and the export format in [LOG-FORMAT.md](LOG-FORMAT.md).
- **Conditions:** failed ledger verification or checkpoint, unreviewed dead letters, 10 server errors in 10 minutes, a scheduled job that failed or has not run for 26 hours. One alert stays open per condition; recovery is recorded. The alert history is append-only.
- **Detection time:** cron runs once a day on the Hobby plan. Dead letters and errors are evaluated when they happen, and ordinary traffic triggers a check of the cheap conditions at most every five minutes, after the response is sent. A changed old ledger row can go unnoticed for about a day, or a few days on a very large ledger ([EVIDENCE.md](EVIDENCE.md), section 2). An external uptime monitor is needed for a full outage.
- **Scope:** alerts and job runs belong to one tenant or to the platform, and row-level security keeps the two apart. Platform rows hold totals and fixed text only. The public status leaves out findings about a single institution, because with few institutions even "one ledger has a problem" would tell one about another.
- **Webhook:** HTTPS on port 443, no IP-address hosts, every resolved address must be public and the connection is made to the address that was checked, redirects refused, 5 second limit, up to three attempts. The address is treated as a secret and never logged. Alert text is fixed wording, counts and a tenant id. Delivery is once in normal operation, and at least once if an instance stops between sending and recording.
- **Failure:** monitoring runs in the background and its errors are swallowed, so it cannot fail a request. If the database is down, a message goes straight to the webhook without deduplication across instances.
- **Operations view:** needs a session whose role can view administration, or an API key; the institution comes from the session or key. Job runs and platform totals are shown to demo sessions only, because no platform-operator role exists yet.

### Sign-in monitoring and access reviews
Rules, limits and how to run a review: [ACCESS-REVIEWS.md](ACCESS-REVIEWS.md). Schema: `008_signin_monitoring.sql`; code: `server/signin/`.
- **Attempts** are append-only and hold keyed hashes and a coarse location, never an IP address or the name of someone refused. Recording and alerting run after the response.
- **Removing access** ends the person's sessions and is enforced by a trigger on `lt.auth_sessions`, so no code path can create a session for them. It does not change the identity provider.
- **Access reviews** are append-only. Triggers refuse self-review, completion with open entries, completion while the list differs from who has access now, and any change afterwards. Notes are AES-256-GCM encrypted.

### Documents prepared in the background
- Reports and evidence packages are queued in `lt.document_jobs`, built after the answer, stored as AES-256-GCM ciphertext and refused after 24 hours (1 hour for demo visitors). Permission is checked at request, build and download; only the requester, in the same role, can fetch a file; downloads are recorded. Role `lt_docs` reaches only these tables. Details: [BACKGROUND-DOCUMENTS.md](BACKGROUND-DOCUMENTS.md).

### API keys
- **Creation:** a system_admin key through `POST /v1/keys`, or the owner with `SELECT lt.create_api_key('crfcu', 'integration', 'LOS feed');`. Either returns `lt_<prefix>_<secret>` once. Through the API the secret is generated by the application and only its hash reaches the database.
- **Rotation:** `POST /v1/keys/{keyId}/rotate` issues a successor; the old key expires after an overlap of 0 to 7 days. Expiry is enforced on every endpoint.
- **Revocation:** `POST /v1/keys/{keyId}/revoke` or `SELECT lt.revoke_api_key('<prefix>');`
- **Risk to know:** a system_admin key can create more keys, including system_admin keys, for its own tenant. Every change is written to `lt.ingest_audit`. A signed-in system administrator can manage keys in the app with administrator access (`manage_api_keys`); changes are also written to `lt.admin_audit` in the same transaction, and demo sessions are refused.
- **Roles:**
  - `integration`: ingest events
  - `reader`: status feed; events, chain and evidence through `/v1`
  - `system_admin`: worker, reconciliation, log export, dead-letter review, the tenant kill switch and key administration
- **Public API:** scopes, idempotency, limits and cursor signing are described in [API.md](API.md).

### Build pipeline and supply chain
Branch protection and Dependabot alerts are repository settings the owner turns on (see the README).
- **CI on every pull request and push to `main`** (`.github/workflows/ci.yml`): `npm ci` from the committed lockfile, the test suites, a strict typecheck, a production build, and `npm audit --audit-level=high`, which fails the run on any high or critical advisory.
- **Code scanning:** CodeQL with the `security-extended` queries for JavaScript/TypeScript and for the workflow files themselves, on pull requests, on `main` and weekly.
- **Secret scanning:** GitHub secret scanning and push protection are enabled on the repository, and a gitleaks job checks every pull request's history for credential-looking strings.
- **Dependabot:** weekly grouped update pull requests for npm packages and for the GitHub Actions used here (`.github/dependabot.yml`). Dependabot alerts and security updates are repository settings the owner turns on (see the README).
- **Workflow hardening:** every action is pinned to a full commit SHA, workflows default to `contents: read`, checkout does not keep the token (`persist-credentials: false`), and no workflow uses `pull_request_target` or repository secrets, so a pull request from a fork cannot reach credentials.
- **Not covered by CI:** the database self-test needs a real Postgres branch and still runs on a Vercel preview (`GET /api/selftest`). Its answer starts with one sentence that names every outside service it did **not** call (timestamp authority, write-once storage, Encompass, identity provider, alert webhook); checks that could not run are counted apart from those that passed.

### Demo mode (mock only)
`LT_DEMO_MODE=on` is honoured only while `LT_ENCOMPASS_MODE=mock`. It allows:
- validate-only ingestion (nothing stored) for a signed-in role that may import, so the app's demo button works without embedding a key;
- one-click demo sign-in as a synthetic person at one of the two synthetic tenants (a database constraint refuses any other);
- `POST /api/encompass/mock-send`, which signs synthetic notifications with the mock key and sends them through the real verification path. At most 60 a day from one address and 500 in total, because each one adds events to a ledger that is never purged.

---

## 4. What is real and what is mocked

| Real | Mocked |
|---|---|
| Postgres schema, roles, RLS, triggers, hash chain, checkpoints, retention, API keys, rate limits, audit | The Encompass API and webhook sender (`server/encompass/mock.js`) |
| Signature verification, validation, SSRF allowlist, OAuth client logic, queue, backoff, dead-letter, reconciliation logic | Encompass credentials and signing keys (the mock key is derived from the master key) |
| Field encryption, pseudonymization, redaction | All loan data (synthetic, deterministic) |
| Preview self-test against the real database | Encompass field ids (placeholders until an institution confirms them) |
| The synthetic dataset stored in Postgres, read through `/api/data`; analytics and reconstruction computed on the server | Users: the synthetic employees people act as in the demo. The actions themselves are stored and chained for real ([ACTIONS.md](ACTIONS.md)) |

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

A design for the hosting side (private network, managed keys, separate migration credentials, write-once storage, alarms) is in
[INFRASTRUCTURE.md](INFRASTRUCTURE.md). It is Terraform code that has not been deployed, so every item below is still open.

| Area | Needed |
|---|---|
| Keys | Managed KMS with envelope encryption, separate keys per purpose and tenant, documented rotation (the field-key id rotation path exists) |
| Runtime credentials | Remove owner credentials from the runtime; run migrations from CI with a separate secret |
| Pipeline | Signed commits and required reviews on `main`; deploy to production only from a protected branch; SBOM and build provenance |
| People | Test OIDC sign-in with a real Okta, Entra ID or Auth0 tenant; test passkeys with real devices; sign-out at the provider; approval authority limits for SSO users (today every review they record waits for a second approval) |
| Actions | A staff list that links SSO and passkey accounts to approval limits: until then their reviews stay proposals that nobody can confirm; notifications for approvers |
| Ingestion | mTLS or IP allowlisting for partners; a managed queue; an edge rate limiter |
| Evidence | Switch on timestamps and write-once storage and test them against the real services (built, off by default: [EVIDENCE.md](EVIDENCE.md)); a contract with a timestamp authority; archive the PDF reports |
| Monitoring | Checks more often than daily, an external uptime monitor, an on-call arrangement beyond one person, a log export tested with a real SIEM |
| Assurance | Independent penetration test, SOC 2 Type II program, vendor risk documentation |
| Vendor | Agreement and API access with ICE Mortgage Technology; confirmation of the open questions above |
| Legal | Review of the mapping, retention periods and the adverse-action timing report by qualified counsel |
