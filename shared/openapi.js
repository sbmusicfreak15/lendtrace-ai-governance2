// OpenAPI 3.1 description of the public API. This module is the source; `node scripts/build-openapi.mjs` writes the same
// document to docs/openapi.json, the API serves it at /v1/openapi.json and the docs page renders it.
// tests/public-api.test.mjs validates it and checks the implementation against it.
import { APP_EVENT_TYPES, EVENT_LIMITS, EVENT_TYPES, FIELDS, SCHEMA_VERSION } from "./eventSchema.js";

export const SCOPES_BY_ROLE = Object.freeze({
  integration: ["events:write"],
  reader: ["events:read", "chain:read", "evidence:read", "connector:read"],
  system_admin: ["events:write", "events:read", "chain:read", "evidence:read", "connector:read", "keys:admin"],
});

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const int = (description, extra = {}) => ({ type: "integer", description, ...extra });
const bool = (description) => ({ type: "boolean", description });
const time = (description) => str(description, { format: "date-time" });
const orNull = (s) => ({ ...s, type: [s.type, "null"] });
// Every property is required unless listed as optional, and nothing undocumented may appear.
const obj = (properties, { optional = [], description } = {}) => ({ type: "object", ...(description ? { description } : {}), additionalProperties: false, required: Object.keys(properties).filter((k) => !optional.includes(k)), properties });
const list = (items, description) => ({ type: "array", description, items });
const sha = (description) => str(description, { pattern: "^[0-9a-f]{64}$" });

const HASH_A = "5c3f0b8f6f0d6f4c0a51d3a4a2b7c9e1f0d2c4b6a8e0f1d3c5b7a9e8f6d4c2b0";
const HASH_B = "9a1e7d5c3b2f4e6d8c0b1a3f5e7d9c2b4a6f8e0d1c3b5a7f9e2d4c6b8a0f1e3d";
const REQ = "req_5f2c9a1b7d3e4f60";
const EVENT_INPUT = {
  eventId: "LOS-90001", eventType: "final_decision", occurredAt: "2026-11-30T18:22:00Z", sourceSystem: "LOS", sourceRecordId: "FD-90001", actor: "EMP-101",
  actorRole: "underwriter", department: "Consumer Lending", loanId: "LN-DEMO-1001", finalDecision: "declined", reasonCodes: ["R01"], policyVersion: "POL-CL-3.2",
};
const EVENT = {
  id: "api:aaaabbbbccccddddaaaabbbbccccdddd", sequence: 42, type: "final_decision", occurredAt: "2026-11-30T18:22:00.000Z", recordedAt: "2026-12-01T09:14:07.512Z",
  source: "api", subjectRef: "LN-DEMO-1001",
  payload: { eventId: "LOS-90001", type: "final_decision", at: 1796062920000, sourceSystem: "LOS", sourceRecordId: "FD-90001", actor: "EMP-101", actorRole: "underwriter", department: "Consumer Lending", loanId: "LN-DEMO-1001", finalDecision: "declined", reasonCodes: ["R01"], policyVersion: "POL-CL-3.2", confidence: null, schema: SCHEMA_VERSION },
  encryptedFields: ["summary"], previousHash: HASH_A, hash: HASH_B, hashVersion: 2,
};
const VERIFICATION = { ok: true, mode: "full", fromSequence: 1, eventsChecked: 42, headSequence: 42, headHash: HASH_B, firstBadSequence: null, reason: null };
const FULL_PASS = { completedAt: "2026-12-01T06:20:31.000Z", throughSequence: 40 };
const CHECKPOINT = { sequence: 40, hash: HASH_A, createdAt: "2026-12-01T06:15:02.101Z", signatureValid: true, matchesChain: true };
const CHECKPOINTS = { count: 12, all: true, failedCount: 0, failed: [], reviewedCount: 0, reviewed: [] };
const KEY = {
  keyId: "0b8f5a1e-3c52-4a77-9d53-6c1c2f1f7a10", prefix: "aaaa1111bbbb", role: "integration", label: "LOS feed", isDemo: false, status: "active", rateLimitPerMinute: null,
  createdAt: "2026-12-01T09:00:00.000Z", createdBy: "key:bbbb2222cccc", lastUsedAt: null, expiresAt: null, revokedAt: null, revokedBy: null, rotatedFrom: null, rotatedTo: null,
};
const OLD_KEY = { ...KEY, keyId: "7d1f7c52-98aa-4f0e-8a3b-2f9d0c5e6b11", prefix: "0a1b2c3d4e5f", status: "retiring", expiresAt: "2026-12-02T09:00:00.000Z", rotatedTo: KEY.keyId };

