// Key derivation, pseudonymization, field encryption and MACs. Built on node:crypto only.
//
// One secret, LT_MASTER_KEY, is stretched with HKDF-SHA256 into independent purpose-bound keys
// (field encryption, per-tenant pseudonyms, checkpoint MACs, database role passwords, the mock signing key).
// Production target: replace the env-held master key with a managed KMS (envelope encryption).
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { ConfigError } from "./config.js";

const SALT = Buffer.from("lendtrace/hkdf/v1");

function masterKey() {
  const m = process.env.LT_MASTER_KEY;
  if (!m || m.length < 32) throw new ConfigError("LT_MASTER_KEY is not configured");
  return Buffer.from(m, "utf8");
}

export function deriveKey(purpose, length = 32) {
  if (!purpose || typeof purpose !== "string") throw new Error("purpose required");
  return Buffer.from(hkdfSync("sha256", masterKey(), SALT, Buffer.from(purpose, "utf8"), length));
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const fromB64u = (s) => Buffer.from(s, "base64url");

// ---- pseudonymization (keyed HMAC, per tenant): stable within a tenant, unlinkable across tenants
const BASE32 = "abcdefghijkmnpqrstuvwxyz23456789";
export function normalizeGuid(v) {
  return String(v).trim().toLowerCase().replace(/[{}]/g, "").replace(/-/g, "");
}
export function pseudonymize(tenantId, kind, value) {
  if (!/^[a-z0-9_-]{2,40}$/.test(tenantId)) throw new Error("bad tenant");
  if (!/^[a-z]{2,12}$/.test(kind)) throw new Error("bad kind");
  const norm = kind === "loan" ? normalizeGuid(value) : String(value).trim().toLowerCase();
  const mac = createHmac("sha256", deriveKey("pseudonym:" + tenantId)).update(kind + ":" + norm).digest();
  let out = "";
  for (let i = 0; i < 14; i++) out += BASE32[mac[i] % 32];
  const prefix = { loan: "LP", user: "UP" }[kind] ?? "XP";
  return `${prefix}-${out.slice(0, 7)}-${out.slice(7)}`;
}

// ---- field encryption: AES-256-GCM, format v1.<keyId>.<iv>.<ciphertext>.<tag> (base64url),
// with associated data binding the ciphertext to its tenant and column.
export function currentFieldKeyId() {
  const kid = process.env.LT_FIELD_KEY_ID || "k1";
  if (!/^[a-z0-9]{1,8}$/.test(kid)) throw new ConfigError("LT_FIELD_KEY_ID must be 1-8 lowercase letters or digits");
  return kid;
}
export function encryptField(plaintext, aad) {
  if (typeof plaintext !== "string") throw new Error("plaintext must be a string");
  const kid = currentFieldKeyId();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", deriveKey("field:" + kid), iv);
  c.setAAD(Buffer.from(String(aad), "utf8"));
  const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return ["v1", kid, b64u(iv), b64u(ct), b64u(c.getAuthTag())].join(".");
}
export function decryptField(token, aad) {
  const parts = String(token).split(".");
  if (parts.length !== 5 || parts[0] !== "v1" || !/^[a-z0-9]{1,8}$/.test(parts[1])) throw new Error("malformed ciphertext");
  const [, kid, iv, ct, tag] = parts;
  // Without a fixed length Node accepts tags cut down to 4 bytes, which are easy to forge.
  const d = createDecipheriv("aes-256-gcm", deriveKey("field:" + kid), fromB64u(iv), { authTagLength: 16 });
  d.setAAD(Buffer.from(String(aad), "utf8"));
  d.setAuthTag(fromB64u(tag));
  return Buffer.concat([d.update(fromB64u(ct)), d.final()]).toString("utf8");
}

// The same encryption for binary files: "v1" | key id length | key id | iv (12) | tag (16) | ciphertext.
export function encryptBytes(plain, aad) {
  const kid = Buffer.from(currentFieldKeyId(), "utf8"); const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", deriveKey("field:" + kid.toString()), iv);
  c.setAAD(Buffer.from(String(aad), "utf8"));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([Buffer.from("v1"), Buffer.from([kid.length]), kid, iv, c.getAuthTag(), ct]);
}
export function decryptBytes(blob, aad) {
  const n = blob[2]; const kid = blob.subarray(3, 3 + n).toString("utf8");
  if (blob.subarray(0, 2).toString() !== "v1" || !/^[a-z0-9]{1,8}$/.test(kid) || blob.length < 3 + n + 28) throw new Error("malformed ciphertext");
  const at = 3 + n;
  const d = createDecipheriv("aes-256-gcm", deriveKey("field:" + kid), blob.subarray(at, at + 12), { authTagLength: 16 });
  d.setAAD(Buffer.from(String(aad), "utf8"));
  d.setAuthTag(blob.subarray(at + 12, at + 28));
  return Buffer.concat([d.update(blob.subarray(at + 28)), d.final()]);
}

// ---- ids shown outside: database ids count every institution's rows together, so a gap between two of one's own shows
// how busy the others are. These are stable and unique for one tenant and kind, and say nothing else.
export function opaqueId(tenantId, kind, id) {
  return createHmac("sha256", deriveKey("opaque-id")).update(JSON.stringify([tenantId ?? null, kind, String(id)])).digest("hex").slice(0, 24);
}

// ---- ledger checkpoint MAC (key never stored in the database)
export const CHECKPOINT_KEY_ID = "cp1";
/** For signing or checking many checkpoints: derives the key once. */
export function checkpointSigner() {
  const key = deriveKey("checkpoint:" + CHECKPOINT_KEY_ID);
  return (tenantId, seq, hash) => createHmac("sha256", key).update(JSON.stringify([tenantId, Number(seq), hash])).digest("hex");
}
export const checkpointMac = (tenantId, seq, hash) => checkpointSigner()(tenantId, seq, hash);

// One-way label of the checkpoint key (migration 015): tells "signed with a different key" from "signature altered".
export const checkpointKeyFingerprint = () => createHash("sha256").update(deriveKey("checkpoint-fingerprint:" + CHECKPOINT_KEY_ID)).digest("hex").slice(0, 16);

// Signs the owner's decision to close a failed checkpoint (migration 012), so database access alone cannot forge one.
/** Signs the progress of the rolling full verification (lt.ledger_sweeps). */
export function sweepMac(tenantId, fields) {
  return createHmac("sha256", deriveKey("ledger-sweep:" + CHECKPOINT_KEY_ID)).update(JSON.stringify([tenantId, ...fields])).digest("hex");
}
export function checkpointReviewMac(tenantId, checkpointId, replacedBy, reason) {
  return createHmac("sha256", deriveKey("checkpoint-review:" + CHECKPOINT_KEY_ID)).update(JSON.stringify([tenantId, String(checkpointId), String(replacedBy), reason])).digest("hex");
}

// ---- credentials derived for internal use
export function dbRolePassword(role) {
  if (!/^lt_[a-z]+$/.test(role)) throw new Error("bad role");
  return b64u(deriveKey("dbrole:" + role));
}
export function mockSigningKey() {
  return b64u(deriveKey("encompass:mock-signing-key"));
}

// ---- comparisons and hashing
export function safeEqualString(a, b) {
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  // Compare fixed-length digests so lengths do not leak through timing.
  const da = createHash("sha256").update(ba).digest();
  const db = createHash("sha256").update(bb).digest();
  return timingSafeEqual(da, db) && ba.length === bb.length;
}
export const sha256Hex = (s) => createHash("sha256").update(String(s), "utf8").digest("hex");
export const randomId = (bytes = 12) => randomBytes(bytes).toString("hex");
