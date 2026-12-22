// The evidence package: one institution's ledger up to a signed checkpoint, in files that an examiner can check with
// openssl alone (public/verify-evidence.sh, docs/EVIDENCE.md). The same ledger and checkpoint always give the same bytes.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { withTenant } from "../db.js";
import { archiveConfig, put } from "./archive.js";
import { recordObject } from "./anchor.js";
import { packageKey, statementOf } from "./names.js";
import { DIGICERT_TRUSTED_ROOT_G4 } from "./roots.js";
import { readStamp, tsaConfig } from "./tsa.js";

export const PACKAGE_LIMIT_BYTES = 3_500_000; // Vercel refuses responses above 4.5 MB
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
export class PackageError extends Error { constructor(code) { super(code); this.name = "PackageError"; this.code = code; } }

// A plain ustar archive: fixed owner, mode and time, so the bytes depend only on the content.
export function tar(files, mtime) {
  const out = [];
  for (const [name, content] of files) {
    if (!/^[A-Za-z0-9._/-]{1,99}$/.test(name)) throw new Error("bad file name");
    const body = Buffer.from(content); const h = Buffer.alloc(512);
    const field = (v, at, len) => h.write(v.toString(8).padStart(len - 1, "0") + "\0", at, "latin1");
    h.write(name, 0, "latin1"); field(name.endsWith(".sh") ? 0o755 : 0o644, 100, 8); field(0, 108, 8); field(0, 116, 8); field(body.length, 124, 12); field(mtime, 136, 12);
    h.write("        0", 148, "latin1"); h.write("ustar\u000000", 257, "latin1");
    h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
    out.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...out, Buffer.alloc(1024)]);
}

const README = (m) => `LendTrace evidence package
==========================

Institution: ${m.tenant}
Ledger events: ${m.firstSequence} to ${m.lastSequence}${m.firstSequence === 1 ? " (the ledger from its start)" : ` (events before ${m.firstSequence} are not in this package)`}
Timestamp: ${m.timestamp ? `${m.timestamp.time}, signed by ${m.timestamp.provider}` : "none"}

events.txt       one line per event, exactly as it was hashed
checkpoint.txt   the statement that was timestamped: institution, last event and its hash
${m.timestamp ? "timestamp.tsr    the timestamp authority's signed answer (RFC 3161)\ntsa-root.pem     the authority's root certificate\n" : ""}manifest.json    a description of this package; like this file, not covered by the check
verify-evidence.sh   checks the events, the statement and the timestamp with openssl

To check it, on macOS, Linux or Windows with Git Bash:

  sh verify-evidence.sh .

Someone who alters a package can alter the script inside it too, and add a root certificate of their own. Get the
script from a source you trust, and give it a root certificate that you got from the authority: --root <file>.

LendTrace is a prototype and this data is synthetic. What the check proves, and what it does not, is explained in
docs/EVIDENCE.md in the LendTrace repository.
`;

/**
 * Builds the package for the newest timestamped checkpoint, or the newest checkpoint if none has a timestamp.
 * If the whole ledger does not fit, it holds the newest events that do, and says so.
 */
export async function buildPackage(tenant) {
  const { cp, stamp, rows } = await withTenant("app", tenant, async (c) => {
    const from = "lt.ledger_checkpoints c JOIN lt.ledger_events e ON e.tenant_id = $1 AND e.seq = c.seq AND e.hash = c.hash";
    let checkpoint = null, stamp = null;
    for (const r of (await c.query(`SELECT c.seq, c.hash, c.created_at, s.response FROM ${from} JOIN lt.evidence_timestamps s ON s.tenant_id = $1 AND s.seq = c.seq AND s.hash = c.hash WHERE c.tenant_id = $1 ORDER BY c.seq DESC, c.id, s.id LIMIT 50`, [tenant])).rows) {
      stamp = await readStamp(r, { tenant, seq: Number(r.seq), hash: r.hash }); if (stamp) { checkpoint = r; break; }
    }
    checkpoint ??= (await c.query(`SELECT c.seq, c.hash, c.created_at FROM ${from} WHERE c.tenant_id = $1 ORDER BY c.seq DESC, c.id LIMIT 1`, [tenant])).rows[0];
    if (!checkpoint) throw new PackageError("no_checkpoint");
    const events = (await c.query(
      `SELECT seq, line FROM (SELECT x.seq, x.line, sum(octet_length(x.line) + 1) OVER (ORDER BY x.seq DESC) AS total FROM
         (SELECT e.seq, lt.event_hash_text(e.hash_version, e.prev_hash, e.tenant_id, e.seq, e.event_id, e.event_type, e.occurred_at, e.source, e.subject_ref, e.payload, e.recorded_at) AS line
          FROM lt.ledger_events e WHERE e.tenant_id = $3 AND e.seq <= $1 ORDER BY e.seq DESC LIMIT 20000) x) y WHERE total <= $2 ORDER BY seq`, [checkpoint.seq, PACKAGE_LIMIT_BYTES, tenant])).rows;
    return { cp: checkpoint, stamp, rows: events };
  });
  if (!rows.length) throw new PackageError("event_too_large");
  const point = { tenant, seq: Number(cp.seq), hash: cp.hash }; const statement = statementOf(point);
  const events = rows.map((r) => r.line + "\n").join("");
  const manifest = {
    format: "lendtrace.evidence-package.v1", tenant, firstSequence: Number(rows[0].seq), lastSequence: point.seq, events: rows.length, head: point.hash,
    checkpointSignedAt: new Date(cp.created_at).toISOString(),
    timestamp: stamp ? { time: new Date(stamp.gen_time).toISOString(), provider: stamp.provider, serial: stamp.serial } : null,
    sha256: { "events.txt": sha256(events), "checkpoint.txt": sha256(statement), ...(stamp ? { "timestamp.tsr": sha256(stamp.response) } : {}) },
  };
  // The provider can have changed since; the package carries the root of the one that signed.
  const current = tsaConfig().provider; const root = current?.name === stamp?.provider ? current?.root : DIGICERT_TRUSTED_ROOT_G4;
  const dir = `lendtrace-evidence-${tenant}-${point.seq}/`;
  const files = [["README.txt", README(manifest)], ["manifest.json", JSON.stringify(manifest, null, 2) + "\n"], ["events.txt", events], ["checkpoint.txt", statement],
    ...(stamp ? [["timestamp.tsr", stamp.response], ["tsa-root.pem", root]] : []), ["verify-evidence.sh", readFileSync(new URL("../../public/verify-evidence.sh", import.meta.url))]].map(([n, b]) => [dir + n, b]);
  const bytes = gzipSync(tar(files, Math.floor(new Date(cp.created_at).getTime() / 1000)), { level: 9 });
  bytes[9] = 255; // the gzip "operating system" byte, which would otherwise differ between machines
  return { bytes, sha256: sha256(bytes), name: dir.slice(0, -1) + ".tar.gz", manifest };
}

/** Builds the package and stores it write-once. Storing the same package again changes nothing. */
export async function archivePackage(tenant) {
  if (archiveConfig().state !== "ready") throw new PackageError("archive_" + archiveConfig().state);
  const p = await buildPackage(tenant); const key = packageKey(tenant, p.sha256);
  const stored = await put(key, p.bytes, "application/gzip");
  await recordObject(tenant, "package", { seq: p.manifest.lastSequence, hash: p.manifest.head }, key, p.bytes, stored);
  return { key, sha256: p.sha256, bytes: p.bytes.length, alreadyStored: stored.existed, lockMode: stored.lockMode, retainUntil: stored.retainUntil, manifest: p.manifest };
}
