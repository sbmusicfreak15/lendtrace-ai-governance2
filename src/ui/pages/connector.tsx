// Encompass connector (server) — live view of the server-side database layer and the mock Encompass connector.
// Everything here comes from the deployed API (Postgres on Neon), not from the browser's synthetic dataset.
import { useCallback, useEffect, useState } from "react";
import { Card, Btn, Badge, Callout, Mono, KV, Stat, Table } from "../components";
import { fmtDateTime } from "../../lib/core";
import { useApp } from "../ctx";
import { ElevationGate } from "./access";

type Status = any;
const when = (iso?: string | null) => (iso ? fmtDateTime(Date.parse(iso)) : "—");
const VARIANTS: { id: string; label: string; expect: string }[] = [
  { id: "valid", label: "Valid signed notification", expect: "202 accepted → fetched → ledger" },
  { id: "replay", label: "Replay the same notification", expect: "202, then 200 duplicate" },
  { id: "tampered", label: "Body altered after signing", expect: "401 bad_signature" },
  { id: "wrong_key", label: "Signed with the wrong key", expect: "401 bad_signature" },
  { id: "stale", label: "Three-hour-old event", expect: "409 stale_event" },
  { id: "unknown_instance", label: "Unknown Encompass instance", expect: "403 unknown_instance" },
  { id: "missing_evidence", label: "Loan with missing evidence", expect: "202; gaps recorded, nothing invented" },
  { id: "failing_loan", label: "Loan the API cannot find", expect: "202; job moves to dead-letter" },
];

