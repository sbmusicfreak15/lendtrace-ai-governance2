// Asks the server to prepare a report or evidence package, waits for it and fetches the file (server/documents).
import { ApiError, apiGet } from "./api";
import { refreshAuth } from "./auth";
import { sha256Bytes } from "./hash";

export interface DocumentJob { id: string; kind: "report" | "evidence_package"; subject: string; status: "queued" | "processing" | "ready" | "failed" | "expired"; error: string | null; fileName: string | null; bytes: number | null; createdAt: string; finishedAt: string | null; expiresAt: string }

export const DOCUMENT_ERRORS: Record<string, string> = {
  not_found: "There is no such record on the server.", no_longer_permitted: "Your role may no longer have this document.", too_large: "The document is larger than 20 MB. Narrow the filters.",
  interrupted: "Preparing it was cut short three times.", records_unavailable: "The records could not be read.", error: "Preparing it failed.",
};

/** Fired after a request, so an open document list refreshes. */
export const DOCUMENTS_CHANGED = "lendtrace.documents";

async function request(kind: DocumentJob["kind"], subject: string, params: Record<string, unknown>): Promise<DocumentJob> {
  let r: Response;
  try { r = await fetch("/api/data?op=document", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-lt-request": "1" }, body: JSON.stringify({ kind, subject, params }) }); }
  catch { throw new ApiError(0, "network_error", "Could not reach the server."); }
  if (r.status === 401) void refreshAuth();
  const b = await r.json().catch(() => null);
  if (!r.ok || !b) throw new ApiError(r.status, b?.error ?? "http_" + r.status, b?.message);
  window.dispatchEvent(new Event(DOCUMENTS_CHANGED));
  return b.document;
}
export const listDocuments = async () => (await apiGet<{ documents: DocumentJob[] }>({ op: "documents" })).documents;

/** Fetches a finished document in parts and checks it against the hash the server recorded. */
export async function fetchDocument(id: string): Promise<{ name: string; bytes: Uint8Array; hash: string }> {
  const parts: Uint8Array[] = []; let total = 1; let name = "document.pdf"; let hash = "";
  for (let i = 0; i < total; i++) {
    const r = await fetch(`/api/data?op=document-file&id=${encodeURIComponent(id)}&part=${i}`, { credentials: "same-origin" });
    if (!r.ok) { if (r.status === 401) void refreshAuth(); const b = await r.json().catch(() => null); throw new ApiError(r.status, b?.error ?? "http_" + r.status, b?.message); }
    total = Number(r.headers.get("x-lt-parts") ?? 1); hash = r.headers.get("x-lt-sha256") ?? ""; name = /filename="([^"]+)"/.exec(r.headers.get("content-disposition") ?? "")?.[1] ?? name;
    parts.push(new Uint8Array(await r.arrayBuffer()));
  }
  const bytes = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let at = 0; for (const p of parts) { bytes.set(p, at); at += p.length; }
  if ((await sha256Bytes(bytes)) !== hash) throw new ApiError(0, "corrupt", "The file did not arrive intact. Try again.");
  return { name, bytes, hash };
}

/** Requests a document and waits up to two minutes. Null when it is still being prepared after that. */
export async function prepareDocument(kind: DocumentJob["kind"], subject: string, params: Record<string, unknown> = {}): Promise<{ name: string; bytes: Uint8Array; hash: string } | null> {
  let job = await request(kind, subject, params); const until = Date.now() + 120_000;
  for (let wait = 700; job.status === "queued" || job.status === "processing"; wait = Math.min(5000, wait * 1.4)) {
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, wait));
    job = (await apiGet<{ document: DocumentJob }>({ op: "document", id: job.id })).document;
  }
  if (job.status !== "ready") throw new ApiError(0, job.error ?? job.status, DOCUMENT_ERRORS[job.error ?? ""] ?? "The document has expired. Request it again.");
  return fetchDocument(job.id);
}
