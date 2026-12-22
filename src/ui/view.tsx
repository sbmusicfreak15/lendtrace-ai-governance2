// Shared UI for server-computed views and for data that is still loading.
import type { ReactNode } from "react";
import { Btn, Callout, Restricted } from "./components";
import type { ViewResult } from "./api";

/** Loading / error placeholder for a server view. */
export function ViewStatus({ v, what = "data" }: { v: ViewResult<unknown>; what?: string }) {
  if (v.error) {
    if (v.error.status === 403) return <Restricted reason={v.error.reason || "Your role does not have access to this view."} />;
    return <Callout tone="danger" title={`Could not load ${what}`}>{v.error.reason || v.error.code} <Btn size="sm" onClick={v.reload}>Retry</Btn></Callout>;
  }
  return <div className="view-loading" role="status" aria-live="polite"><div className="loading-bar"><div /></div><span className="muted sm">Computing from the database…</span></div>;
}