export function EncompassPanel() {
  const app = useApp(); const mayRun = app.can("run_simulator") && app.inst === "crfcu";
  const [st, setSt] = useState<Status | null>(null);
  const [err, setErr] = useState<string>("");
  const [busy, setBusy] = useState<string>("");
  const [last, setLast] = useState<any>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/connector", { headers: { accept: "application/json" } });
      const j = await r.json();
      if (!r.ok) { setErr(j.message ?? `HTTP ${r.status}: ${j.error ?? "error"}`); return; }
      setSt(j); setErr("");
    } catch (e) { setErr("The connector API runs on the deployed site; it is not available in a static preview. " + (e as Error).message); }
  }, []);
  useEffect(() => { load(); }, [load, app.session.sessionId]);
  const pause = async (enabled: boolean) => {
    setBusy("switch");
    try {
      const r = await fetch("/api/connector", { method: "POST", headers: { "content-type": "application/json", "x-lt-request": "1" }, body: JSON.stringify({ enabled }) });
      const j = await r.json(); app.toast(r.ok ? (enabled ? "Connector resumed" : "Connector paused") : j.message ?? j.error, r.ok ? "ok" : "error"); await load();
    } catch (e) { app.toast((e as Error).message, "error"); } finally { setBusy(""); }
  };

  const send = async (variant: string) => {
    setBusy(variant);
    try {
      const r = await fetch("/api/encompass/mock-send", { method: "POST", headers: { "content-type": "application/json", "x-lt-request": "1" }, body: JSON.stringify({ variant }) });
      setLast({ http: r.status, ...(await r.json()) });
      await load();
    } catch (e) { setLast({ error: (e as Error).message }); }
    finally { setBusy(""); }
  };

  if (err) return <Callout tone="warn" title="Connector status unavailable">{err}</Callout>;
  if (!st) return <Card><p className="muted">Loading connector status…</p></Card>;
  const v = st.ledger.verification; const cp = st.ledger.checkpoint;
  return <div className="stack">
    <Callout tone="sim" title="Server-side, synthetic">This tab reads a real Postgres database (Neon) through the deployed API. The Encompass connection is a mock that implements ICE's published webhook and API contracts; no real lender, loan or credential is involved.</Callout>
    <div className="grid-4">
      <Stat label="Connector" value={st.connector.enabledByEnv && st.connector.enabledInDatabase ? "On" : "Paused"} sub={`mode: ${st.connector.mode}`} />
      <Stat label="Ledger events (tenant)" value={v.headSeq} sub={v.ok ? "chain verified" : `break at seq ${v.firstBadSeq}`} tone={v.ok ? "ok" : "danger"} />
      <Stat label="Queue" value={`${st.queue.jobs.done ?? 0} done`} sub={`${(st.queue.jobs.queued ?? 0) + (st.queue.jobs.retry ?? 0)} waiting • ${st.queue.deadLetters} dead-letter`} tone={st.queue.deadLetters ? "warn" : undefined} />
      <Stat label="Webhook receipts" value={st.queue.receipts.count} sub={`last ${when(st.queue.receipts.last)}`} />
    </div>
    {app.can("manage_connector") && <Card title="Pause the connector" sub="Stops accepting notifications for this institution from the next request. Recorded in the admin audit trail.">
      {app.session.isDemo ? <p className="muted sm">Every demo visitor shares this connector, so it cannot be paused from a demo session.</p>
        : <ElevationGate>{st.connector.enabledInDatabase ? <Btn kind="danger" disabled={!!busy} onClick={() => void pause(false)}>Pause</Btn> : <Btn kind="primary" disabled={!!busy} onClick={() => void pause(true)}>Resume</Btn>}</ElevationGate>}
    </Card>}
    <Card title="Send a test notification" sub="Each button builds a synthetic Encompass notification, signs it with the mock subscription's key (or deliberately doesn't) and sends it through the same verification code as the real webhook endpoint.">
      <div className="row gap-s wrap">{VARIANTS.map((x) => <Btn key={x.id} size="sm" kind={x.id === "valid" ? "primary" : "secondary"} disabled={!!busy || !mayRun} onClick={() => send(x.id)} title={"Expected: " + x.expect}>{busy === x.id ? "Sending…" : x.label}</Btn>)}<Btn size="sm" kind="ghost" onClick={load}>Refresh</Btn></div>
      {!mayRun && <p className="muted sm mt">{app.inst !== "crfcu" ? "The mock Encompass instance belongs to Cascade Ridge FCU. Switch institution to send notifications." : "Your role cannot run the simulator."}</p>}
      {last && <div className="mt">
        <KV cols={2} rows={[
          ["Variant", <Mono>{last.variant ?? "—"}</Mono>],
          ["Webhook response", last.webhookResponse ? <span><Badge tone={last.webhookResponse.status < 300 ? "indigo" : "red"}>{last.webhookResponse.status}</Badge> <Mono>{last.webhookResponse.body?.status ?? last.webhookResponse.body?.error}</Mono></span> : String(last.http)],
          ...(last.firstDelivery ? [["First delivery", <span><Badge tone="indigo">{last.firstDelivery.status}</Badge> <Mono>{last.firstDelivery.body?.status}</Mono></span>] as [string, any]] : []),
          ["Processing", last.processing ? last.processing.map((p: any) => `${p.status}${p.newEvents != null ? ` (${p.newEvents} new event(s), ${p.gaps?.length ?? 0} gap(s))` : ""}${p.error ? `: ${p.error}` : ""}`).join("; ") || "nothing queued" : "not queued"],
        ]} />
        {last.processing?.[0]?.gaps?.length > 0 && <div className="mt"><p className="sm"><strong>Evidence gaps recorded (not filled in):</strong></p><ul className="sm">{last.processing[0].gaps.map((g: any, i: number) => <li key={i}><Mono>{g.field}</Mono> — {g.message}</li>)}</ul></div>}
      </div>}
    </Card>
    <Card title="Server ledger (append-only, hash-chained in Postgres)" sub={`${v.fromSeq > 1 ? `Checked the ${v.checked} event(s) since the last checkpoint` : `Checked all ${v.checked} event(s)`}${v.complete ? "" : ", not finished"}: ${v.ok ? "no problem found" : `first break at seq ${v.firstBadSeq} (${v.reason})`}. ${cp ? `Last signed checkpoint at seq ${cp.seq}: MAC ${cp.macValid ? "valid" : "INVALID"}, ${cp.matchesChain ? "matches chain" : "DOES NOT match chain"}.` : "No checkpoint written yet (the worker writes them)."} ${st.ledger.fullPass ? `All events up to seq ${st.ledger.fullPass.throughSeq} were last recomputed ${when(st.ledger.fullPass.completedAt)}.` : ""}`} pad={false}>
      <Table rows={st.ledger.events} rowKey={(e: any) => String(e.seq)} dense pageSize={15} empty={<p className="pad muted">No server events yet. Send a valid notification above.</p>} cols={[
        { key: "seq", label: "Seq", align: "right", render: (e: any) => e.seq },
        { key: "type", label: "Event", render: (e: any) => <Mono>{e.type}</Mono> },
        { key: "loan", label: "Loan (pseudonym)", render: (e: any) => <Mono>{e.subjectRef ?? "—"}</Mono> },
        { key: "at", label: "Occurred", render: (e: any) => when(e.occurredAt) },
        { key: "who", label: "Actor", render: (e: any) => <Mono>{e.payload?.actor ?? "—"}</Mono> },
        { key: "sum", label: "Summary", render: (e: any) => <span className="sm">{e.payload?.summary ?? (e.payload?.summaryEnc ? "(encrypted)" : "")}</span> },
        { key: "hash", label: "Hash", render: (e: any) => <Mono title={`prev ${e.prevHash}`}>{e.hash.slice(0, 12)}…</Mono> },
      ]} />
    </Card>
    <EvidenceCopies e={st.ledger.evidence} mayExport={(["verify_integrity", "export_reports", "view_complaints", "view_protected"] as const).every((p) => app.can(p))} />
    <div className="grid-2">
      <Card title="Recent ingest decisions" sub="Every accept, reject, duplicate, retry and dead-letter is audited. Identifiers are redacted." pad={false}>
        <Table rows={st.audit} rowKey={(a: any) => a.at + a.reason} dense pageSize={10} cols={[
          { key: "at", label: "When", render: (a: any) => when(a.at) },
          { key: "ch", label: "Channel", render: (a: any) => a.channel },
          { key: "d", label: "Decision", render: (a: any) => <Badge tone={["accepted", "processed"].includes(a.decision) ? "indigo" : a.decision === "duplicate" || a.decision === "retry" ? "amber" : a.decision === "info" ? "slate" : "red"}>{a.decision}</Badge> },
          { key: "r", label: "Reason", render: (a: any) => <span className="sm">{a.reason}</span> },
        ]} />
      </Card>
      <Card title="Field mapping (to confirm per institution)" sub="The connector requests only these fields. Identifier fields (names, SSNs, dates of birth) are refused even if misconfigured.">
        <table className="tbl tbl-dense"><thead><tr><th>Concept</th><th>Encompass field</th><th>Status</th></tr></thead><tbody>{Object.entries(st.mapping.fields).map(([k, f]: [string, any]) => <tr key={k}><td className="sm">{f.note}</td><td><Mono>{f.fieldId}</Mono></td><td>{f.confirmed ? <Badge tone="indigo">confirmed</Badge> : <Badge tone="amber">placeholder</Badge>}</td></tr>)}</tbody></table>
        <p className="xs muted mt">Not supplied by Encompass through this connector: {st.mapping.notSupplied.join("; ")}.</p>
      </Card>
    </div>
    <p className="xs muted">Database migrations: {st.database.migrations?.head} • runtime roles {st.database.runtimeRoles.join(", ")} • row-level security on • tenant <Mono>{st.tenant}</Mono> • access {st.access}</p>
  </div>;
}

