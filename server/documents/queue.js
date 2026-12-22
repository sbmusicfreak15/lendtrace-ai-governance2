// Documents prepared in the background: reports and complaint evidence packages, as PDF.
//
//   request   api/data.js?op=document (POST) checks the role, adds a row to lt.document_jobs and answers at once
//   prepare   the same function instance builds the file right after answering (waitUntil in server/http.js)
//   fallback  if that was cut short, the next status check picks the job up again, and so does the daily worker job
//             (server/jobs/duties/documents.js). A claim lasts 90 seconds and a job is tried 3 times at most.
//   fetch     only the person who asked, in the role they asked in, and only if that role may still have it
//   expire    24 hours after the request (1 hour for demo visitors). An expired file is refused at once; the daily job
//             deletes it.
//
// Permission is checked three times: when asked, when built and when fetched. The queue and the encrypted files belong
// to role lt_docs, which can read nothing else; the content is read through the same roles as the pages.
import { withTenant } from "../db.js";
import { DatasetError, makeDataset } from "../dataset.js";
import { HttpError, background } from "../http.js";
import { decryptBytes, encryptBytes, sha256Hex } from "../keys.js";
import { log } from "../log.js";
import { roleState } from "../roleState.js";
import { createHash } from "node:crypto";
import * as domain from "../generated/domain.mjs";

export const MAX_BYTES = 20_000_000;
export const PART_BYTES = 3_000_000; // a Vercel function may answer with 4.5 MB at most
const MAX_ACTIVE = 5; const MAX_ATTEMPTS = 3;
const PARAMS = ["from", "to", "branch", "product", "dept", "provider", "modelVersion"];
const aad = (tenant, id) => `${tenant}|document|${id}`;
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
let ds = null;
const dataset = () => (ds ??= makeDataset({ domain }));

/** Null when the role may have this document, otherwise why not. packages: only needed for external examiners. */
export function documentAccess(role, kind, subject, packages = []) {
  if (kind === "report") return domain.reportAccess(role, subject, packages);
  if (kind === "evidence_package") return domain.evidenceAccess(role);
  return "Unknown document";
}
async function accessNow(tenant, role, kind, subject) {
  const examiner = !domain.can(role, "view_app");
  return documentAccess(role, kind, subject, examiner ? (await dataset().state(tenant)).state.examPackages : []);
}

/** Validates a request body. Exported for tests. */
export function parseRequest(b) {
  const bad = (m) => { throw new HttpError(400, "invalid_request", m); };
  if (b.kind !== "report" && b.kind !== "evidence_package") bad("kind must be report or evidence_package.");
  if (typeof b.subject !== "string" || !(b.kind === "report" ? /^[a-z_]{2,40}$/ : /^CMP-[0-9]{4}-[0-9]{4}$/).test(b.subject)) bad("Name the report or the complaint.");
  const params = {};
  if (b.params != null && (typeof b.params !== "object" || Array.isArray(b.params))) bad("params must be an object.");
  if (b.kind === "report") for (const k of PARAMS) {
    const v = b.params?.[k]; if (v == null || v === "") continue;
    if (!["string", "number"].includes(typeof v) || String(v).length > 60) bad(`Invalid filter: ${k}.`);
    params[k] = String(v);
  }
  return { kind: b.kind, subject: b.subject, params };
}

const mine = (s) => [s.user, s.role, s.isDemo, s.isDemo ? s.familyId : null];
const MINE = "requested_by = $1 AND requested_role = $2 AND is_demo = $3 AND family_id IS NOT DISTINCT FROM $4";
const COLUMNS = `id, kind, subject, CASE WHEN expires_at <= now() THEN 'expired' ELSE status END AS status, attempts, error_code, file_name, content_sha256, bytes, created_at, finished_at, expires_at,
  ((status = 'queued' AND created_at < now() - interval '3 seconds') OR (status = 'processing' AND locked_until < now())) AND expires_at > now() AS stuck`;
const view = (r) => ({ id: r.id, kind: r.kind, subject: r.subject, status: r.status, error: r.error_code, fileName: r.file_name, bytes: r.bytes, createdAt: r.created_at, finishedAt: r.finished_at, expiresAt: r.expires_at });

