// Write-once storage. The interface is two functions, so another store can replace S3:
//   put(key, body, contentType) -> { existed, lockMode, retainUntil, versionId }
//   list(prefix, { maxPages })  -> { keys, hidden, complete }   newest checkpoint first
//
// S3 with Object Lock: every upload asks for a retention date, carries a SHA-256 checksum that S3 verifies, and is
// conditional on the key not existing. S3 refuses the retention headers when the bucket has no Object Lock, so an
// upload that succeeds is locked. Requests are signed by aws4fetch (SigV4 on WebCrypto, no dependencies); the AWS SDK
// would add many packages for these two calls.
//
// Off until LT_EVIDENCE_BUCKET and LT_EVIDENCE_REGION are set and there are credentials (credentials.js).
import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { awsCredentials, credentialSource, forgetCredentials } from "./credentials.js";

const TIMEOUT_MS = 8000;
const MAX_LIST = 2 * 1024 * 1024;
const KEY = /^[a-z0-9._/-]{10,400}$/;
const DAY = 86_400_000;
const MODES = new Set(["COMPLIANCE", "GOVERNANCE", "BUCKET_DEFAULT"]);

export class ArchiveError extends Error { constructor(code) { super(code); this.name = "ArchiveError"; this.code = code; } }

// Local tests use a stand-in on this machine. Never available on Vercel.
let testEndpoint = null;
export function setTestEndpoint(url) {
  if (process.env.VERCEL || process.env.VERCEL_ENV) throw new Error("test endpoint is not available on Vercel");
  testEndpoint = url;
}

export function archiveConfig(e = process.env) {
  const bucket = e.LT_EVIDENCE_BUCKET ?? "";
  if (!bucket) return { state: "not_configured" };
  const region = e.LT_EVIDENCE_REGION ?? ""; const mode = e.LT_EVIDENCE_LOCK_MODE || "COMPLIANCE"; const days = Number(e.LT_EVIDENCE_RETENTION_DAYS || 760);
  const ok = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) && /^[a-z]{2}(-[a-z]{2,12}){1,2}-\d$/.test(region) && credentialSource(e)
    && MODES.has(mode) && Number.isInteger(days) && days >= 1 && days <= 36_500;
  if (!ok) return { state: "invalid" };
  return { state: "ready", bucket, region, mode, days, origin: testEndpoint ?? `https://${bucket}.s3.${region}.amazonaws.com`, credentialSource: credentialSource(e) };
}

function ready() { const c = archiveConfig(); if (c.state !== "ready") throw new ArchiveError(c.state); return c; }

