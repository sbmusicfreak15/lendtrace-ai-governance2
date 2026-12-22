// The document operations of /api/data (kept in that function because the hosting plan allows twelve functions):
//   POST ?op=document                 { kind: "report" | "evidence_package", subject, params? } → 202 and the job
//   GET  ?op=documents                my documents
//   GET  ?op=document&id=             one job's status
//   GET  ?op=document-file&id=&part=  the file, in parts of 3 MB (x-lt-parts says how many)
import { HttpError, readRawBody, requireJsonContentType, strictJsonParse } from "../http.js";
import { requireSameOrigin } from "../session.js";
import { rateLimit } from "../store.js";
import { documentStatus, listDocuments, readDocument, requestDocument } from "./queue.js";

export const DOCUMENT_OPS = new Set(["document", "documents", "document-file"]);
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Returns [status, body] for JSON answers, or null after sending a file itself. */
export async function documentOperation(req, res, op, q, session) {
  if (req.method === "POST") {
    if (op !== "document") throw new HttpError(405, "method_not_allowed");
    requireSameOrigin(req); requireJsonContentType(req);
    if (!(await rateLimit("documents:" + session.sessionId, 10, 60))) throw new HttpError(429, "rate_limited", "Too many requests. Wait a minute and try again.");
    const body = strictJsonParse(await readRawBody(req, 2048));
    return [202, { document: await requestDocument(session, Array.isArray(body) ? {} : body) }];
  }
  if (op === "documents") return [200, { documents: await listDocuments(session) }];
  const id = String(q.id ?? "");
  if (!UUID.test(id)) throw new HttpError(400, "invalid_request", "Name the document.");
  if (op === "document") return [200, { document: await documentStatus(session, id) }];
  const part = /^\d{1,2}$/.test(String(q.part ?? "0")) ? Number(q.part ?? 0) : -1;
  if (part < 0) throw new HttpError(400, "invalid_request");
  const f = await readDocument(session, id, part);
  res.statusCode = 200;
  for (const [k, v] of Object.entries({ "content-type": "application/pdf", "content-disposition": `attachment; filename="${f.name}"`, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-lt-parts": String(f.parts), "x-lt-sha256": f.sha256 })) res.setHeader(k, v);
  res.end(f.body);
  return null;
}
