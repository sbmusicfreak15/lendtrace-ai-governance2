// POST /api/ingest — demonstration ingestion endpoint.
// Validates events against lendtrace.event.v1, enforces an ingestion role server-side, detects in-batch
// duplicates and returns SHA-256 content hashes. Stateless: nothing is persisted (prototype boundary).
import { createHash } from "node:crypto";
import { validateEvent, dedupeKey, SCHEMA_VERSION } from "../shared/eventSchema.js";

const ALLOWED_ROLES = new Set(["integration", "system_admin"]);
const TENANTS = new Set(["crfcu", "hcb"]);
const MAX_EVENTS = 500;

function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}

export default async function handler(req, res) {
  res.setHeader("cache-control", "no-store");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "method_not_allowed", message: "Use POST with a JSON body { events: [...] }" });
  const role = String(req.headers["x-lendtrace-role"] || "");
  const tenant = String(req.headers["x-lendtrace-tenant"] || "");
  if (!ALLOWED_ROLES.has(role)) return res.status(403).json({ error: "forbidden", message: `Role '${role || "none"}' may not ingest events. Allowed: ${[...ALLOWED_ROLES].join(", ")}.` });
  if (!TENANTS.has(tenant)) return res.status(400).json({ error: "unknown_tenant", message: "x-lendtrace-tenant must identify a registered tenant (crfcu or hcb in the demo)." });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { return res.status(400).json({ error: "invalid_json" }); } }
  const events = Array.isArray(body) ? body : body?.events;
  if (!Array.isArray(events) || events.length === 0) return res.status(400).json({ error: "no_events", message: "Body must be an array of events or { events: [...] }" });
  if (events.length > MAX_EVENTS) return res.status(413).json({ error: "too_many_events", max: MAX_EVENTS });
  const seen = new Set(); const accepted = []; const rejected = [];
  events.forEach((raw, i) => {
    const r = validateEvent(raw || {}, {});
    if (!r.ok) return rejected.push({ index: i, eventId: raw?.eventId ?? null, errors: r.errors });
    const key = dedupeKey(r.event);
    if (seen.has(key)) return rejected.push({ index: i, eventId: r.event.eventId ?? null, errors: [{ field: "eventId", message: "Duplicate within request" }] });
    seen.add(key);
    const record = { tenant, ...r.event, provenance: "source_system", ingestedAt: Date.now() };
    accepted.push({ index: i, eventId: r.event.eventId ?? null, type: r.event.type, contentHash: createHash("sha256").update(canonical(record)).digest("hex") });
  });
  return res.status(rejected.length && !accepted.length ? 422 : 202).json({ schema: SCHEMA_VERSION, tenant, received: events.length, accepted: accepted.length, rejected: rejected.length, results: { accepted, rejected }, note: "Prototype endpoint: validated and hashed but not persisted. Synthetic data only." });
}
