// LendTrace ingestion event schema (v1). Shared by the browser importer and the serverless /api/ingest endpoint.
// Plain JavaScript so it runs without a build step in Vercel functions.

export const SCHEMA_VERSION = "lendtrace.event.v1";

export const EVENT_TYPES = [
  "application_received", "ai_model_execution", "document_analysis", "automated_recommendation", "human_review",
  "human_override", "policy_evaluation", "exception_approval", "final_decision", "adverse_action_notice",
  "compliance_ai_interaction", "model_update", "vendor_approval", "risk_alert", "investigation_finding",
  "corrective_action", "unauthorized_ai_alert",
];
/** Types only LendTrace itself writes, for actions people take in the app. They can be read, not sent. */
export const APP_EVENT_TYPES = ["record_correction", "user_action", "workspace_reset"];

export const KNOWN_SYSTEMS = {
  "AIS-001": ["2.3", "2.4", "2.5"], "AIS-002": ["5.1", "5.2"], "AIS-003": ["3.0", "3.1"], "AIS-004": ["1.8", "1.9"],
  "AIS-005": [], "AIS-006": [], "AIS-007": ["2025.05"], "AIS-008": [], "AIS-009": ["2026.01"], "AIS-010": [], "AIS-011": ["4.0"],
  "AIS-012": [], "AIS-013": [], "AIS-014": [], "AIS-015": [],
};

export const FIELDS = [
  { name: "eventId", required: false, type: "string", note: "Source-unique id; used for duplicate detection when present" },
  { name: "eventType", required: true, type: "enum", note: "One of EVENT_TYPES" },
  { name: "occurredAt", required: true, type: "ISO-8601 timestamp", note: "When the event happened in the source system" },
  { name: "sourceSystem", required: true, type: "string", note: "Originating system name" },
  { name: "sourceRecordId", required: true, type: "string", note: "Identifier in the source system" },
  { name: "actor", required: true, type: "string", note: "Employee id or system identity" },
  { name: "actorRole", required: true, type: "string", note: "Role of the actor (underwriter, system, ai_system, ...)" },
  { name: "department", required: true, type: "string", note: "Business department" },
  { name: "loanId", required: false, type: "string", note: "Related application id (required for loan decision event types)" },
  { name: "systemId", required: false, type: "string", note: "AI system id from the inventory (required for AI event types)" },
  { name: "modelVersion", required: false, type: "string", note: "Model version string; must be registered for the system" },
  { name: "recommendation", required: false, type: "string", note: "Original recommendation" },
  { name: "finalDecision", required: false, type: "string", note: "approved | declined | counteroffer | withdrawn" },
  { name: "reasonCodes", required: false, type: "string[] or ';'-separated", note: "Source-provided reason codes" },
  { name: "confidence", required: false, type: "number", note: "Only if provided by source; requires confidenceDefinition" },
  { name: "confidenceDefinition", required: false, type: "string", note: "What the confidence value means" },
  { name: "policyVersion", required: false, type: "string", note: "Applicable policy version id" },
  { name: "summary", required: false, type: "string", note: "Human-readable description" },
];

// Length limits applied by the public API (POST /v1/events): characters per string, items per list.
export const EVENT_LIMITS = { default: 200, summary: 4000, confidenceDefinition: 500, reasonCodes: 50, reasonCode: 100 };

const LOAN_TYPES = ["application_received", "ai_model_execution", "human_review", "human_override", "policy_evaluation", "exception_approval", "final_decision", "adverse_action_notice"];
const AI_TYPES = ["ai_model_execution", "document_analysis", "automated_recommendation", "compliance_ai_interaction"];
const FINALS = ["approved", "declined", "counteroffer", "withdrawn"];

