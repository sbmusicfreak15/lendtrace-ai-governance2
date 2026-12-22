// Administration → Operations: alerts and scheduled job runs from the server (/api/ops?op=overview), not from the
// browser's synthetic dataset. Read-only: reviewing dead letters needs an API key (docs/RUNBOOK.md).
import { useCallback, useEffect, useState } from "react";
import { useApp } from "../ctx";
import { Card, Btn, Badge, Callout, Empty, KV, Mono, Stat, Table } from "../components";
import { fmtDateTime } from "../../lib/core";

const when = (iso?: string | null) => (iso ? fmtDateTime(Date.parse(iso)) : "—");
const words = (s: string) => s.replace(/[_-]/g, " ");
const secs = (ms?: number | null) => (ms == null ? "—" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const OUTCOME: Record<string, "teal" | "amber" | "red" | "slate" | "indigo"> = { ok: "teal", partial: "amber", failed: "red", abandoned: "red", running: "indigo", skipped: "slate" };

function delivery(a: any, webhook?: string) {
  if (a.demo) return "Shown here only: caused by the demo";
  if (a.status === "recovered" && a.recoveryNotifiedAt) return "Alert and recovery sent";
  if (a.notified) return `Sent ${when(a.lastNotifiedAt)}`;
  if (a.deliveryFailures) return `Not delivered (${a.deliveryFailures} failed)`;
  return webhook === "not_configured" ? "Shown here only" : a.status === "open" ? "Waiting to send" : "Not sent";
}

export function OperationsPanel() {
  const app = useApp();
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/ops?op=overview", { headers: { accept: "application/json" }, credentials: "same-origin" });
      const j = await r.json();
      if (!r.ok) { setErr(r.status === 401 ? "Your session has ended. Sign in again." : `HTTP ${r.status}: ${j.error ?? "error"}`); return; }
      setD(j); setErr("");
    } catch { setErr("The operations API runs on the deployed site; it is not available in a static preview."); }
  }, [app.inst]);
  useEffect(() => { setD(null); load(); }, [load]);

  if (err) return <Callout tone="warn" title="Operations view unavailable">{err}</Callout>;
  if (!d) return <Card><p className="muted">Loading alerts and job runs…</p></Card>;
  const p = d.platform; const open = d.alerts.filter((a: any) => a.status === "open");
  const waiting = p?.jobs.some((j: any) => !j.lastRunAt);
  const missed = p?.jobs.filter((j: any) => j.missed).length ?? 0;
  return <div className="stack">
    <Callout tone="sim" title="Server monitoring">These are alerts about LendTrace itself, read from the server. The lending alerts on the Overview are part of the synthetic dataset. {!d.platform && "Job runs and server errors for the whole service are kept by the people who run LendTrace."}</Callout>
    <div className="grid-4">
      <Stat label="Open alerts" value={open.length} tone={open.some((a: any) => a.severity === "critical") ? "danger" : open.length ? "warn" : "ok"} sub={open.length ? "see below" : "nothing needs attention"} />
      {p && <Stat label="Server errors, 24 hours" value={p.errors24h} sub={`alert at ${p.rules.errorThreshold} in ${p.rules.errorWindowMinutes} minutes`} />}
      {p && <Stat label="Scheduled jobs" value={p.cronExpected ? (missed ? `${missed} missed` : waiting ? "Waiting for a run" : "On schedule") : "Not scheduled here"} tone={missed ? "warn" : undefined} sub={p.jobs.map((j: any) => `${j.job}: ${j.lastRunAt ? when(j.lastRunAt) : "no run yet"}`).join(" • ")} />}
      {p && <Stat label="Alert delivery" value={p.webhook === "ready" ? "Webhook" : p.webhook === "invalid" ? "Misconfigured" : "This page only"} tone={p.webhook === "invalid" ? "danger" : undefined} sub={p.webhook === "ready" ? `reminder every ${p.rules.reminderHours} hours while open` : p.webhook === "invalid" ? "the webhook address was refused" : "no webhook is configured"} />}
    </div>
    <Card title="Alerts" sub="One alert stays open per problem, however often it is seen. It closes when the check passes again." pad={false}
      actions={<Btn size="sm" kind="ghost" onClick={load}>Refresh</Btn>}>
      <Table rows={d.alerts} rowKey={(a: any) => String(a.id)} dense pageSize={15} empty={<Empty title="No alerts recorded" icon="check">An alert appears here when a check finds a problem.</Empty>} cols={[
        { key: "s", label: "Status", render: (a: any) => <Badge tone={a.status === "recovered" ? "slate" : a.severity === "critical" ? "red" : "amber"}>{a.status === "recovered" ? "Recovered" : a.severity === "critical" ? "Critical" : "Warning"}</Badge> },
        { key: "t", label: "Alert", render: (a: any) => <div><strong>{a.title}</strong><div className="sm muted">{a.status === "recovered" ? a.recoveryNote : a.detail}</div></div> },
        { key: "sc", label: "Scope", render: (a: any) => (a.scope === "platform" ? "Platform" : <Mono>{d.tenant}</Mono>) },
        { key: "o", label: "Opened", render: (a: any) => when(a.openedAt) },
        { key: "r", label: "Recovered", render: (a: any) => when(a.recoveredAt) },
        { key: "d", label: "Delivery", render: (a: any) => <span className="sm">{delivery(a, p?.webhook)}</span> },
      ]} />
    </Card>
    <Card title="Job runs" sub="Scheduled jobs run once a day, which is the limit of the current hosting plan." pad={false}>
      <Table rows={d.runs} rowKey={(r: any) => String(r.id)} dense pageSize={10} empty={<Empty title="No job runs recorded" icon="clock">The first scheduled run appears here.</Empty>} cols={[
        { key: "j", label: "Job", render: (r: any) => <Mono>{r.job}</Mono> },
        { key: "tr", label: "Started by", render: (r: any) => (r.trigger === "cron" ? "Schedule" : "Operator") },
        { key: "at", label: "Started", render: (r: any) => when(r.startedAt) },
        { key: "dur", label: "Duration", align: "right", render: (r: any) => secs(r.durationMs) },
        { key: "o", label: "Outcome", render: (r: any) => <Badge tone={OUTCOME[r.outcome] ?? "slate"}>{words(r.outcome)}</Badge> },
        { key: "du", label: "Steps", render: (r: any) => <span className="sm">{r.duties.map((x: any) => words(x.name) + (x.outcome === "ok" ? "" : ` (${words(x.outcome)})`)).join(", ") || "—"}</span> },
      ]} />
    </Card>
    <Card title="How quickly problems are noticed">
      <KV rows={[
        ["Permanently failed connector job", "When it happens, in the background of the same request."],
        ["Elevated server errors", "When the error that crosses the alert level is logged."],
        ["Failed ledger verification", "New events: within seconds of the write that follows them, or at the daily check. Older events are recomputed in passes that take a day, or several on a very large ledger."],
        ["Records removed from the end of the ledger", "Within about ten minutes of the next write, or at the daily check, when write-once storage is switched on. Without it, removing the newest records together with their checkpoints is not detected."],
        ["Missed scheduled job", `After ${p?.rules.missedAfterHours ?? 26} hours without a run, and only once the site receives a request.`],
        ["Whole site down", "Not detected from inside. Use an external uptime monitor on the status address."],
      ]} />
    </Card>
  </div>;
}
