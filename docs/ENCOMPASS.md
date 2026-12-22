# Connecting a real Encompass instance

The connector runs in **mock** mode by default. This guide covers moving one institution to **live** mode.
Steps marked *(institution)* need the lender's Encompass administrator.

## 1. Prerequisites
- **Developer Connect access:**
  - A Developer Connect account and an API key (client ID and secret) issued for the lender's Encompass instance. *(institution)*
  - ICE's documentation states that **lenders use the `password` grant** (a dedicated API user) and **ISV partners use `client_credentials`**. Both use scope `lp`.
  - For a lender-hosted deployment, create a dedicated, least-privilege Encompass API user with a persona limited to reading loans, milestones and conditions. *(institution)*
- **Field confirmation:** the decision fields in `server/encompass/fields.js` are placeholders (`CX.LT.*`). For each one, the administrator confirms which standard or custom field holds it, using the V3 Get Field Schema / custom field settings APIs. *(institution)*
- **Vendor and legal:** a vendor-risk review, a data-processing agreement and a legal review of the mapping. *(institution)*

## 2. Database setup (run as the database owner, in the Neon SQL editor)
```sql
-- 1. The tenant
INSERT INTO lt.tenants (id, name) VALUES ('acme_cu', 'Acme Credit Union');

-- 2. Map the Encompass instance to the tenant (subscription id comes from step 4)
INSERT INTO lt.encompass_instances (instance_id, tenant_id, environment, subscription_id, is_mock)
VALUES ('BE11223344', 'acme_cu', 'prod', '<subscription id>', false);

-- 3. Keys for operators and readers (each value is shown once; store it in a password manager)
SELECT lt.create_api_key('acme_cu', 'system_admin', 'Acme operator');
SELECT lt.create_api_key('acme_cu', 'reader', 'Acme dashboard');
```

## 3. Environment variables (Vercel → Settings → Environment Variables; mark every secret **Sensitive**)

| Name | Value | Secret |
|---|---|---|
| `LT_MASTER_KEY` | Random string of 48 or more characters; a new one per environment | Yes |
| `LT_ENCOMPASS_MODE` | `live` | No |
| `LT_ENCOMPASS_ENABLED` | `true` (`false` disables the connector, after a redeploy) | No |
| `LT_ENCOMPASS_INSTANCE_ID` | e.g. `BE11223344` | No |
| `LT_ENCOMPASS_GRANT_TYPE` | `password` (lender) or `client_credentials` (ISV) | No |
| `LT_ENCOMPASS_CLIENT_ID` / `LT_ENCOMPASS_CLIENT_SECRET` | From Developer Connect | Yes |
| `LT_ENCOMPASS_USERNAME` / `LT_ENCOMPASS_PASSWORD` | API user (password grant only) | Yes |
| `LT_ENCOMPASS_SIGNING_KEYS` | `{"<subscription id>": ["<signing key>"]}`. Add a second key during rotation. | Yes |
| `LT_ENCOMPASS_API_HOST` | `api.elliemae.com` (or `int.api.ellielabs.com` for ICE's integration environment); any other host is refused | No |
| `LT_ENCOMPASS_ENVIRONMENT` | Expected `Elli-Environment` value, e.g. `prod` | No |
| `LT_WEBHOOK_MAX_AGE_SECONDS` | Freshness window, default 900 | No |
| `CRON_SECRET` | Random 32+ characters; lets Vercel Cron call the worker and reconciliation | Yes |
| `LT_DEMO_MODE` | Leave unset in live mode (it is ignored there anyway) | No |

`DATABASE_URL` and the related variables come from the Neon integration. Do not edit them by hand.

## 4. Subscribe to webhooks *(Developer Connect, institution)*
- **Endpoint:** create a subscription for resource **Loan**, events `update` (and `create` if wanted), pointing to `https://<your-domain>/api/encompass/webhook`.
- **Signing key:** record the subscription id and signing key in `LT_ENCOMPASS_SIGNING_KEYS` and in `lt.encompass_instances.subscription_id`. Notifications are refused until both are set.
- **Limits:** ICE caps subscriptions at 25 per lender and attributes at 50 per subscription.

## 5. Test before go-live
1. **Health:** `GET /api/health` should show `database.reachable: true` and `connectedAs: lt_app`.
2. **Sample loan:** update a test loan in Encompass and confirm the webhook returns 202 (Encompass event history), then check `GET /api/connector` with the reader key:
   - the receipt and job appear;
   - ledger events appear under a pseudonymized loan reference;
   - any evidence gaps are listed.
3. **Bad signature:** send a notification with a wrong signature. It should get a 401, recorded in the audit feed.
4. **Kill switch:** `POST /api/connector {"enabled": false, "scope": "tenant"}` with the system_admin key. Webhooks should now get 503, which makes Encompass retry. Re-enable afterwards.
5. **Reconciliation:** `GET /api/jobs/reconcile` with the system_admin key should report `alreadyReceived` for delivered events.
6. **Verification:** confirm chain verification is `ok` and a signed checkpoint exists.

## 6. Operating
- **Scheduled jobs:**
  - Vercel Cron runs the worker (retries and checkpoints) and reconciliation daily (Hobby-plan limit).
  - On a paid plan, schedule the worker every 5 minutes.
- **Dead letters:** they appear in the status feed. A re-enqueue command is not built yet. After the cause is fixed, the next Encompass event for that loan creates a new job, and because event ids derive from the facts, nothing already stored is duplicated.
- **Key rotation:**
  - Signing keys: add the new key next to the old one, switch the subscription, then remove the old key.
  - Field encryption: set `LT_FIELD_KEY_ID` to a new id. Old ciphertexts remain readable because each one records its key id.

## Fields Encompass cannot supply through this connector
- AI model executions outside the AUS (vendor models come through their own feeds).
- Model confidence values. AUS results are categorical, and LendTrace never invents a score.
- Reviewer free-text rationale (not requested, to minimize personal data).
- Protected-class monitoring data (not requested by this connector).
