# LendTrace public API (v1)

**Status:** prototype. Synthetic data only. Not production-secure, not certified, and not a compliance determination.

- Readable reference with a "try it" form: `/#/docs/api` on any deployment
- Machine-readable contract: `/v1/openapi.json` (OpenAPI 3.1), also in the repository as [openapi.json](openapi.json)
- Example client: [`examples/ingest-event.mjs`](../examples/ingest-event.mjs)

This file covers what the reference does not: how the API is built, how to run it and how to change it.

## Operations

| Method and path | Scope | integration | reader | system_admin |
|---|---|:-:|:-:|:-:|
| `POST /v1/events` | `events:write` | yes | | yes |
| `GET /v1/events`, `GET /v1/events/{eventId}` | `events:read` | | yes | yes |
| `GET /v1/chain/verification`, `GET /v1/chain/checkpoint` | `chain:read` | | yes | yes |
| `GET /v1/subjects/{subjectRef}/evidence` | `evidence:read` | | yes | yes |
| `GET /v1/connector` | `connector:read` | | yes | yes |
| `GET /v1/keys`, `POST /v1/keys`, `POST /v1/keys/{keyId}/rotate`, `POST /v1/keys/{keyId}/revoke` | `keys:admin` | | | yes |
| `GET /v1/key` | any valid key | yes | yes | yes |
| `GET /v1/schema`, `GET /v1/openapi.json` | no key | | | |

`/api/v1/*` is the same API. `/api/schema` still works and is served by the same function. `/api/ingest` works as before, except that it now reports conflicts (see "Repeated ids"), and shares validation, the ledger and duplicate detection with `POST /v1/events`. The new endpoint is stricter: it refuses unknown fields, wrong types, over-long values, repeated JSON keys and timestamps without a time zone.

## First key

Someone with database owner access creates the first administrator key (Neon SQL editor):

```sql
SELECT lt.create_api_key('crfcu', 'system_admin', 'First administrator');
```

It is shown once. Use it to create the other keys through the API, then keep it out of integrations:

```bash
curl -X POST https://<deployment>/v1/keys \
  -H "Authorization: Bearer $LENDTRACE_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"role":"integration","label":"LOS feed","expiresInDays":365}'
```

A signed-in system administrator can do the same under **Administration → API keys**. It needs administrator access (a written reason, 60 minutes), and every change is recorded in the admin audit trail. Demo sessions cannot manage keys, because any visitor can open one. `/v1` accepts API keys only and never reads the session cookie.

## How it works

| Part | Where |
|---|---|
| One Vercel function; `vercel.json` rewrites `/v1/*`, `/api/v1/*` and `/api/schema` to it | `api/v1.js` |
| Routes, authentication, scopes, limits, error shape | `server/publicApi.js` |
| Database access | `server/publicApiStore.js` |
| Validation shared with `/api/ingest` | `server/ingest.js`, `shared/eventSchema.js` |
| Key administration | `server/apiKeysAdmin.js` |
| Contract | `shared/openapi.js` (source), `docs/openapi.json` (generated) |
| Schema | `db/migrations/007_public_api.sql` |

**Order of checks:** per-IP limit, API key, role scope, per-key limit, then parameters and body. The institution always comes from the key. Every query runs under row-level security for that institution. The API never reads cookies and sends no CORS headers, so pages on other sites cannot use it from a browser.

**Idempotency.** `POST /v1/events` takes a lock on (institution, API key family, `Idempotency-Key`), then stores the response in the same transaction as the events. A parallel request with the same key waits, then returns the stored response. If the first request fails, nothing is stored and the next one runs. The body is compared by the SHA-256 of its canonical JSON. Records keep a hash of the caller's key, last 24 hours and are purged by later writes and by the daily worker. Key administration refuses `Idempotency-Key`, because replaying a response would mean storing a secret.

**Pagination.** Cursors hold a ledger sequence number and a MAC over the institution, order and filters. The sequence is assigned under a per-institution lock that is held until commit, so an event never appears behind a cursor that has already passed.

**Rotation.** An institution can have 50 active keys, counting rotated ones that still work. At the limit, only a rotation with `overlapSeconds` 0 is accepted, because it replaces the key at once. Rotating issues a successor and gives the old key an expiry (24 hours by default, 0 to 7 days). Expired keys stop on every endpoint, including the older ones, because `lt.auth_api_key` reports them as revoked. A key and its successors share one rate limit and one set of idempotency keys.

**Limits** (fixed one-minute windows): 600 requests per IP, 120 per key (1 to 6,000 when set on the key), 10 per institution for chain verification and evidence packages together, one at a time (a second one answers 429). Bodies: 512 KB and 500 events; 4 KB for key administration.

**Verification modes.** `GET /v1/chain/verification` recomputes every event (`mode=full`, the default) or only the events after the newest good signed checkpoint (`mode=incremental`). `lastFullPass` says when the scheduled pass over every event last finished and how far it reached. What each check detects, and what it does not, is in one table in [EVIDENCE.md](EVIDENCE.md), section 2. A checkpoint is signed within seconds of every write.

**Repeated ids.** A repeated `eventId` never overwrites. When its content differs, `matchesStored` is false here, and `POST /api/ingest` lists it under `conflicts` (409 when there was nothing else in the request). The audit trail records it even when the sender may not be told.

**Evidence packages** contain what the server ledger, connector and audit trail hold about one subject. They do not include the synthetic demo dataset shown in the workspace (`lt.ds_*`), protected-class monitoring data or free-text summaries. The `sha256` detects accidental change to a saved copy. It is not a signature.

## Known limits

- A full chain verification and an evidence package recompute the institution's whole ledger. If that does not fit into 40 seconds the answer is 503 `ledger_too_large`; `mode=incremental` still works, but there is then no evidence package.
- A key without `events:read` is not told whether a repeated `eventId` matches the stored event, unless that key (or a rotation of it) sent the original. Events stored before migration 016 have no recorded sender, so for them only keys with `events:read` are told.
- Fixed windows allow a short burst across a window boundary of up to twice the limit.
- An `eventId` counts as a repeat only within the same `sourceSystem`.
- Events with `source` `app` are actions people took in LendTrace. The API returns who did what kind of action, the subject and the hashes, but not what was written (`payload.contentWithheld`), because colleagues' access to it depends on their role and a key has none of those limits.
- A duplicate `eventId` with a different summary only is not flagged, because summaries are encrypted.
- Vercel can answer before the function does (outage, body over 4.5 MB). Those answers do not have the documented error shape.
- No IP allowlist, mTLS or request signing yet.

## Changing the API

1. Change `shared/openapi.js` and the code together, then run `node scripts/build-openapi.mjs`.
2. Run `npm test`. `tests/public-api.test.mjs` validates the document against the official OpenAPI 3.1 schema, checks that routes, scopes and parameters match the implementation, and checks every response it receives against the documented schema. Undocumented statuses and fields fail.
3. Adding optional request fields, new response fields or new error codes is compatible. Removing or renaming anything needs `/v2`.

The tests that use a database run only when `DATABASE_URL` points to localhost. They create throwaway institutions named `pt_*`.

To run the example against a local server:

```bash
npm run serve   # applies the rewrites and headers from vercel.json
LENDTRACE_URL=http://localhost:4173 LENDTRACE_API_KEY=<integration key> LENDTRACE_READER_KEY=<reader key> node examples/ingest-event.mjs
```

No new environment variables are needed.
