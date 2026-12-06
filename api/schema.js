// GET /api/schema — machine-readable event schema (lendtrace.event.v1).
import { SCHEMA_VERSION, EVENT_TYPES, FIELDS, KNOWN_SYSTEMS } from "../shared/eventSchema.js";
export default function handler(req, res) {
  res.setHeader("cache-control", "public, max-age=300");
  res.status(200).json({ schema: SCHEMA_VERSION, eventTypes: EVENT_TYPES, fields: FIELDS, registeredSystems: KNOWN_SYSTEMS, notes: ["confidence values are rejected unless confidenceDefinition is supplied", "duplicate detection uses eventId, or sourceSystem + sourceRecordId + eventType"] });
}
