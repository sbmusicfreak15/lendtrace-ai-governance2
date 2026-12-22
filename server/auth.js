// Per-tenant API keys: "lt_<12-hex prefix>_<64-hex secret>". Only SHA-256(secret) is stored.
// The prefix is a public lookup handle; the secret is compared in constant time.
import { safeEqualString, sha256Hex } from "./keys.js";

const KEY_RE = /^lt_([0-9a-f]{12})_([0-9a-f]{64})$/;

export function parseApiKey(token) {
  const m = KEY_RE.exec(String(token || ""));
  return m ? { prefix: m[1], secret: m[2] } : null;
}

// lookup(prefix) -> { key_id, tenant_id, secret_hash, role, revoked, is_demo } | null
export async function identifyCaller(token, lookup, { allowedRoles }) {
  const parsed = parseApiKey(token);
  if (!parsed) return { ok: false, status: 401, code: "invalid_credentials" };
  const row = await lookup(parsed.prefix);
  // Hash even when the prefix is unknown so both paths cost the same.
  const candidate = sha256Hex(parsed.secret);
  const stored = row?.secret_hash ?? "0".repeat(64);
  const match = safeEqualString(candidate, stored);
  if (!row || !match) return { ok: false, status: 401, code: "invalid_credentials" };
  if (row.revoked) return { ok: false, status: 401, code: "credential_revoked" };
  if (!allowedRoles.includes(row.role)) return { ok: false, status: 403, code: "role_not_permitted", tenant: row.tenant_id };
  return { ok: true, keyId: row.key_id, tenant: row.tenant_id, role: row.role, prefix: parsed.prefix, isDemo: row.is_demo };
}