const MAX_LENGTH = { summary: 4000, confidenceDefinition: 1000 }; // every other text field: 300 characters
const MAX_REASON_CODES = 50;
// Control characters and unpaired surrogates cannot be stored as JSON text in Postgres.
const UNSTORABLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const scalar = (v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const realDay = (s) => { const [y, m, d] = s.slice(0, 10).split("-").map(Number); const t = new Date(Date.UTC(y, m - 1, d)); return y >= 1900 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };

export function validateEvent(raw, ctx = {}) {
  const errors = [];
  const e = {};
  for (const { name } of FIELDS) {
    const v = raw[name];
    if (v == null || name === "reasonCodes") continue;
    const max = MAX_LENGTH[name] ?? 300;
    if (!scalar(v)) errors.push({ field: name, message: "Must be a single value, not an object or list" });
    else if (String(v).length > max) errors.push({ field: name, message: `Longer than ${max} characters` });
    else if (UNSTORABLE.test(String(v))) errors.push({ field: name, message: "Contains characters that cannot be stored" });
  }
  if (errors.length) return { ok: false, errors };
  const str = (k) => (raw[k] == null ? "" : String(raw[k]).trim());
  for (const f of FIELDS) {
    const v = raw[f.name];
    if (f.required && (v == null || String(v).trim() === "")) errors.push({ field: f.name, message: "Required field is missing" });
  }
  const type = str("eventType");
  if (type && !EVENT_TYPES.includes(type)) errors.push({ field: "eventType", message: `Unsupported event type '${type}'` });
  const occ = str("occurredAt");
  const ts = Date.parse(occ);
  if (occ && (!/^\d{4}-\d{2}-\d{2}/.test(occ) || isNaN(ts) || !realDay(occ))) errors.push({ field: "occurredAt", message: "Invalid timestamp (expected ISO-8601)" });
  const now = ctx.now ?? Date.now();
  if (!isNaN(ts) && ts > now + 5 * 60_000) errors.push({ field: "occurredAt", message: "Timestamp is in the future" });
  if (LOAN_TYPES.includes(type) && !str("loanId")) errors.push({ field: "loanId", message: `loanId is required for ${type}` });
  const sys = str("systemId");
  if (AI_TYPES.includes(type) && !sys) errors.push({ field: "systemId", message: `systemId is required for ${type}` });
  const known = ctx.knownSystems || KNOWN_SYSTEMS;
  if (sys && !Object.hasOwn(known, sys)) errors.push({ field: "systemId", message: `Unknown AI system '${sys}' (register it in the AI System Inventory first)` });
  const mv = str("modelVersion");
  if (sys && mv && Object.hasOwn(known, sys) && known[sys].length && !known[sys].includes(mv)) errors.push({ field: "modelVersion", message: `Unknown model version '${mv}' for ${sys}` });
  const fd = str("finalDecision");
  if (fd && !FINALS.includes(fd)) errors.push({ field: "finalDecision", message: `finalDecision must be one of ${FINALS.join(", ")}` });
  if (type === "final_decision" && !fd) errors.push({ field: "finalDecision", message: "finalDecision is required for final_decision events" });
  let conf = null;
  if (raw.confidence != null && String(raw.confidence).trim() !== "") {
    conf = Number(raw.confidence);
    if (!isFinite(conf)) errors.push({ field: "confidence", message: "confidence must be numeric" });
    if (!str("confidenceDefinition")) errors.push({ field: "confidenceDefinition", message: "confidence supplied without a definition; LendTrace will not store undefined confidence values" });
  }
  const lid = str("loanId");
  if (lid && ctx.loanExists && !ctx.loanExists(lid)) errors.push({ field: "loanId", message: `Unknown application '${lid}'` });
  let reasons = raw.reasonCodes;
  if (typeof reasons === "string") reasons = reasons.split(/[;|]/).map((s) => s.trim()).filter(Boolean);
  if (reasons != null && !Array.isArray(reasons)) errors.push({ field: "reasonCodes", message: "reasonCodes must be an array or ';'-separated string" });
  if (Array.isArray(reasons) && (reasons.length > MAX_REASON_CODES || reasons.some((r) => typeof r !== "string" || r.length > 300 || UNSTORABLE.test(r)))) errors.push({ field: "reasonCodes", message: `reasonCodes must be at most ${MAX_REASON_CODES} text values of up to 300 characters` });
  if (errors.length) return { ok: false, errors };
  Object.assign(e, {
    eventId: str("eventId") || undefined, type, at: ts, sourceSystem: str("sourceSystem"), sourceRecordId: str("sourceRecordId"),
    actor: str("actor"), actorRole: str("actorRole"), department: str("department"), loanId: lid || undefined, systemId: sys || undefined,
    modelVersion: mv || undefined, recommendation: str("recommendation") || undefined, finalDecision: fd || undefined,
    reasonCodes: reasons || undefined, confidence: conf, confidenceDefinition: str("confidenceDefinition") || undefined,
    policyVersion: str("policyVersion") || undefined, summary: str("summary") || `${type} from ${str("sourceSystem")}`,
  });
  return { ok: true, errors: [], event: e };
}

// eventId is unique only within its source, so the source is part of the key. JSON keeps the parts unambiguous.
export function dedupeKey(e) {
  return e.eventId ? "id:" + JSON.stringify([e.sourceSystem, e.eventId]) : "src:" + JSON.stringify([e.sourceSystem, e.sourceRecordId, e.type]);
}

export const SAMPLE_JSON = [
  { eventId: "LOS-90001", eventType: "final_decision", occurredAt: "2026-11-30T18:22:00Z", sourceSystem: "LOS (simulated)", sourceRecordId: "FD-90001", actor: "EMP-101", actorRole: "underwriter", department: "Consumer Lending", loanId: "LN-DEMO-1001", finalDecision: "declined", reasonCodes: ["R01"], policyVersion: "POL-CL-3.2", summary: "Backfilled final decision (sample)" },
  { eventId: "UIQ-77120", eventType: "ai_model_execution", occurredAt: "2026-11-30T18:01:00Z", sourceSystem: "UnderwriteIQ API (simulated)", sourceRecordId: "EXE-77120", actor: "UnderwriteIQ Consumer Credit", actorRole: "ai_system", department: "Consumer Lending", loanId: "LN-DEMO-1006", systemId: "AIS-001", modelVersion: "2.4", recommendation: "decline", reasonCodes: "R05;R03", confidence: 541, confidenceDefinition: "Vendor risk score 0–1000 (higher = lower risk); not a probability", summary: "Late-arriving model execution record (sample)" },
  { eventId: "BAD-1", eventType: "model_score", occurredAt: "yesterday", sourceSystem: "Unknown", sourceRecordId: "X1", actor: "svc", actorRole: "system", department: "Consumer Lending" },
  { eventId: "UIQ-77121", eventType: "ai_model_execution", occurredAt: "2026-11-30T18:05:00Z", sourceSystem: "UnderwriteIQ API (simulated)", sourceRecordId: "EXE-77121", actor: "UnderwriteIQ Consumer Credit", actorRole: "ai_system", department: "Consumer Lending", loanId: "LN-DEMO-1001", systemId: "AIS-001", modelVersion: "9.9", recommendation: "approve", confidence: 0.92 },
];
