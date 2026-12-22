# Log export format (`lendtrace.log.v1`)

`GET /api/ops?op=export` returns one institution's records as newline-delimited JSON, for a SIEM or an archive. The reader pulls; LendTrace does not push.

## Request

```bash
curl -sD headers.txt "https://<site>/api/ops?op=export&stream=audit&limit=500&cursor=$CURSOR" \
  -H "authorization: Bearer $LENDTRACE_KEY"
```

| Parameter | Meaning |
|---|---|
| `stream` | `audit` (default), `ledger`, `alerts` or `signin` |
| `cursor` | Where to continue: the value from the previous response. Leave it out to start at the beginning. A cursor is encrypted, and works only for your institution and one stream. Treat it as opaque |
| `limit` | 1 to 1000, default 500 |
| `since` | Optional `2026-12-01` or `2026-12-01T00:00:00Z`: skip older records on a first load |

The key must have the role `system_admin`, and it decides the institution; there is no parameter for it. Platform-wide records are not included. The limit is 60 requests a minute for each IP address.

## Response

Content type `application/x-ndjson`, one JSON object per line, oldest first. An empty body means there is nothing new.

| Header | Meaning |
|---|---|
| `x-lendtrace-next-cursor` | Always present. Store it once the page is safely written, and send it next time |
| `x-lendtrace-has-more` | `true`: ask again now. `false`: wait, then ask again with the new cursor |
| `x-lendtrace-schema` | `lendtrace.log.v1` |

Records appear **60 seconds after they are written**. Database ids are given out before a transaction finishes, so without the delay a reader could step over a record that finishes late.

Errors are ordinary JSON: `400` (`unknown_stream`, `invalid_cursor`, `invalid_limit`, `invalid_since`), `401`, `403` (wrong role, or a credential without an institution), `429`.

If a page is fetched twice, it contains the same records. Use `id` to drop repeats.

## Fields

Every record has all of these. A field without a value is `null`, and `data` is an empty object.

| Field | Type | Meaning |
|---|---|---|
| `schema` | string | `lendtrace.log.v1` |
| `id` | string | Unique and permanent. For `ledger` it is `ledger-<seq>`. For `audit` and `alerts` it is opaque, for example `audit-5f0c9a4be21d7730c8e4a19b`: it carries no order and no count, because those rows are numbered across all institutions and the numbers would show how busy the others are. Use the order in which records arrive |
| `time` | string | When it was recorded: UTC, ISO 8601, milliseconds |
| `tenant` | string | Institution id |
| `stream` | string | `audit`, `ledger`, `alerts` or `signin` |
| `action` | string | What happened, see below |
| `outcome` | string | `success`, `failure` or `unknown` |
| `severity` | string | `info`, `warning`, `error` or `critical` |
| `actor` | string or null | Who: `key:<prefix>`, `instance:<id>`, `cron`, or a person's id in `signin`. Never a key itself |
| `source` | string or null | Channel or system it came through |
| `subject` | string or null | Pseudonymous loan reference |
| `requestId` | string or null | Connects records from one request |
| `message` | string or null | Text for people. The wording can change: match on `action` |
| `data` | object | Fields particular to the stream |

### `audit`: ingestion decisions and operator actions

`action` is `accepted`, `processed`, `duplicate`, `info` (all `success`), `retry`, `rejected` (`failure`, `warning`), `error` or `dead` (`failure`, `error`). `source` is `webhook`, `api`, `worker`, `reconcile`, `admin` or `mock`. Requests rejected before the institution was known, such as an unknown key, belong to no institution and are not exported.

### `ledger`: proof that evidence was recorded

One record for each ledger event. `action` is the event type, such as `final_decision`. `data` holds `seq`, `eventId`, `occurredAt`, `hash`, `prevHash` and `hashVersion` (2: the hash also covers the recording time; 1: an event from before that was added). The content of the event is left out.

`data.seq` **is** consecutive for each institution. Two checks are worth automating in the SIEM: a missing `seq`, and a `prevHash` that differs from the `hash` before it. Because this copy is outside LendTrace, it is independent evidence if the ledger is ever altered.

### `alerts`: operational alerts about this institution

`action` is `opened`, `notified`, `delivery_failed`, `recovered` or `recovery_notified`. `data` holds `alertId`, an opaque id which connects the records of one alert, and `kind`, such as `ledger_verification` or `dead_letters`. Match on `kind`. Alerts caused only by demo visitors are not exported.

### `signin`: sign-ins with an organization's account or a passkey

`action` is `signed_in` or `refused`; `source` is `oidc` or `passkey`. `actor` is the person's LendTrace id, or `null` for someone who was refused and never had access. `data` holds `reason`, `networkHash`, `agentHash`, `country`, `region` and `signals` (`new_location`, `unusual_hour`). The hashes are keyed: equal values mean the same address or browser family. Refusals before the institution was known, and demo sign-ins, are not exported.

## Example

```json
{"schema":"lendtrace.log.v1","id":"ledger-2","time":"2026-12-22T17:31:21.629Z","tenant":"crfcu","stream":"ledger","action":"automated_recommendation","outcome":"success","severity":"info","actor":null,"source":"encompass","subject":"LP-4erqs34-peh46i8","requestId":null,"message":"Ledger event 2 appended","data":{"seq":2,"eventId":"enc:LP-4erqs34-peh46i8:automated_recommendation:d578f111a015603b","occurredAt":"2026-11-27T17:31:21.624Z","hash":"19880c1dc4253a1b2a0f072fd3ca67d2dad9c191b8d72f0571ba8ee06e21106d","prevHash":"10f18e6bd760161893daf8bac67ca40cb83be341f7cfbb2a74380334f9d1bd71","hashVersion":2}}
```

## Promises and limits

- Changing `LT_MASTER_KEY` changes the opaque ids and makes stored cursors invalid (`invalid_cursor`). Start again with `since` set to the time of the last record you have, and expect that day's `audit` and `alerts` records to repeat under new ids.
- Fields can be added to `lendtrace.log.v1`. Renaming one, removing one or changing its meaning gets a new schema name.
- Identifiers and free text pass through the same redaction as the application's logs.
- The first export for a key and stream in each hour is itself recorded in `audit`. Refused exports are not.
- Audit records are deleted after their retention period (`lt.retention_policies`). Export at least that often.
- Not included: application logs from the hosting platform, the admin audit trail, demo sign-ins, and actions in the browser demo.
- The format is LendTrace's own. It has not been tested with a particular SIEM product, and most need a small mapping to their field names.