const eventInput = () => {
  const properties = {};
  for (const f of FIELDS) {
    const base = { description: f.note };
    if (f.name === "confidence") properties[f.name] = { type: "number", ...base };
    else if (f.name === "reasonCodes") properties[f.name] = { type: "array", ...base, maxItems: EVENT_LIMITS.reasonCodes, items: { type: "string", minLength: 1, maxLength: EVENT_LIMITS.reasonCode } };
    else properties[f.name] = { type: "string", ...base, minLength: 1, maxLength: EVENT_LIMITS[f.name] ?? EVENT_LIMITS.default };
  }
  properties.eventId.description = "Id of this event in your systems. Must be unique within its sourceSystem: a repeated id is treated as the same event";
  properties.eventType = { type: "string", enum: EVENT_TYPES, description: "What happened. The current list is also at /v1/schema" };
  properties.occurredAt = { type: "string", format: "date-time", maxLength: EVENT_LIMITS.default, description: "When it happened in the source system: RFC 3339 with a time zone, at most five minutes in the future" };
  properties.finalDecision = { type: "string", enum: ["approved", "declined", "counteroffer", "withdrawn"], description: "Required for final_decision events" };
  properties.reasonCodes.description = "Reason codes supplied by the source";
  properties.summary.description = "Human-readable description. Encrypted before it is stored and never returned by this API";
  return {
    type: "object", additionalProperties: false, required: FIELDS.filter((f) => f.required).map((f) => f.name), properties,
    description: "One observed event. loanId is also required for loan decision event types, systemId for AI event types, and confidenceDefinition whenever confidence is sent. systemId and modelVersion must be registered (see /v1/schema).",
  };
};

