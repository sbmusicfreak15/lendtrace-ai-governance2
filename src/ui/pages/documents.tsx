// Documents the server prepared for the signed-in person. The server decides who may see and fetch each one.
import { useCallback, useEffect, useState } from "react";
import { REPORTS } from "../../data/reports";
import { fmtDateTime } from "../../lib/core";
import { useApp } from "../ctx";
import { DOCUMENTS_CHANGED, DOCUMENT_ERRORS, fetchDocument, listDocuments, type DocumentJob } from "../documents";
import { Badge, Btn, Callout, Card, Empty, Table, download } from "../components";

const when = (iso: string) => fmtDateTime(Date.parse(iso));
const title = (d: DocumentJob) => (d.kind === "report" ? REPORTS.find((r) => r.id === d.subject)?.title ?? d.subject : `Evidence package ${d.subject}`);
const STATUS: Record<DocumentJob["status"], [any, string]> = { queued: ["amber", "Waiting"], processing: ["amber", "Being prepared"], ready: ["indigo", "Ready"], failed: ["red", "Failed"], expired: ["slate", "Expired"] };

export function DocumentsPanel() {
  const app = useApp(); const [docs, setDocs] = useState<DocumentJob[] | null>(null); const [error, setError] = useState(""); const [busy, setBusy] = useState("");
  const load = useCallback(() => listDocuments().then((d) => { setDocs(d); setError(""); }, (e) => setError((e as Error).message)), []);
  const pending = !!docs?.some((d) => d.status === "queued" || d.status === "processing");
  useEffect(() => { void load(); }, [load, app.session.sessionId]);
  useEffect(() => { const f = () => void load(); window.addEventListener(DOCUMENTS_CHANGED, f); return () => window.removeEventListener(DOCUMENTS_CHANGED, f); }, [load]);
  useEffect(() => { if (!pending) return; const t = setInterval(() => void load(), 4000); return () => clearInterval(t); }, [pending, load]);
  const get = async (d: DocumentJob) => { setBusy(d.id); try { const f = await fetchDocument(d.id); download(f.name, f.bytes as BlobPart, "application/pdf"); } catch (e) { app.toast((e as Error).message, "error"); void load(); } finally { setBusy(""); } };
  if (error) return <Callout tone="danger" title="Could not load your documents">{error} <Btn size="sm" onClick={() => void load()}>Retry</Btn></Callout>;
  return <Card title="Your documents" sub={`Prepared on the server from its own records and kept for ${app.session.isDemo ? "1 hour" : "24 hours"}. Only you can fetch them, in the role you asked in. Each download is recorded.`} pad={false} actions={<Btn size="sm" kind="ghost" onClick={() => void load()}>Refresh</Btn>}>
    {!docs ? <p className="pad muted">Loading your documents…</p> : <Table rows={docs} rowKey={(d) => d.id} dense empty={<Empty title="No documents yet" icon="reports">Large reports and evidence packages you ask for appear here.</Empty>} cols={[
      { key: "t", label: "Document", render: (d) => title(d) }, { key: "c", label: "Requested", render: (d) => when(d.createdAt) },
      { key: "s", label: "Status", render: (d) => <><Badge tone={STATUS[d.status][0]}>{STATUS[d.status][1]}</Badge>{d.status === "failed" && <span className="sm muted"> {DOCUMENT_ERRORS[d.error ?? ""] ?? ""}</span>}</> },
      { key: "z", label: "Size", align: "right", render: (d) => (d.bytes ? `${Math.max(1, Math.round(d.bytes / 1024))} KB` : "") }, { key: "e", label: "Available until", render: (d) => (d.status === "ready" ? when(d.expiresAt) : "") },
      { key: "x", label: "", render: (d) => (d.status === "ready" ? <Btn size="sm" icon="download" disabled={!!busy} onClick={() => void get(d)}>{busy === d.id ? "Fetching…" : "Download"}</Btn> : null) },
    ]} />}
  </Card>;
}
