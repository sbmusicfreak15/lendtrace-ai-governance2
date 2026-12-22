// Sends one synthetic lending event to LendTrace, reads it back and checks the ledger.
// Written from the API reference (/#/docs/api) and /v1/openapi.json. Needs Node 20 or later and no packages.
//
//   LENDTRACE_URL=https://<deployment> \
//   LENDTRACE_API_KEY=<integration key> \
//   LENDTRACE_READER_KEY=<reader key, optional: reads the event back and verifies the chain> \
//   node examples/ingest-event.mjs
//
// Synthetic data only: do not send real borrower information.
import { randomUUID } from "node:crypto";

const base = (process.env.LENDTRACE_URL ?? "http://localhost:4173").replace(/\/+$/, "");
const writeKey = process.env.LENDTRACE_API_KEY;
const readKey = process.env.LENDTRACE_READER_KEY;
if (!writeKey) { console.error("Set LENDTRACE_API_KEY to an integration key."); process.exit(2); }

/** Sends a request. Retries dropped connections, 429, 500 and 503, waiting for Retry-After when it is given. */
async function request(method, path, { key, body, headers = {}, attempts = 4 } = {}) {
  for (let attempt = 1; ; attempt++) {
    let response = null;
    try {
      response = await fetch(base + path, {
        method,
        headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      if (attempt === attempts) throw new Error(`${method} ${path}: no response (${error.message})`);
    }
    if (response && (![429, 500, 503].includes(response.status) || attempt === attempts)) {
      const isJson = response.headers.get("content-type")?.startsWith("application/json");
      const data = isJson ? await response.json() : null;
      if (response.ok) return { data, headers: response.headers };
      const e = data?.error;
      const problems = (e?.details ?? []).map((d) => `\n  ${d.index === undefined ? "" : `event ${d.index}, `}${d.field}: ${d.message}`).join("");
      throw new Error(`${method} ${path}: HTTP ${response.status} ${e?.code ?? ""} ${e?.message ?? ""} (request ${e?.requestId ?? "unknown"})${problems}`);
    }
    const seconds = Number(response?.headers.get("retry-after")) || 2 ** (attempt - 1);
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
}

const runId = randomUUID().slice(0, 8);
const event = {
  eventId: `EXAMPLE-${runId}`, // unique across all your source systems
  eventType: "final_decision",
  occurredAt: new Date(Date.now() - 60_000).toISOString(),
  sourceSystem: "Example LOS",
  sourceRecordId: `FD-${runId}`,
  actor: "EMP-101",
  actorRole: "underwriter",
  department: "Consumer Lending",
  loanId: `LN-EXAMPLE-${runId}`,
  finalDecision: "approved",
  reasonCodes: [],
  summary: "Synthetic example decision",
};

try {
  // One key per logical request. The retries inside request() reuse it, so the event cannot be stored twice.
  const sent = await request("POST", "/v1/events", { key: writeKey, body: { events: [event] }, headers: { "Idempotency-Key": randomUUID() } });
  const { appended, results } = sent.data;
  for (const r of results.rejected) console.error(`Rejected ${r.sourceEventId}:`, r.errors);
  const [stored] = results.accepted;
  if (!stored) process.exit(1);
  console.log(`Stored ${stored.sourceEventId} as ${stored.id}, sequence ${stored.sequence} (${appended} appended)`);
  if (stored.duplicate && stored.matchesStored === false) console.warn("This id was already used for different content; the first version was kept.");

  if (!readKey) console.log("Set LENDTRACE_READER_KEY to read the event back and verify the chain.");
  else {
    const { data: { event: found } } = await request("GET", `/v1/events/${encodeURIComponent(stored.id)}`, { key: readKey });
    if (found.hash !== stored.hash) throw new Error("The stored event has a different hash from the one returned when it was sent");
    console.log(`Read back ${found.type} for ${found.subjectRef}, hash ${found.hash.slice(0, 16)}…`);

    const { data: { verification } } = await request("GET", "/v1/chain/verification", { key: readKey });
    if (!verification.ok) throw new Error(`The chain is broken at sequence ${verification.firstBadSequence}: ${verification.reason}`);
    console.log(`Chain verified: ${verification.eventsChecked} events, head at sequence ${verification.headSequence}`);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