const schemas = {
  Error: obj({
    error: obj({
      code: str("Stable machine-readable code. Branch on this, not on the message"), message: str("Explanation for a person. The wording may change"),
      requestId: str("Quote this when you report a problem. Same value as the x-request-id header"),
      details: list(obj({ index: int("Position of the event in the request, for ingestion errors"), field: str("The field, parameter or event property. Empty when the problem is the whole value"), message: str("What is wrong with it") }, { optional: ["index"] }), "Field-level problems, when there are any"),
    }, { optional: ["details"] }),
  }, { description: "Every error from this API has this shape." }),
  EventInput: eventInput(),
  IngestRequest: { type: "object", additionalProperties: false, required: ["events"], properties: { events: { type: "array", minItems: 1, maxItems: 500, items: ref("EventInput"), description: "1 to 500 events" } } },
  IngestResult: obj({
    requestId: str("Request id. In a replayed response this is the id of the original request"), schema: str("Event schema version"), received: int("Events in the request"),
    appended: int("Events added to the ledger by this request"), duplicates: int("Events whose id was already in the ledger"), rejected: int("Events that failed validation and were not stored"),
    results: obj({
      accepted: list(obj({
        index: int("Position in the request"), sourceEventId: orNull(str("Your eventId")), id: str("The event's id in the LendTrace ledger; use it with GET /v1/events/{eventId}"),
        sequence: int("Position in your institution's ledger", { minimum: 1 }), hash: sha("Hash of the ledger entry. Left out together with matchesStored"), duplicate: bool("True when this id was already stored; nothing was added"),
        matchesStored: bool("False when a duplicate id arrived with different content (the encrypted summary is not compared). The first version is kept: send a correction as a new event with a new eventId. Left out for a duplicate when the key has no events:read scope and did not send the original, because the answer would reveal stored content. The institution's audit trail records the conflict either way"),
      }, { optional: ["hash", "matchesStored"] })),
      rejected: list(obj({ index: int("Position in the request"), sourceEventId: orNull(str("Your eventId")), errors: list(obj({ field: str("Field name"), message: str("What is wrong") })) })),
    }),
  }),
  Event: obj({
    id: str("Ledger id of the event"), sequence: int("Position in your institution's ledger, starting at 1 with no gaps", { minimum: 1 }), type: str("Event type", { enum: [...EVENT_TYPES, ...APP_EVENT_TYPES] }),
    occurredAt: time("When it happened in the source system"), recordedAt: time("When LendTrace appended it"), source: str("How it reached LendTrace", { enum: ["encompass", "api", "app", "selftest"] }),
    subjectRef: orNull(str("The application the event is about: your loanId, or a pseudonym for Encompass loans")),
    payload: { type: "object", description: "The event as stored, without encrypted fields. Its properties depend on the source and event type. For actions people took in the app (source app) it says which action it was, by whom and with which hashes; what they wrote is not returned (contentWithheld)", additionalProperties: true },
    encryptedFields: list({ type: "string" }, "Names of fields stored encrypted and left out of payload"), previousHash: sha("Hash of the entry before it (64 zeros for the first)"), hash: sha("SHA-256 computed by the database over this entry and previousHash"),
    hashVersion: int("What the hash covers. 2: everything above, including recordedAt. 1: events stored before version 2 existed; recordedAt is not covered", { enum: [1, 2] }),
  }),
  EventPage: obj({
    events: list(ref("Event"), "Events in sequence order"),
    page: obj({ order: str("Sort order used", { enum: ["asc", "desc"] }), limit: int("Page size used"), hasMore: bool("True when more matching events existed at the time of the request"), nextCursor: orNull(str("Pass as cursor to continue. With order=asc it is also set on the last page, so you can poll it for new events")) }),
  }),
  EventEnvelope: obj({ event: ref("Event") }),
  Verification: obj({
    ok: bool("True when every event checked matched its hash and link, and every signed checkpoint still holds. fromSequence says which events were checked"),
    mode: str("full: every event was recomputed now. incremental: only events after the newest good signed checkpoint were; an edit to an older event that leaves its stored hash alone is not seen", { enum: ["full", "incremental"] }), fromSequence: int("First event that was recomputed", { minimum: 1 }), eventsChecked: int("Entries checked"), headSequence: int("Last sequence that verified"), headHash: sha("Hash at headSequence"),
    firstBadSequence: orNull(int("First entry, or checkpoint position, that failed")), reason: orNull(str("Why it failed")),
  }),
  Checkpoint: obj({
    sequence: int("Ledger position the checkpoint covers"), hash: sha("Chain hash at that position"), createdAt: time("When it was written"),
    signatureValid: bool("True when the checkpoint's MAC verifies with LendTrace's key, which is never stored in the database"), matchesChain: bool("True when the ledger still has this hash at this position"),
  }),
  Checkpoints: obj({
    count: int("Checkpoints this check looked at"), all: bool("True when that is every checkpoint there is. An incremental check, and the checkpoint route, look at the newest 500"),
    failedCount: int("Checkpoints that no longer match and have not been reviewed. Verification fails while there are any"), failed: list({ type: "integer" }, "Their positions, the first 100"),
    reviewedCount: int("Failed checkpoints closed by the owner after an investigation"), reviewed: list({ type: "integer" }, "Their positions, the last 100"),
  }, { description: "Signed checkpoints, not only the latest. One is written after every write" }),
  FullPass: obj({ completedAt: time("When the pass ended"), throughSequence: int("Last event it covered") }, { description: "The scheduled job re-verifies every event in passes that can take several days on a large ledger. This is the last pass that finished without a failure" }),
  ChainVerification: obj({ verifiedAt: time("When the check ran"), verification: ref("Verification"), lastFullPass: { oneOf: [ref("FullPass"), { type: "null" }], description: "Last complete scheduled pass, or null" }, checkpoint: { oneOf: [ref("Checkpoint"), { type: "null" }], description: "Latest signed checkpoint, or null when none has been written yet" }, checkpoints: ref("Checkpoints") }),
  CheckpointStatus: obj({ checkpoint: { oneOf: [ref("Checkpoint"), { type: "null" }], description: "Latest signed checkpoint, or null when none has been written yet" }, checkpoints: ref("Checkpoints"), headSequence: int("Current end of the ledger"), eventsSinceCheckpoint: int("Entries the checkpoint does not cover yet") }),
  EvidencePackage: obj({
    package: obj({
      format: str("Package format", { const: "lendtrace.evidence.v1" }), tenant: str("Your institution's id"), subjectRef: str("The subject requested"), generatedAt: time("When it was generated"),
      generatedBy: str("The API key prefix that asked for it"), requestId: str("Request id"), asOfSequence: int("Ledger position the package was read at"), eventCount: int("Ledger events about the subject"),
      truncated: bool("True when only the first events are included (at most 500, or 3 MB); list the rest with GET /v1/events?subjectRef="), events: list(ref("Event"), "Oldest first"),
      integrity: obj({ verification: ref("Verification"), lastFullPass: { oneOf: [ref("FullPass"), { type: "null" }] }, checkpoint: { oneOf: [ref("Checkpoint"), { type: "null" }] }, checkpoints: ref("Checkpoints") }, { description: "State of the whole chain when the package was made" }),
      connector: obj({
        receipts: list(obj({ eventId: str("Notification id"), type: str("Notification type"), eventTime: time("When the source sent it"), receivedAt: time("When LendTrace received it"), source: str("webhook, reconcile or mock") }), "Notifications received (up to 200)"),
        jobs: list(obj({ receiptEventId: str("Notification id"), status: str("Processing status"), attempts: int("Attempts so far"), updatedAt: time("Last change"), gaps: list(obj({ field: str("Field"), message: str("What was not supplied") }), "Evidence the source did not supply") }), "Processing of those notifications (up to 200)"),
      }),
      auditTrail: list(obj({ at: time("When"), channel: str("Channel"), decision: str("Outcome"), reason: str("Reason") }), "Ingest decisions about the subject and earlier exports of its evidence (up to 200)"),
      legalHold: obj({ active: bool("True while a legal hold covers the subject"), since: orNull(time("Start of the oldest active hold")) }),
      limitations: list({ type: "string" }, "What the package does not show"),
    }),
    sha256: sha("SHA-256 of the package object serialized as RFC 8785 canonical JSON. Detects accidental changes to a saved copy; it is not a signature"),
  }),
  KeyIntrospection: obj({
    keyId: str("Key id", { format: "uuid" }), prefix: str("Public part of the key"), tenant: str("Institution the key belongs to"), role: str("Role", { enum: Object.keys(SCOPES_BY_ROLE) }), scopes: list({ type: "string" }, "What the role may do"),
    label: str("Label given at creation"), isDemo: bool("True for a demo key"), createdAt: time("Created"), expiresAt: orNull(time("When it stops working, or null")), lastUsedAt: orNull(time("Previous use, updated at most once a minute")),
    rotated: bool("True when a successor exists: switch to it before expiresAt"), rateLimit: obj({ requests: int("Requests allowed per window"), windowSeconds: int("Window length") }),
  }),
  ConnectorStatus: obj({
    mode: str("mock uses synthetic data only", { enum: ["mock", "live"] }), enabled: bool("True when both switches are on"), enabledByDeployment: bool("Deployment switch"), enabledInDatabase: bool("Database switch (global and institution)"),
    jobs: obj({ queued: int("Waiting"), processing: int("In progress"), retry: int("Failed, will be retried"), done: int("Finished"), dead: int("Gave up") }), deadLetters: int("Notifications that need attention"),
    receipts: obj({ count: int("Notifications received"), lastReceivedAt: orNull(time("Most recent")) }),
  }),
  EventSchema: obj({
    schema: str("Schema version"), eventTypes: list({ type: "string" }), fields: list(obj({ name: str("Field"), required: bool("Required"), type: str("Type"), note: str("Meaning") })),
    registeredSystems: { type: "object", description: "AI system id to its registered model versions (empty: any version)", additionalProperties: list({ type: "string" }) }, notes: list({ type: "string" }),
  }),
  ApiKey: obj({
    keyId: str("Key id", { format: "uuid" }), prefix: str("Public part of the key: lt_<prefix>_…"), role: str("Role", { enum: Object.keys(SCOPES_BY_ROLE) }), label: str("Label"), isDemo: bool("Demo key"),
    status: str("retiring means a successor exists and this key works until expiresAt", { enum: ["active", "retiring", "expired", "revoked"] }), rateLimitPerMinute: orNull(int("Own limit, or null for the default")),
    createdAt: time("Created"), createdBy: orNull(str("Who created it")), lastUsedAt: orNull(time("Last use, updated at most once a minute")), expiresAt: orNull(time("When it stops working, or null")),
    revokedAt: orNull(time("Revoked")), revokedBy: orNull(str("Who revoked it")), rotatedFrom: orNull(str("Key this one replaces", { format: "uuid" })), rotatedTo: orNull(str("Successor", { format: "uuid" })),
  }),
  ApiKeyList: obj({ keys: list(ref("ApiKey"), "Newest first, including revoked and expired keys") }),
  CreateKeyRequest: obj({
    role: str("What the key may do", { enum: Object.keys(SCOPES_BY_ROLE) }), label: str("Where the key is used", { minLength: 1, maxLength: 80 }), rateLimitPerMinute: orNull(int("Own request limit; omit for the default of 120", { minimum: 1, maximum: 6000 })),
    expiresInDays: orNull(int("Lifetime; omit for no expiry", { minimum: 1, maximum: 730 })),
  }, { optional: ["rateLimitPerMinute", "expiresInDays"] }),
  CreatedKey: obj({ key: ref("ApiKey"), secret: str("The complete API key. Shown once: only its hash is stored", { pattern: "^lt_[0-9a-f]{12}_[0-9a-f]{64}$" }) }),
  RotateKeyRequest: obj({ overlapSeconds: int("How long the old key keeps working, from 0 (stops now) to 604800 (7 days)", { minimum: 0, maximum: 604800, default: 86400 }) }, { optional: ["overlapSeconds"] }),
  RotatedKey: obj({ key: ref("ApiKey"), secret: str("The new API key. Shown once: only its hash is stored", { pattern: "^lt_[0-9a-f]{12}_[0-9a-f]{64}$" }), previousKey: ref("ApiKey") }),
  RevokeKeyRequest: obj({}, { description: "Empty object, or no body at all" }),
  RevokedKey: obj({ key: ref("ApiKey") }),
};

