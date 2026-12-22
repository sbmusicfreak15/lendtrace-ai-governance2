// AWS credentials for the archive: a fixed access key (Vercel), or the temporary credentials of the container's own role
// (infra/aws). Amazon ECS serves the latter at a fixed link-local address; only the path comes from the environment.
// They last a few hours. This keeps them in memory, renews them five minutes before they end, and never logs them.
const HOST = "http://169.254.170.2";
const RENEW_MS = 5 * 60_000;
const TIMEOUT_MS = 2000;
const MAX_BYTES = 16 * 1024;

let testHost = null; // local tests only
export function setTestCredentialsHost(url) {
  if (process.env.VERCEL || process.env.VERCEL_ENV) throw new Error("test credentials host is not available on a deployment");
  testHost = url; held = null;
}

/** "access-key", "container-role", or null if there is nothing usable or the settings are incomplete. */
export function credentialSource(e = process.env) {
  if (e.LT_EVIDENCE_ACCESS_KEY_ID || e.LT_EVIDENCE_SECRET_ACCESS_KEY) return e.LT_EVIDENCE_ACCESS_KEY_ID && e.LT_EVIDENCE_SECRET_ACCESS_KEY ? "access-key" : null;
  return !e.VERCEL && /^\/[A-Za-z0-9_-][A-Za-z0-9/_-]{0,200}$/.test(e.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ?? "") ? "container-role" : null;
}

let held = null; // { path, value: Promise, until }
export const forgetCredentials = () => { held = null; }; // after S3 refused them as expired

async function fromContainer(path) {
  const res = await fetch((testHost ?? HOST) + path, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status !== 200) { await res.body?.cancel().catch(() => {}); throw new Error("refused"); }
  const chunks = []; let size = 0;
  for await (const x of res.body ?? []) { size += x.length; if (size > MAX_BYTES) throw new Error("too large"); chunks.push(x); }
  const j = JSON.parse(Buffer.concat(chunks).toString("utf8")); const until = Date.parse(j.Expiration);
  if (![j.AccessKeyId, j.SecretAccessKey, j.Token].every((v) => typeof v === "string" && v) || !(until > Date.now())) throw new Error("malformed");
  return { credentials: { accessKeyId: j.AccessKeyId, secretAccessKey: j.SecretAccessKey, sessionToken: j.Token }, until };
}

/** Credentials for one signed request. Throws without detail when they cannot be had. */
export async function awsCredentials(e = process.env) {
  const source = credentialSource(e);
  if (source === "access-key") return { accessKeyId: e.LT_EVIDENCE_ACCESS_KEY_ID, secretAccessKey: e.LT_EVIDENCE_SECRET_ACCESS_KEY };
  if (source !== "container-role") throw new Error("no credentials");
  const path = e.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  if (!held || held.path !== path || held.until - Date.now() < RENEW_MS) {
    const mine = { path, until: Infinity, value: null }; held = mine; // requests at the same moment share one lookup
    mine.value = fromContainer(path).then((r) => { mine.until = r.until; return r.credentials; }, (err) => { if (held === mine) held = null; throw err; });
  }
  return held.value;
}