export async function requestDocument(s, body) {
  const { kind, subject, params } = parseRequest(body);
  const denied = await accessNow(s.tenant, s.role, kind, subject);
  if (denied) throw new HttpError(403, "forbidden", denied);
  const fingerprint = sha256Hex(JSON.stringify([mine(s), kind, subject, Object.entries(params).sort()]));
  const row = await withTenant("docs", s.tenant, async (c) => {
    const same = async () => (await c.query(`SELECT ${COLUMNS} FROM lt.document_jobs WHERE fingerprint = $1 AND status IN ('queued', 'processing') AND expires_at > now()`, [fingerprint])).rows[0];
    const existing = await same(); if (existing) return existing;
    const active = (await c.query(`SELECT count(*)::int AS n FROM lt.document_jobs WHERE ${MINE} AND status IN ('queued', 'processing') AND expires_at > now()`, mine(s))).rows[0].n;
    if (active >= MAX_ACTIVE) throw new HttpError(429, "too_many_documents", `${MAX_ACTIVE} documents are already being prepared for you. Wait for one to finish.`);
    // An expired but unpurged job can still hold the fingerprint; expire it so the new request can take its place.
    await c.query("UPDATE lt.document_jobs SET status = 'expired' WHERE fingerprint = $1 AND status IN ('queued', 'processing') AND expires_at <= now()", [fingerprint]);
    const insert = async () => (await c.query(`INSERT INTO lt.document_jobs (tenant_id, requested_by, requested_name, requested_role, is_demo, family_id, kind, subject, params, fingerprint, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() + $11::interval) ON CONFLICT (tenant_id, fingerprint) WHERE status IN ('queued', 'processing') DO NOTHING RETURNING ${COLUMNS}`,
    [s.tenant, s.user, s.userName, s.role, s.isDemo, s.isDemo ? s.familyId : null, kind, subject, JSON.stringify(params), fingerprint, s.isDemo ? "1 hour" : "24 hours"])).rows[0];
    // The same request at the same moment: the insert finds the other one's job. If that finished in between, ask again.
    return (await insert()) ?? (await same()) ?? (await insert());
  });
  if (!row) throw new HttpError(409, "try_again", "This document was just being prepared by another request. Try again.");
  background(() => processDocument(s.tenant, row.id));
  return view(row);
}

export async function listDocuments(s) {
  return (await withTenant("docs", s.tenant, (c) => c.query(`SELECT ${COLUMNS} FROM lt.document_jobs WHERE ${MINE} ORDER BY created_at DESC LIMIT 30`, mine(s)))).rows.map(view);
}
async function own(c, s, id) {
  const r = (await c.query(`SELECT ${COLUMNS} FROM lt.document_jobs WHERE ${MINE} AND id = $5`, [...mine(s), id])).rows[0];
  if (!r) throw new HttpError(404, "not_found", "No such document. Only the person who asked for it can see it, in the role they asked in.");
  return r;
}
/** Status of one job. A job that nobody is working on is started again. */
export async function documentStatus(s, id) {
  const r = await withTenant("docs", s.tenant, (c) => own(c, s, id));
  if (r.stuck) background(() => processDocument(s.tenant, id));
  return view(r);
}

