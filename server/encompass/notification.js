// Strict validation of Encompass webhook notifications and API responses.
// Notification shape per ICE's documented example:
//   { eventId, eventTime, eventType, meta: { userId, instanceId, resourceId, resourceType, resourceRef } }
// resourceRef is never followed (SSRF); the loan is always fetched from the allowlisted API host by its GUID.

export const GUID_RE = /^\{?[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}\}?$/;
export const EVENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/; // ICE's own example id is not a strict UUID
export const INSTANCE_RE = /^[A-Za-z0-9_-]{3,40}$/;
const EVENT_TYPES = new Set(["create", "update", "change", "submit", "move", "lock", "unlock", "delete", "milestone"]);
const TOP_KEYS = new Set(["eventId", "eventTime", "eventType", "meta"]);
const META_KEYS = new Set(["userId", "instanceId", "resourceId", "resourceType", "resourceRef"]);

export function validateNotification(n, { now = Date.now(), maxAgeSeconds = 900, maxFutureSkewSeconds = 120 } = {}) {
  const errors = [];
  if (!n || typeof n !== "object" || Array.isArray(n)) return { ok: false, code: "invalid_notification", errors: ["root must be an object"] };
  for (const k of Object.keys(n)) if (!TOP_KEYS.has(k)) errors.push(`unexpected field ${k.slice(0, 40)}`);
  const m = n.meta;
  if (!m || typeof m !== "object" || Array.isArray(m)) errors.push("meta must be an object");
  else for (const k of Object.keys(m)) if (!META_KEYS.has(k)) errors.push(`unexpected meta field ${k.slice(0, 40)}`);
  if (typeof n.eventId !== "string" || !EVENT_ID_RE.test(n.eventId)) errors.push("eventId invalid");
  if (typeof n.eventType !== "string" || !EVENT_TYPES.has(n.eventType.toLowerCase())) errors.push("eventType not supported");
  const t = typeof n.eventTime === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?(Z|[+-]\d{2}:\d{2})$/.test(n.eventTime) ? Date.parse(n.eventTime) : NaN;
  if (!Number.isFinite(t)) errors.push("eventTime invalid");
  if (m && typeof m === "object") {
    if (m.resourceType !== "Loan") errors.push("resourceType must be Loan");
    if (typeof m.resourceId !== "string" || !GUID_RE.test(m.resourceId)) errors.push("resourceId must be a loan GUID");
    if (typeof m.instanceId !== "string" || !INSTANCE_RE.test(m.instanceId)) errors.push("instanceId invalid");
    if (m.userId != null && (typeof m.userId !== "string" || m.userId.length > 128)) errors.push("userId invalid");
    if (m.resourceRef != null && (typeof m.resourceRef !== "string" || m.resourceRef.length > 300)) errors.push("resourceRef invalid");
  }
  if (errors.length) return { ok: false, code: "invalid_notification", errors };
  const ageSeconds = (now - t) / 1000;
  if (ageSeconds > maxAgeSeconds) return { ok: false, code: "stale_event", errors: [`event is ${Math.round(ageSeconds)}s old (limit ${maxAgeSeconds}s)`] };
  if (-ageSeconds > maxFutureSkewSeconds) return { ok: false, code: "future_event", errors: ["eventTime is in the future"] };
  return {
    ok: true,
    value: {
      eventId: n.eventId, eventTime: new Date(t).toISOString(), eventType: n.eventType.toLowerCase(),
      instanceId: m.instanceId, loanGuid: m.resourceId, userId: m.userId ?? null,
    },
  };
}

// ---- API response validation (field reader, milestones, conditions, event history)
export function validateFieldReader(body) {
  if (!Array.isArray(body) || body.length > 500) throw new Error("fieldReader: expected an array");
  const out = {};
  for (const f of body) {
    if (!f || typeof f !== "object" || typeof f.fieldId !== "string" || f.fieldId.length > 80) throw new Error("fieldReader: bad item");
    const v = f.value;
    if (v != null && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") throw new Error("fieldReader: bad value");
    out[f.fieldId] = v == null || v === "" ? null : String(v).slice(0, 500);
  }
  return out;
}

export function validateMilestones(body) {
  if (!Array.isArray(body) || body.length > 100) throw new Error("milestones: expected an array");
  return body.map((m) => {
    if (!m || typeof m !== "object") throw new Error("milestones: bad item");
    return {
      name: typeof m.milestoneName === "string" ? m.milestoneName.slice(0, 80) : null,
      doneIndicator: m.doneIndicator === true,
      completedAt: typeof m.completedDate === "string" && !Number.isNaN(Date.parse(m.completedDate)) ? new Date(Date.parse(m.completedDate)).toISOString() : null,
      userId: typeof m.loanAssociate?.id === "string" ? m.loanAssociate.id.slice(0, 128) : null,
      roleName: typeof m.loanAssociate?.roleName === "string" ? m.loanAssociate.roleName.slice(0, 80) : null,
    };
  });
}

// Conditions: only status and category are kept. Titles and comments can contain borrower details and are dropped.
export function validateConditions(body) {
  if (!Array.isArray(body) || body.length > 1000) throw new Error("conditions: expected an array");
  return body.map((c) => {
    if (!c || typeof c !== "object") throw new Error("conditions: bad item");
    return {
      status: typeof c.status === "string" ? c.status.slice(0, 40) : "unknown",
      category: typeof c.category === "string" ? c.category.slice(0, 40) : "unspecified",
      priorTo: typeof c.priorTo === "string" ? c.priorTo.slice(0, 40) : null,
      statusDate: typeof c.statusDate === "string" && !Number.isNaN(Date.parse(c.statusDate)) ? new Date(Date.parse(c.statusDate)).toISOString() : null,
    };
  });
}

export function validateEventHistory(body) {
  const items = Array.isArray(body) ? body : Array.isArray(body?.events) ? body.events : null;
  if (!items || items.length > 1000) throw new Error("event history: expected an array");
  return items.map((e) => ({
    eventId: typeof e?.eventId === "string" && EVENT_ID_RE.test(e.eventId) ? e.eventId : null,
    eventTime: typeof e?.eventTime === "string" && !Number.isNaN(Date.parse(e.eventTime)) ? new Date(Date.parse(e.eventTime)).toISOString() : null,
    eventType: typeof e?.eventType === "string" ? e.eventType.toLowerCase().slice(0, 20) : null,
    instanceId: typeof e?.meta?.instanceId === "string" && INSTANCE_RE.test(e.meta.instanceId) ? e.meta.instanceId : null,
    loanGuid: typeof e?.meta?.resourceId === "string" && GUID_RE.test(e.meta.resourceId) ? e.meta.resourceId : null,
    resourceType: e?.meta?.resourceType ?? null,
  })).filter((e) => e.eventId && e.eventTime && e.instanceId && e.loanGuid && e.resourceType === "Loan");
}
