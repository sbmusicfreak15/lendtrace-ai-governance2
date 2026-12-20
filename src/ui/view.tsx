// Shared UI for server-computed views and for data that is still loading.
import type { ReactNode } from "react";
import { useApp } from "./ctx";
import { Btn, Callout, Card, Restricted } from "./components";
import type { ViewResult } from "./api";

/** Loading / error placeholder for a server view. */
export function ViewStatus({ v, what = "data" }: { v: ViewResult<unknown>; what?: string }) {
  if (v.error) {
    if (v.error.status === 403) return <Restricted reason={v.error.reason || "Your role does not have access to this view."} />;
    return <Callout tone="danger" title={`Could not load ${what}`}>{v.error.reason || v.error.code} <Btn size="sm" onClick={v.reload}>Retry</Btn></Callout>;
  }
  return <div className="view-loading" role="status" aria-live="polite"><div className="loading-bar"><div /></div><span className="muted sm">Computing from the database…</span></div>;
}

/** Shown on server-computed pages when this browser has journaled actions the server does not know about yet. */
export function LocalActionsNote() {
  const { s } = useApp();
  const n = s.journal.length;
  if (!n) return null;
  return <Callout tone="info" title={`${n} action${n > 1 ? "s" : ""} recorded in this browser`}>Figures on this page are computed on the server from the database. Actions you record in this demo are still kept in this browser's journal and appear on the case, governance and evidence pages; they reach these figures once actions move to the server.</Callout>;
}

/** Wraps pages that read the full in-browser record set (loaded from the database in the background). */
export function RequireFull({ children }: { children: ReactNode }) {
  const app = useApp();
  if (app.s.full) return <>{children}</>;
  const t = app.tenant;
  return <div className="page"><Card title="Loading records from the database" sub="Applications, decisions and the AI activity ledger are loaded in pages; this view needs all of them.">
    <div className="loading-bar"><div style={{ width: `${Math.round((t.progress.done / Math.max(1, t.progress.total)) * 100)}%`, animation: "none" }} /></div>
    <p className="muted sm">{t.progress.done} of {t.progress.total} parts loaded.</p>
    {t.restError && <Callout tone="danger" title="Loading stopped">{t.restError}</Callout>}
  </Card></div>;
}
