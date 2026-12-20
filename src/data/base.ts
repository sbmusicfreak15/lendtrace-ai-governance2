// The base synthetic dataset: what is seeded into Postgres and what the browser store starts from.
// buildBase() is deterministic (fixed seed, fixed demo clock). The event hash chain and the deliberately
// tampered demo records are computed here, so the database holds exactly the records the app verifies.

import { canonical, sha256, pad } from "../lib/core";
import { generate } from "./generate";
import { AI_SYSTEMS, VENDORS, POLICY_VERSIONS_SEED, INTEGRATIONS_SEED } from "./reference";
import type {
  AANotice, AIEvent, AISystem, ActivityLog, Alert, Complaint, ExamPackage, ImportBatch, Incident, IntegrationSource,
  Loan, MonitoringInfo, Override, PolicyVersion, Thresholds, Vendor,
} from "./types";

// Bump when the generator or the base-building rules change, so deployed databases are reseeded.
export const GENERATOR_VERSION = "2026-12-20.1";

export const LOAN_COUNTS: Record<string, number> = { crfcu: 5000, hcb: 900 };
export const DEMO_TENANTS = Object.keys(LOAN_COUNTS);

export const DEFAULT_THRESHOLDS: Thresholds = { airReview: 0.8, ppReview: 0.05, minSample: 30, pValue: 0.05, overrideRateMultiple: 2.5, psiAlert: 0.2, approvalShiftPp: 0.05, overrideRateAlert: 0.15, aaNoticeDays: 30 };

const HCB_SYSTEMS = ["AIS-001", "AIS-002", "AIS-003", "AIS-004", "AIS-005", "AIS-007", "AIS-010", "AIS-012"];

export interface BaseDataset {
  inst: string;
  loans: Loan[]; overrides: Override[]; notices: AANotice[]; events: AIEvent[];
  alerts: Alert[]; complaints: Complaint[]; incidents: Incident[];
  examPackages: ExamPackage[]; importBatches: ImportBatch[]; activity: ActivityLog[];
  aiSystems: AISystem[]; vendors: Vendor[]; policyVersions: PolicyVersion[]; integrations: IntegrationSource[];
  thresholds: Thresholds; tamperedIds: string[];
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

export function eventHash(e: Omit<AIEvent, "hash"> | AIEvent) {
  const { hash: _h, ...rest } = e as AIEvent;
  return sha256(e.prevHash + "|" + canonical(rest));
}

export function buildBase(inst: string): BaseDataset {
  const ds = generate(inst, LOAN_COUNTS[inst] ?? 1000);
  const raw = (ds.events as any[]).slice().sort((a, b) => a.ingestedAt - b.ingestedAt || a.at - b.at);
  const events: AIEvent[] = []; const keyToId = new Map<string, string>();
  let prev = "0".repeat(64);
  raw.forEach((r, i) => {
    const { _key, ...rest } = r;
    const seq = i + 1;
    const e = { ...rest, inst, id: "EV-" + pad(seq, 7), seq, prevHash: prev } as AIEvent;
    e.hash = eventHash(e); prev = e.hash; events.push(e); keyToId.set(_key, e.id);
  });
  // Demo records altered "out of band" after hashing, so integrity verification has something to find.
  const tamperedIds: string[] = [];
  for (const t of ds.tamper) {
    const id = keyToId.get(t.key); if (!id) continue;
    const e = events[+id.slice(3) - 1]; (e as any)[t.field] = t.value; tamperedIds.push(id);
  }
  let aiSystems = clone(AI_SYSTEMS);
  if (inst === "hcb") aiSystems = aiSystems.filter((a) => HCB_SYSTEMS.includes(a.id));
  return {
    inst, loans: ds.loans, overrides: ds.overrides, notices: ds.notices, events,
    alerts: ds.alerts, complaints: ds.complaints, incidents: ds.incidents,
    examPackages: ds.examPackages, importBatches: ds.importBatches, activity: ds.activity,
    aiSystems, vendors: clone(VENDORS), policyVersions: clone(POLICY_VERSIONS_SEED), integrations: clone(INTEGRATIONS_SEED),
    thresholds: { ...DEFAULT_THRESHOLDS }, tamperedIds,
  };
}

// ---------- splitting loans into application and decision records (as stored in Postgres)

// Fields recorded by the decisioning process (AI, policy, human review, final decision, notice).
export const DECISION_FIELDS = [
  "aiSystemId", "modelVersionId", "aiAt", "aiRec", "aiReasonCodes", "aiScore", "aiScoreDefined", "docAnalysis",
  "policyVersionId", "checks", "policyPass", "exceptionRequested", "exception",
  "reviewRequired", "queue", "reviewer", "reviewAt", "reviewStatus", "overrideId",
  "final", "finalAt", "finalReasons", "decidedBy", "apr", "approvedAmount", "approvedTerm", "recApr", "pricingVersionId",
  "noticeId", "processingHours", "defaulted12m",
] as const;
const DECISION_SET = new Set<string>(DECISION_FIELDS);

/** Splits a loan into its application record, its decision record and its monitoring record. */
export function splitLoan(l: Loan) {
  const application: Record<string, unknown> = {}; const decision: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(l)) {
    if (k === "mon") continue;
    (DECISION_SET.has(k) ? decision : application)[k] = v;
  }
  return { application, decision, monitoring: l.mon };
}

/** Rebuilds a loan. Monitoring data is attached only when supplied (it is stored separately and restricted). */
export function joinLoan(application: Record<string, unknown>, decision: Record<string, unknown>, mon?: MonitoringInfo): Loan {
  const l = { ...application, ...decision } as unknown as Loan;
  if (mon) l.mon = mon; else delete (l as any).mon;
  return l;
}

/** Stable content hash of a base dataset (used to decide whether a database needs reseeding). */
export function baseDigest(b: BaseDataset) {
  return sha256(canonical(b));
}
