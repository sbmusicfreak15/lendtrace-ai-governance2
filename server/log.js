// Structured logging with redaction. Payload bodies are never logged; every field passes through redact().

const SECRET_KEY = /(secret|token|password|passwd|authorization|signature|signing|cookie|apikey|api_key|private|credential|ssn|dob|birth|account|routing|card|name|email|phone|address|loanguid|loan_guid|resourceid|resource_id|resourceref|body|payload)/i;

const PATTERNS = [
  [/\blt_[0-9a-f]{12}_[0-9a-f]{20,}\b/gi, "lt_[api-key-redacted]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?/gi, "[guid]"],
  [/\b[0-9a-f]{32}\b/gi, "[hex32]"],
  [/\b\d{3}-\d{2}-\d{4}\b/g, "[ssn]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  [/https:\/\/[^\s"'/]*(?:hooks?|webhook)[^\s"']*/gi, "[webhook-url]"],
  [/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgres://[redacted]"],
  [/\b[A-Za-z0-9_-]{40,}\b/g, "[long-token]"],
];

export function redactString(s) {
  let out = String(s);
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out.length > 500 ? out.slice(0, 500) + "…" : out;
}

export function redact(value, depth = 0) {
  if (depth > 6) return "[depth]";
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return redactString(value);
  if (value instanceof Error) return { name: value.name, message: redactString(value.message), code: value.code };
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
    return out;
  }
  return "[unloggable]";
}

let sink = (line) => console.log(line);
export function setLogSink(fn) { sink = fn; } // used by tests

// Called with the message of every "error" line, so errors can be counted (see server/http.js). It must not throw or wait.
let errorHook = null;
export function setErrorHook(fn) { errorHook = fn; }

export function log(level, msg, fields = {}) {
  const line = JSON.stringify({ level, msg: redactString(msg), at: new Date().toISOString(), ...redact(fields) });
  sink(line);
  if (level === "error" && errorHook) { try { errorHook(String(msg)); } catch { /* monitoring never breaks the caller */ } }
}