const headers = {
  RequestId: { description: "Id of this request; also in every error body", required: true, schema: { type: "string" } },
  RateLimitLimit: { description: "Requests allowed in the window that applied", schema: { type: "integer" } },
  RateLimitRemaining: { description: "Requests left in that window", schema: { type: "integer" } },
  RateLimitReset: { description: "Seconds until that window ends", schema: { type: "integer" } },
  RetryAfter: { description: "Seconds to wait before retrying", required: true, schema: { type: "integer" } },
  IdempotencyReplayed: { description: "true when this is the stored response to an earlier identical request. Sent when the request had an Idempotency-Key", schema: { type: "string", enum: ["true", "false"] } },
  Allow: { description: "Methods this path accepts", required: true, schema: { type: "string" } },
  WwwAuthenticate: { description: "Authentication scheme", required: true, schema: { type: "string" } },
};
const h = (name) => ({ $ref: `#/components/headers/${name}` });
const REQUEST_ID = { "x-request-id": h("RequestId") };
const QUOTA = { "ratelimit-limit": h("RateLimitLimit"), "ratelimit-remaining": h("RateLimitRemaining"), "ratelimit-reset": h("RateLimitReset") };

const errorResponse = (description, code, message, { extraHeaders = {}, details } = {}) => ({
  description, headers: { ...REQUEST_ID, ...QUOTA, ...extraHeaders },
  content: { "application/json": { schema: ref("Error"), example: { error: { code, message, requestId: REQ, ...(details ? { details } : {}) } } } },
});
const responses = {
  BadRequest: errorResponse("The request is malformed. Codes: invalid_request, invalid_parameter, invalid_path, invalid_cursor, invalid_json, invalid_encoding, duplicate_key, forbidden_key, too_deep, invalid_idempotency_key, idempotency_not_supported", "invalid_parameter", "A query or path parameter is not valid", { details: [{ field: "limit", message: "Must be a whole number from 1 to 100" }] }),
  Unauthorized: errorResponse("No usable API key. Codes: authentication_required, invalid_credentials, credential_revoked (also used for expired keys)", "invalid_credentials", "The API key is not valid", { extraHeaders: { "www-authenticate": h("WwwAuthenticate") } }),
  Forbidden: errorResponse("The key's role does not include the scope this operation needs. Code: insufficient_scope", "insufficient_scope", "This key's role does not include the scope events:read"),
  NotFound: errorResponse("Nothing with this id in your institution. The answer is the same when it exists in another institution. Code: not_found", "not_found", "No event with this id in your institution's ledger"),
  MethodNotAllowed: errorResponse("The path exists but not with this method. Code: method_not_allowed", "method_not_allowed", "Use GET", { extraHeaders: { allow: h("Allow") } }),
  TooLarge: errorResponse("Codes: payload_too_large (over 512 KB, or 4 KB for key administration), too_many_events (over 500)", "too_many_events", "Send at most 500 events per request"),
  UnsupportedMediaType: errorResponse("The Content-Type is not application/json. Code: unsupported_media_type", "unsupported_media_type", "Content-Type must be application/json"),
  RateLimited: errorResponse("Over a rate limit. Code: rate_limited", "rate_limited", "Too many requests. Wait for the number of seconds in Retry-After", { extraHeaders: { "retry-after": h("RetryAfter") } }),
  InternalError: errorResponse("Unexpected failure. Code: internal_error", "internal_error", "Something went wrong. Quote the request id if you report it"),
  Unavailable: errorResponse("The database is unreachable or the request took too long. Codes: service_unavailable, ledger_too_large (a full verification did not fit into one request)", "service_unavailable", "The service is temporarily unavailable. Retry after a short wait"),
};
const r = (name) => ({ $ref: `#/components/responses/${name}` });