// Checkpoints of the server ledger, and what exists outside the database to compare them with (docs/EVIDENCE.md).
function EvidenceCopies({ e, mayExport }: { e: any; mayExport: boolean }) {
  if (!e) return null;
  const off = (state: string) => (state === "invalid" ? <Badge tone="red">Misconfigured</Badge> : <span className="muted">Off</span>);
  const cmp = e.lastComparison; const waiting = e.pending.events + (e.archive.state === "not_configured" ? 0 : e.pending.checkpoints + e.pending.timestamps);
  const none = e.archive.state === "not_configured" && e.timestamps.state === "not_configured";
  return <Card title="Signed checkpoints" sub="A checkpoint signs the ledger's last hash after each write. A timestamp from an outside authority proves when it existed. A write-once copy in separate storage shows if records are removed later." pad={false}
    actions={mayExport && e.checkpoints.length > 0 ? <Btn size="sm" icon="download" href="/api/ops?op=evidence-package" download>Evidence package</Btn> : undefined}>
    <div className="pad">
      {none && <Callout tone="info" title="No outside copies here">Timestamps and write-once storage are not switched on for this deployment, so these checkpoints exist only in the database.</Callout>}
      {cmp && !cmp.ok && <Callout tone="danger" title="The ledger differs from the archived copy">{cmp.problem}</Callout>}
      <KV cols={2} rows={[
        ["Timestamps", e.timestamps.state === "ready" ? `${e.timestamps.provider}, at most every ${e.timestamps.everyMinutes} minutes` : off(e.timestamps.state)],
        ["Write-once storage", e.archive.state === "ready" ? (e.archive.lockMode === "BUCKET_DEFAULT" ? "On; the bucket sets how long copies are locked" : `On; copies locked for ${e.archive.retentionDays} days (${e.archive.lockMode.toLowerCase()} mode)`) : off(e.archive.state)],
        ["Compared with the archive", e.archive.state !== "ready" ? off(e.archive.state) : cmp ? `${when(cmp.at)}: ${cmp.ok ? `${cmp.compared} checkpoint(s) match${cmp.complete ? "" : ", older ones not read"}` : "difference found"}` : <span className="muted">Not yet</span>],
        ["Waiting", waiting ? `${waiting} item(s)` : "Nothing"],
        ...(e.explainedDifferences ? [["Explained differences", `${e.explainedDifferences}, recorded by the database owner`] as [string, any]] : []),
      ]} />
    </div>
    <Table rows={e.checkpoints} rowKey={(c: any) => c.seq + c.hash} dense pageSize={10} empty={<p className="pad muted">No checkpoint yet. One is signed after the next event.</p>} cols={[
      { key: "seq", label: "Up to event", align: "right", render: (c: any) => c.seq },
      { key: "h", label: "Ledger hash", render: (c: any) => <Mono title={c.hash}>{c.hash.slice(0, 12)}…</Mono> },
      { key: "at", label: "Signed", render: (c: any) => when(c.signedAt) },
      { key: "ts", label: "Timestamp", render: (c: any) => (c.timestamp ? <span><Badge tone="teal">Verified</Badge> <span className="sm">{when(c.timestamp.at)}, {c.timestamp.provider}</span></span> : <span className="muted">{e.timestamps.state === "ready" ? "Covered by the next one" : "—"}</span>) },
      { key: "ar", label: "Write-once copy", render: (c: any) => (c.archived ? <span><Badge tone="teal">Stored</Badge> <span className="sm">{c.archived.retainUntil ? `locked until ${when(c.archived.retainUntil)}` : when(c.archived.at)}</span></span> : <span className="muted">{e.archive.state !== "ready" ? "—" : e.checkpoints.some((o: any) => o.archived && o.seq > c.seq) ? "Covered by a later copy" : "Waiting"}</span>) },
    ]} />
  </Card>;
}
