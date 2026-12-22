// Public service status (/#/status). Component states only; nothing here identifies an institution.
import { useCallback, useEffect, useState } from "react";
import { Logo, Badge, Callout, Btn } from "../components";
import { fmtDateTime } from "../../lib/core";

type State = "operational" | "degraded" | "outage" | "paused" | "unknown" | "not_scheduled";
interface Status { status: State; checkedAt: string; components: { id: string; name: string; status: State }[] }

const LABEL: Record<State, string> = { operational: "Operational", degraded: "Degraded", outage: "Outage", paused: "Paused", unknown: "Unknown", not_scheduled: "Not scheduled here" };
const TONE: Record<State, "teal" | "amber" | "red" | "slate"> = { operational: "teal", degraded: "amber", outage: "red", paused: "slate", unknown: "slate", not_scheduled: "slate" };
const HEADLINE: Partial<Record<State, string>> = { operational: "All components are operating", degraded: "Some components are degraded", outage: "The service is having an outage" };
const WHAT: Record<string, string> = {
  application: "Pages and APIs. Degraded when server errors are elevated.",
  database: "Where evidence and settings are stored.",
  jobs: "Daily checks, including verification of every evidence ledger. Degraded when a run was missed or failed.",
  connector: "Receives events from the loan origination system. This demonstration uses a simulated system.",
};

export function StatusPage() {
  const [s, setS] = useState<Status | null>(null);
  const [err, setErr] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/ops?op=status", { headers: { accept: "application/json" } });
      if (!r.ok) throw new Error("http " + r.status);
      setS(await r.json()); setErr(false);
    } catch { setErr(true); }
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, [load]);
  return (
    <div className="landing">
      <header className="l-nav"><a className="brand light" href="#/"><Logo size={30} /><div><strong>LendTrace</strong><span>AI governance for lenders</span></div></a><nav /><a className="btn btn-light" href="#/">Product page</a></header>
      <main className="l-sec status-page">
        <div className="eyebrow">Service status</div>
        <h1 aria-live="polite">{err ? "Status is unavailable" : s ? HEADLINE[s.status] ?? LABEL[s.status] : "Checking status…"}</h1>
        {err && <Callout tone="warn" title="The status check did not answer">The application may be unreachable, or this is a static preview without a server. <Btn size="sm" onClick={load}>Try again</Btn></Callout>}
        {s && !err && <>
          <ul className="status-list">{s.components.map((c) => <li key={c.id}><div><strong>{c.name}</strong><span>{WHAT[c.id]}</span></div><Badge tone={TONE[c.status]} dot>{LABEL[c.status]}</Badge></li>)}</ul>
          <p className="muted sm">Checked {fmtDateTime(Date.parse(s.checkedAt))}. This page refreshes every minute.</p>
        </>}
        <p className="muted sm">This is a current reading, not an uptime record. It runs on the same service it reports on, so it may not load during a full outage. Findings about a single institution, such as a failed ledger verification, are never shown here; they go to that institution's operations page.</p>
      </main>
      <footer className="l-foot"><Logo size={20} /><span>LendTrace — portfolio prototype. Synthetic data only. No availability commitment is offered.</span><a href="#/">Product page</a></footer>
    </div>
  );
}
