// The text that is timestamped, and the names of objects in the archive.
//
// Checkpoint keys: <environment>/checkpoints/<tenant>/<order>-<sequence>-<ledger hash>.json
//   * <order> counts down, so a plain listing returns the newest checkpoint first.
//   * The sequence number and hash are in the name, so the ledger can be compared with a listing alone. The application
//     needs no permission to read archived objects.
const TENANT = /^[a-z0-9_-]{2,40}$/;
const HASH = /^[0-9a-f]{64}$/;
const MAX_SEQ = 999_999_999_999;

/** What a timestamp covers. Fixed wording and order: an examiner's copy must be byte-identical. */
export function statementOf({ tenant, seq, hash }) {
  if (!TENANT.test(tenant) || !Number.isSafeInteger(seq) || seq < 1 || seq > MAX_SEQ || !HASH.test(hash)) throw new Error("invalid checkpoint");
  return `LendTrace ledger checkpoint v1\ntenant: ${tenant}\nsequence: ${seq}\nhead: ${hash}\n`;
}

/** Separates deployments that have different databases, so a preview's ledger is never compared with production's. */
export function archivePrefix(env = process.env) {
  if (env.VERCEL_ENV === "production") return "production";
  if (env.VERCEL_ENV === "preview") return "preview-" + (String(env.VERCEL_GIT_COMMIT_REF ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "unknown");
  return "local";
}

const base = ({ seq, hash }) => `${String(MAX_SEQ - seq).padStart(12, "0")}-${seq}-${hash}`;
export const checkpointFolder = (tenant) => `${archivePrefix()}/checkpoints/${tenant}/`;
export const checkpointKey = (c) => { statementOf(c); return `${checkpointFolder(c.tenant)}${base(c)}.json`; };
export const timestampKey = (c) => { statementOf(c); return `${archivePrefix()}/timestamps/${c.tenant}/${base(c)}.tsr`; };
export const packageKey = (tenant, sha256) => { if (!TENANT.test(tenant) || !HASH.test(sha256)) throw new Error("invalid package"); return `${archivePrefix()}/packages/${tenant}/${sha256}.tar.gz`; };

/** Reads sequence and hash back from a checkpoint key. Null for anything that is not exactly in the expected form. */
export function parseCheckpointKey(key, tenant) {
  const folder = checkpointFolder(tenant);
  if (typeof key !== "string" || key.slice(0, folder.length) !== folder) return null;
  const m = /^(\d{12})-(\d{1,12})-([0-9a-f]{64})\.json$/.exec(key.slice(folder.length));
  if (!m) return null;
  const seq = Number(m[2]);
  return seq >= 1 && Number(m[1]) === MAX_SEQ - seq ? { seq, hash: m[3] } : null;
}