/** One part of the file. The role is checked again, because it may have changed since the request. */
export async function readDocument(s, id, part) {
  const r = await withTenant("docs", s.tenant, (c) => own(c, s, id));
  if (r.status === "expired") throw new HttpError(410, "expired", "This document has expired. Request it again.");
  if (r.status !== "ready") throw new HttpError(409, "not_ready", "This document is not ready.");
  const denied = await accessNow(s.tenant, s.role, r.kind, r.subject);
  if (denied) throw new HttpError(403, "forbidden", denied);
  const enc = await withTenant("docs", s.tenant, async (c) => {
    const x = (await c.query("SELECT body_enc FROM lt.document_contents WHERE job_id = $1", [id])).rows[0];
    if (x && part === 0) await c.query("INSERT INTO lt.document_downloads (tenant_id, job_id, user_id, user_name, role, is_demo, kind, subject) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [s.tenant, id, s.user, s.userName, s.role, s.isDemo, r.kind, r.subject]);
    return x?.body_enc;
  });
  if (!enc) throw new HttpError(410, "expired", "This document has expired. Request it again.");
  const file = decryptBytes(enc, aad(s.tenant, id));
  if (sha256(file) !== r.content_sha256) throw new Error("document does not match its recorded hash");
  const parts = Math.ceil(file.length / PART_BYTES);
  if (part >= parts) throw new HttpError(404, "not_found");
  return { name: r.file_name, sha256: r.content_sha256, parts, body: file.subarray(part * PART_BYTES, (part + 1) * PART_BYTES) };
}

// ---------------------------------------------------------------- preparing

class Refused extends Error { constructor(code) { super(code); this.code = code; } }

/** What a document says, for one role: { denied } or { doc } (null when there is no such record). Exported for tests. */
export async function compose(d, { tenant, role, name, kind, subject, params = {} }) {
  const { entry, s, events } = await roleState(d, tenant, role, "document", { id: subject });
  const denied = documentAccess(role, kind, subject, entry.state.examPackages); if (denied) return { denied };
  if (kind === "report") return { doc: domain.reportDoc(s, subject, params, { name, role }) };
  const c = s.complaints.find((x) => x.id === subject);
  return { doc: domain.evidenceDoc(s, subject, c?.loanId ? events(await d.eventsForLoan(tenant, c.loanId)) : [], { name, role }) };
}

/** Builds the file for one job, as the person and role that asked. */
async function build(job) {
  const { denied, doc } = await compose(dataset(), { tenant: job.tenant_id, role: job.requested_role, name: job.requested_name, kind: job.kind, subject: job.subject, params: job.params });
  if (denied) throw new Refused("no_longer_permitted");
  if (!doc) throw new Refused("not_found");
  const { bytes } = await domain.renderDoc(doc);
  if (bytes.length > MAX_BYTES) throw new Refused("too_large");
  return Buffer.from(bytes);
}

const CLAIM = `UPDATE lt.document_jobs SET status = 'processing', attempts = attempts + 1, locked_until = now() + interval '90 seconds'
  WHERE id = (SELECT id FROM lt.document_jobs WHERE ($1::uuid IS NULL OR id = $1) AND expires_at > now() AND attempts < ${MAX_ATTEMPTS}
    AND (status = 'queued' OR (status = 'processing' AND locked_until < now())) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`;

/** Claims and prepares one job: the given one, or the oldest that is due. Returns "ready", "failed", "retry" or null (nothing to do). */
export async function processDocument(tenant, id = null, { make = build } = {}) {
  const job = await withTenant("docs", tenant, async (c) => {
    // Cut short three times: give up instead of leaving it "processing" for ever.
    await c.query(`UPDATE lt.document_jobs SET status = 'failed', error_code = 'interrupted', finished_at = now(), locked_until = NULL WHERE status = 'processing' AND locked_until < now() AND attempts >= ${MAX_ATTEMPTS}`);
    return (await c.query(CLAIM, [id])).rows[0];
  });
  if (!job) return null;
  const still = "WHERE id = $1 AND status = 'processing' AND attempts = $2"; // false once another worker has taken over
  try {
    const file = await make(job);
    const name = `LendTrace_${job.kind === "report" ? "report_" : ""}${job.subject}_${new Date().toISOString().slice(0, 10)}.pdf`;
    const done = await withTenant("docs", tenant, async (c) => {
      const n = (await c.query(`UPDATE lt.document_jobs SET status = 'ready', file_name = $3, content_sha256 = $4, bytes = $5, finished_at = now(), locked_until = NULL ${still} AND expires_at > now()`, [job.id, job.attempts, name, sha256(file), file.length])).rowCount;
      if (n) await c.query("INSERT INTO lt.document_contents (job_id, tenant_id, body_enc) VALUES ($1,$2,$3)", [job.id, tenant, encryptBytes(file, aad(tenant, job.id))]);
      return n;
    });
    return done ? "ready" : null;
  } catch (e) {
    const code = e instanceof Refused ? e.code : e instanceof DatasetError ? "records_unavailable" : "error";
    const final = e instanceof Refused || job.attempts >= MAX_ATTEMPTS;
    if (!(e instanceof Refused)) log(final ? "error" : "warn", final ? "document failed" : "document attempt failed", { kind: job.kind, attempt: job.attempts, error: e });
    await withTenant("docs", tenant, (c) => c.query(`UPDATE lt.document_jobs SET status = $3, error_code = $4, locked_until = NULL, finished_at = CASE WHEN $3 = 'failed' THEN now() END ${still}`, [job.id, job.attempts, final ? "failed" : "queued", code]));
    return final ? "failed" : "retry";
  }
}

export const expireDocuments = (tenant) => withTenant("docs", tenant, async (c) => (await c.query("SELECT lt.expire_documents() AS n")).rows[0].n);
