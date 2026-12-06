// Encompass webhook signatures.
// ICE documents the Elli-Signature header as a base64-encoded HMAC-SHA256 computed with the subscription's
// signing key. ICE's pages do not state exactly which bytes are signed; we sign/verify the raw request body,
// which is the conventional reading. Confirm with ICE during onboarding (see docs/ENCOMPASS.md).
import { createHmac, timingSafeEqual } from "node:crypto";

export function computeSignature(rawBody, signingKey) {
  return createHmac("sha256", Buffer.from(String(signingKey), "utf8")).update(rawBody).digest("base64");
}

// Constant-time comparison against every currently valid key (two during a rotation window).
export function verifySignature(rawBody, headerValue, signingKeys) {
  if (typeof headerValue !== "string" || headerValue.length < 20 || headerValue.length > 200) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(headerValue.trim())) return false;
  const provided = Buffer.from(headerValue.trim(), "base64");
  if (provided.length !== 32) return false;
  let ok = false;
  for (const key of signingKeys) {
    const expected = createHmac("sha256", Buffer.from(String(key), "utf8")).update(rawBody).digest();
    // Evaluate every key (no early exit) so timing does not reveal which key matched.
    if (timingSafeEqual(expected, provided)) ok = true;
  }
  return ok;
}

export function headerValue(headers, ...names) {
  for (const n of names) {
    const v = headers?.[n.toLowerCase()];
    if (typeof v === "string") return v;
    if (Array.isArray(v)) return null; // repeated security headers are rejected
  }
  return null;
}
