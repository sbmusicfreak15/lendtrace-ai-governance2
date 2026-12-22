// Client for saved fair-lending regression runs (/api/data?op=analysis).
import { ApiError, apiGet } from "./api";
import { noteContact, refreshAuth } from "./auth";
import type { Params, ReproductionReason, Results } from "../data/stats/index";
import type { RoleId } from "../data/types";

/** The records a run was computed from: the loaded dataset plus this epoch's recorded actions up to seq. */
export interface WorkspacePosition { epoch: number; seq: number; action: string | null; decisions: number }
export interface RunHeader {
  design: string; workspace: WorkspacePosition;
  runNo: number; methodVersion: string; params: Params; paramsHash: string; datasetDigest: string; snapshotHash: string; rowsSelected: number; resultsHash: string;
  runtime: string; createdBy: string; createdRole: RoleId; identitySource: "demo" | "session"; createdAt: string;
}
/** Why a role limited to aggregates does not get a run's results. */
export type Withheld = "recorded_decisions" | "selection";
export interface Run extends RunHeader { results: Results | null; groupCountsWithheld?: boolean; withheld?: Withheld }
export interface RunSummary extends RunHeader { family: Results["family"] | null; differences: number | null; withheld?: Withheld }
export interface Reproduction {
  runNo: number; status: "reproduced" | "differs"; checks: { stored: boolean; dataset: boolean; workspace: boolean; method: boolean; snapshot: boolean | null; results: boolean | null };
  reasons: ReproductionReason[]; workspace: WorkspacePosition; since: { reset: boolean; actions: number | null };
  resultsHash: { saved: string; recomputed: string | null } | null; methodVersion: { saved: string; current: string }; difference: { differing: number; maxRelative: number | null; paths: string[] } | null; checkedAt: string;
}

export const listRuns = () => apiGet<{ runs: RunSummary[]; total: number }>({ op: "analysis", part: "list" });
export const getRun = (id: number) => apiGet<{ run: Run }>({ op: "analysis", part: "run", id }).then((r) => r.run);
export const reproduceRun = (id: number) => apiGet<Reproduction>({ op: "analysis", part: "reproduce", id });
/** Saves a run. Who saves it, for which institution, comes from the session. */
export async function createRun(params: Partial<Params>): Promise<Run> {
  let res: Response;
  try { res = await fetch("/api/data?op=analysis", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", accept: "application/json", "x-lt-request": "1" }, body: JSON.stringify({ params }) }); }
  catch { throw new ApiError(0, "network_error", "Could not reach the server."); }
  let body: any = null; try { body = await res.json(); } catch { /* non-JSON error page */ }
  if (res.status === 401) void refreshAuth(); else noteContact();
  if (!res.ok) throw new ApiError(res.status, body?.error ?? "http_" + res.status, body?.reason ?? body?.message);
  return body.run as Run;
}