async function call(c, url, init) {
  let credentials;
  try { credentials = await awsCredentials(); } catch { throw new ArchiveError("credentials_unavailable"); }
  const signer = new AwsClient({ ...credentials, service: "s3", region: c.region, retries: 0 });
  try {
    const { url: signedUrl, headers, method } = await signer.sign(url, init);
    return await fetch(signedUrl, { method, headers, body: init.body, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) { throw new ArchiveError(e?.name === "TimeoutError" ? "timeout" : "connection_failed"); }
}
async function text(res, limit) {
  const chunks = []; let size = 0;
  try { for await (const x of res.body ?? []) { size += x.length; if (size > limit) throw new ArchiveError("response_too_large"); chunks.push(x); } }
  catch (e) { throw e instanceof ArchiveError ? e : new ArchiveError("connection_failed"); }
  return Buffer.concat(chunks).toString("utf8");
}
const errorCode = async (res) => { const code = await readCode(res); if (code === "s3_400_expiredtoken" || code === "s3_403_expiredtoken") forgetCredentials(); return code; };
const readCode = async (res) => `s3_${res.status}_${(/<Code>([A-Za-z]{1,40})<\/Code>/.exec(await text(res, 65_536).catch(() => ""))?.[1] ?? "error").toLowerCase()}`.slice(0, 60);

export async function put(key, body, contentType, { retentionDays = null } = {}) {
  const c = ready();
  if (!KEY.test(key) || key.includes("..")) throw new ArchiveError("invalid_key");
  const bytes = Buffer.from(body); const digest = createHash("sha256").update(bytes).digest();
  const headers = { "content-type": contentType, "if-none-match": "*", "x-amz-content-sha256": digest.toString("hex"), "x-amz-sdk-checksum-algorithm": "SHA256", "x-amz-checksum-sha256": digest.toString("base64") };
  let retainUntil = null;
  if (c.mode !== "BUCKET_DEFAULT") {
    retainUntil = new Date(Math.floor((Date.now() + (retentionDays ?? c.days) * DAY) / 1000) * 1000);
    headers["x-amz-object-lock-mode"] = c.mode;
    headers["x-amz-object-lock-retain-until-date"] = retainUntil.toISOString().replace(".000Z", "Z");
  }
  for (let attempt = 1; ; attempt++) {
    let code;
    try {
      const res = await call(c, `${c.origin}/${key}`, { method: "PUT", headers, body: bytes });
      if (res.status === 200) {
        await res.body?.cancel().catch(() => {});
        const versionId = res.headers.get("x-amz-version-id");
        // Object Lock only exists on versioned buckets. Without a version id this is some other bucket.
        if (!versionId || versionId === "null") throw new ArchiveError("bucket_not_versioned");
        return { existed: false, lockMode: c.mode, retainUntil, versionId };
      }
      if (res.status === 412) { await res.body?.cancel().catch(() => {}); return { existed: true, lockMode: "ALREADY_STORED", retainUntil: null, versionId: null }; }
      code = await errorCode(res);
      if (![409, 429].includes(res.status) && res.status < 500) throw new ArchiveError(code);
    } catch (e) {
      if (!(e instanceof ArchiveError) || !["timeout", "connection_failed"].includes(e.code)) throw e;
      code = e.code;
    }
    if (attempt >= 3) throw new ArchiveError(code);
    await new Promise((r) => setTimeout(r, 200 * 2 ** attempt * (0.8 + 0.4 * Math.random())));
  }
}

/**
 * Lists object names under a prefix, including objects hidden behind a delete marker: a marker can be placed on a
 * locked object, and would hide it from an ordinary listing. Only names are read, and only names in our own form.
 */
export async function list(prefix, { maxPages = 1 } = {}) {
  const c = ready();
  if (!KEY.test(prefix)) throw new ArchiveError("invalid_key");
  const keys = new Set(); const hidden = new Set(); let marker = null; let versionMarker = null;
  for (let page = 0; page < maxPages; page++) {
    const q = new URLSearchParams({ versions: "", prefix, "max-keys": "1000", ...(marker ? { "key-marker": marker, ...(versionMarker ? { "version-id-marker": versionMarker } : {}) } : {}) });
    const res = await call(c, `${c.origin}/?${q}`, { method: "GET" });
    if (res.status !== 200) throw new ArchiveError(await errorCode(res));
    const xml = await text(res, MAX_LIST);
    if (!/<ListVersionsResult[\s>]/.test(xml)) throw new ArchiveError("unexpected_answer");
    for (const [tag, into] of [["<Version>", keys], ["<DeleteMarker>", hidden]]) {
      for (const entry of xml.split(tag).slice(1)) {
        const key = /^<Key>([a-z0-9._/-]{1,400})<\/Key>/.exec(entry.slice(entry.indexOf("<Key>")))?.[1];
        if (key) into.add(key);
      }
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) return { keys: [...keys], hidden: [...hidden], complete: true };
    marker = /<NextKeyMarker>([a-z0-9._/-]{1,400})<\/NextKeyMarker>/.exec(xml)?.[1] ?? null;
    versionMarker = /<NextVersionIdMarker>([A-Za-z0-9._-]{1,1024})<\/NextVersionIdMarker>/.exec(xml)?.[1] ?? null;
    if (!marker) throw new ArchiveError("unexpected_answer");
  }
  return { keys: [...keys], hidden: [...hidden], complete: false };
}