const ok = (description, schema, example, extraHeaders = {}) => ({ description, headers: { ...REQUEST_ID, ...QUOTA, ...extraHeaders }, content: { "application/json": { schema: ref(schema), example } } });
const body = (schema, example, required = true) => ({ required, content: { "application/json": { schema: ref(schema), example } } });
const query = (name, description, schema) => ({ name, in: "query", description, required: false, schema });
const pathParam = (name, description, example, schema = {}) => ({ name, in: "path", required: true, description, schema: { type: "string", ...schema }, example });
const op = ({ scope, ...o }, success, errors = {}) => ({
  ...o, ...(scope === "public" ? { security: [] } : { security: [{ apiKey: [] }], "x-required-scope": scope ?? "none" }),
  responses: { ...success, "400": r("BadRequest"), ...(scope === "public" ? {} : { "401": r("Unauthorized"), ...(scope ? { "403": r("Forbidden") } : {}), "429": r("RateLimited"), "503": r("Unavailable") }), "405": r("MethodNotAllowed"), ...errors, "500": r("InternalError") },
});
const conflict = (description, code, message) => errorResponse(description, code, message);

export const openapi = {
  openapi: "3.1.0",
  jsonSchemaDialect: "https://json-schema.org/draft/2020-12/schema",
  info: {
    title: "LendTrace API", version: "1.0.0", summary: "Send lending evidence to LendTrace and read it back with its integrity status.",
    description: "Portfolio prototype. Send synthetic data only: do not send real borrower information. The API records and returns evidence; it does not decide whether a lending decision was lawful.",
  },
  servers: [{ url: "/", description: "The LendTrace deployment that serves this document" }],
  security: [{ apiKey: [] }],
  tags: [
    { name: "Events", description: "Append events to your institution's ledger and read them back" },
    { name: "Integrity", description: "Check the hash chain and its signed checkpoints" },
    { name: "Evidence", description: "Everything recorded about one application" },
    { name: "Connector", description: "State of the Encompass connector" },
    { name: "Keys", description: "Inspect the calling key and administer your institution's keys" },
    { name: "Reference", description: "Machine-readable descriptions. No key needed" },
  ],
  paths: {
    "/v1/events": {
      post: op({ operationId: "ingestEvents", scope: "events:write", tags: ["Events"], summary: "Send events",
        description: "Appends up to 500 events. Valid events are stored even when others in the request are rejected, so check results.rejected. Sending the same event twice is safe: an id already in the ledger is reported as a duplicate and not added again.",
        parameters: [{ name: "Idempotency-Key", in: "header", required: false, description: "A unique value per logical request, such as a UUID. Repeating the request with the same key and body within 24 hours returns the original response; the same key with a different body is refused with 409. Only 202 responses are remembered.", schema: { type: "string", minLength: 1, maxLength: 255, pattern: "^[\\x21-\\x7e]+$" }, example: "7b0c2f6e-5d2a-4f3b-9f59-1f0f0f2d7a55" }],
        requestBody: body("IngestRequest", { events: [EVENT_INPUT] }) },
      { "202": ok("At least one event was accepted or was already stored", "IngestResult", { requestId: REQ, schema: SCHEMA_VERSION, received: 1, appended: 1, duplicates: 0, rejected: 0, results: { accepted: [{ index: 0, sourceEventId: "LOS-90001", id: EVENT.id, sequence: 42, hash: HASH_B, duplicate: false, matchesStored: true }], rejected: [] } }, { "idempotency-replayed": h("IdempotencyReplayed") }) },
      { "409": conflict("The Idempotency-Key was used before with a different body. Code: idempotency_key_reused", "idempotency_key_reused", "This Idempotency-Key was already used with a different request body"), "413": r("TooLarge"), "415": r("UnsupportedMediaType"),
        "422": errorResponse("Every event failed validation and nothing was stored. Code: all_events_rejected", "all_events_rejected", "None of the 1 event(s) passed validation; nothing was stored", { details: [{ index: 0, field: "finalDecision", message: "finalDecision is required for final_decision events" }] }) }),
      get: op({ operationId: "listEvents", scope: "events:read", tags: ["Events"], summary: "List events",
        description: "Pages through your ledger in sequence order. Pages stay stable while events are being added: nothing is repeated or skipped. A cursor works only with the key's institution, order and filters it was issued for; it does not expire. To follow the ledger, read with order=asc and keep requesting the latest nextCursor.",
        parameters: [
          query("type", "Only this event type", { type: "string", enum: [...EVENT_TYPES, ...APP_EVENT_TYPES] }), query("source", "Only events that arrived this way", { type: "string", enum: ["encompass", "api", "app", "selftest"] }),
          query("subjectRef", "Only events about this application", { type: "string", minLength: 1, maxLength: 200 }), query("occurredFrom", "Only events that happened at or after this time", { type: "string", format: "date-time" }),
          query("occurredTo", "Only events that happened before this time", { type: "string", format: "date-time" }), query("order", "Sort order by ledger sequence: desc is newest first", { type: "string", enum: ["asc", "desc"], default: "desc" }),
          query("limit", "Page size", { type: "integer", minimum: 1, maximum: 100, default: 50 }), query("cursor", "nextCursor from the previous page", { type: "string" }),
        ] },
      { "200": ok("One page of events", "EventPage", { events: [EVENT], page: { order: "desc", limit: 50, hasMore: false, nextCursor: null } }) }),
    },
    "/v1/events/{eventId}": { get: op({ operationId: "getEvent", scope: "events:read", tags: ["Events"], summary: "Get one event", description: "Returns one ledger entry by its ledger id.", parameters: [pathParam("eventId", "Ledger id: results.accepted[].id when you sent it, or id in a list", EVENT.id, { minLength: 1, maxLength: 200 })] },
      { "200": ok("The event", "EventEnvelope", { event: EVENT }) }, { "404": r("NotFound") }) },
    "/v1/chain/verification": { get: op({ operationId: "verifyChain", scope: "chain:read", tags: ["Integrity"], summary: "Verify the hash chain", description: "Recomputes every hash and link in your institution's ledger and checks every signed checkpoint. On a very large ledger use mode=incremental, which recomputes only the events after the newest good signed checkpoint and relies on the scheduled passes (lastFullPass) for older ones. Your institution may make 10 of these requests a minute, shared with evidence packages, and run one at a time. This is tamper evidence, not proof that the recorded facts are true.",
        parameters: [query("mode", "What to recompute", { type: "string", enum: ["full", "incremental"], default: "full" })] },
      { "200": ok("Result of the check. A broken chain is also a 200: read verification.ok", "ChainVerification", { verifiedAt: "2026-12-01T09:15:00.000Z", verification: VERIFICATION, lastFullPass: FULL_PASS, checkpoint: CHECKPOINT, checkpoints: CHECKPOINTS }) }) },
    "/v1/chain/checkpoint": { get: op({ operationId: "getCheckpoint", scope: "chain:read", tags: ["Integrity"], summary: "Get the latest checkpoint", description: "Checks the newest signed checkpoints and returns the latest one, without rechecking the chain. A checkpoint is written within seconds of every write, and by the daily job if one is missing." },
      { "200": ok("Latest checkpoint and how far the ledger has moved since", "CheckpointStatus", { checkpoint: CHECKPOINT, checkpoints: CHECKPOINTS, headSequence: 42, eventsSinceCheckpoint: 2 }) }) },
    "/v1/subjects/{subjectRef}/evidence": { get: op({ operationId: "getEvidence", scope: "evidence:read", tags: ["Evidence"], summary: "Get an evidence package", description: "Collects what the server ledger holds about one application: events, chain status, connector receipts, known gaps, audit trail and legal hold. Each export is written to the audit trail. Your institution may make 10 of these requests a minute, shared with chain verification, and run one at a time.", parameters: [pathParam("subjectRef", "The loanId you sent, or the pseudonym of an Encompass loan. Percent-encode it", "LN-DEMO-1001", { minLength: 1, maxLength: 200 })] },
      { "200": ok("The package and its checksum", "EvidencePackage", { package: {
        format: "lendtrace.evidence.v1", tenant: "crfcu", subjectRef: "LN-DEMO-1001", generatedAt: "2026-12-01T09:16:00.000Z", generatedBy: "key:aaaa1111bbbb", requestId: REQ, asOfSequence: 42, eventCount: 1, truncated: false, events: [EVENT],
        integrity: { verification: VERIFICATION, lastFullPass: FULL_PASS, checkpoint: CHECKPOINT, checkpoints: CHECKPOINTS }, connector: { receipts: [], jobs: [] }, auditTrail: [], legalHold: { active: false, since: null }, limitations: ["Lists what LendTrace received for this subject. A missing record does not show that something did not happen."] }, sha256: HASH_A }) }, { "404": r("NotFound") }) },
    "/v1/connector": { get: op({ operationId: "getConnector", scope: "connector:read", tags: ["Connector"], summary: "Get connector status", description: "Shows whether the Encompass connector is on and what is waiting or stuck for your institution." },
      { "200": ok("Connector status", "ConnectorStatus", { mode: "mock", enabled: true, enabledByDeployment: true, enabledInDatabase: true, jobs: { queued: 0, processing: 0, retry: 0, done: 12, dead: 1 }, deadLetters: 1, receipts: { count: 13, lastReceivedAt: "2026-12-01T08:59:10.000Z" } }) }) },
    "/v1/key": { get: op({ operationId: "getKey", tags: ["Keys"], summary: "Inspect the calling key", description: "Returns the institution, role, scopes and limit of the key you call with. Works with any valid key, so it is a good first request." },
      { "200": ok("The calling key", "KeyIntrospection", { keyId: KEY.keyId, prefix: KEY.prefix, tenant: "crfcu", role: "integration", scopes: ["events:write"], label: "LOS feed", isDemo: false, createdAt: KEY.createdAt, expiresAt: null, lastUsedAt: null, rotated: false, rateLimit: { requests: 120, windowSeconds: 60 } }) }) },
    "/v1/keys": {
      get: op({ operationId: "listKeys", scope: "keys:admin", tags: ["Keys"], summary: "List API keys", description: "Lists your institution's keys. Secrets and hashes are never returned." }, { "200": ok("Keys", "ApiKeyList", { keys: [KEY] }) }),
      post: op({ operationId: "createKey", scope: "keys:admin", tags: ["Keys"], summary: "Create an API key", description: "Returns the new key once. Store it in a secrets manager: it cannot be shown again. An institution can have 50 active keys. Idempotency-Key is refused here, because replaying a response would mean storing the secret.", requestBody: body("CreateKeyRequest", { role: "integration", label: "LOS feed", expiresInDays: 365 }) },
        { "201": ok("The new key", "CreatedKey", { key: { ...KEY, expiresAt: "2027-12-01T09:00:00.000Z" }, secret: "lt_aaaa1111bbbb_" + "0".repeat(64) }) }, { "409": conflict("Too many active keys. Code: key_limit_reached", "key_limit_reached", "This institution already has 50 active keys; revoke one first"), "413": r("TooLarge"), "415": r("UnsupportedMediaType") }),
    },
    "/v1/keys/{keyId}/rotate": { post: op({ operationId: "rotateKey", scope: "keys:admin", tags: ["Keys"], summary: "Rotate an API key", description: "Issues a successor with the same role, label, limit and lifetime. The old key keeps working for the overlap (24 hours unless you say otherwise), then stops. Both share one rate limit. A key can be rotated once; rotate the successor next time.", parameters: [pathParam("keyId", "Key id from the list", KEY.keyId)], requestBody: body("RotateKeyRequest", { overlapSeconds: 86400 }, false) },
      { "201": ok("The successor and the retiring key", "RotatedKey", { key: { ...KEY, rotatedFrom: OLD_KEY.keyId }, secret: "lt_aaaa1111bbbb_" + "0".repeat(64), previousKey: OLD_KEY }) }, { "404": r("NotFound"), "409": conflict("The key cannot be rotated. Codes: key_not_active, key_already_rotated, key_limit_reached (50 active keys: use overlapSeconds 0, which replaces the key at once, or revoke one)", "key_already_rotated", "This key already has a successor; rotate the successor instead"), "413": r("TooLarge"), "415": r("UnsupportedMediaType") }) },
    "/v1/keys/{keyId}/revoke": { post: op({ operationId: "revokeKey", scope: "keys:admin", tags: ["Keys"], summary: "Revoke an API key", description: "Stops the key at once. Revoking a revoked key changes nothing. A key can revoke itself.", parameters: [pathParam("keyId", "Key id from the list", KEY.keyId)], requestBody: body("RevokeKeyRequest", {}, false) },
      { "200": ok("The revoked key", "RevokedKey", { key: { ...KEY, status: "revoked", revokedAt: "2026-12-01T10:00:00.000Z", revokedBy: "key:bbbb2222cccc" } }) }, { "404": r("NotFound"), "413": r("TooLarge"), "415": r("UnsupportedMediaType") }) },
    "/v1/schema": { get: op({ operationId: "getEventSchema", scope: "public", tags: ["Reference"], summary: "Get the event schema", description: "Event types, fields and registered AI systems. Also available at /api/schema." },
      { "200": ok("The event schema", "EventSchema", { schema: SCHEMA_VERSION, eventTypes: ["final_decision"], fields: [FIELDS[1]], registeredSystems: { "AIS-001": ["2.3", "2.4", "2.5"] }, notes: ["confidence values are rejected unless confidenceDefinition is supplied"] }) }) },
    "/v1/openapi.json": { get: op({ operationId: "getOpenApi", scope: "public", tags: ["Reference"], summary: "Get this document", description: "The OpenAPI 3.1 description of the API." },
      { "200": { description: "OpenAPI document", headers: REQUEST_ID, content: { "application/json": { schema: { type: "object", required: ["openapi", "info", "paths"], properties: { openapi: { type: "string" }, info: { type: "object" }, paths: { type: "object" } } } } } } }) },
  },
  components: {
    securitySchemes: { apiKey: { type: "http", scheme: "bearer", bearerFormat: "lt_<prefix>_<secret>", description: "Per-institution API key. The key decides the institution and the role; a request cannot name another institution." } },
    schemas, headers, responses,
  },
};
