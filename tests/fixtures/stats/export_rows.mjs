// Writes the synthetic dataset's loan facts (from the generator, never a database) and this module's results, so that
// crosscheck.py can refit the same models with statsmodels. Usage: node tests/fixtures/stats/export_rows.mjs <empty folder>
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const d = await import("../../../server/generated/domain.mjs");
const dir = process.argv[2]; if (!dir) throw new Error("output folder required"); mkdirSync(dir, { recursive: true });
const S = d.DEFAULT_CONTROLS;
export const SPECS = [
  { tenant: "crfcu", params: { outcomes: ["denial", "ai_denial", "apr"] } },
  { tenant: "hcb", params: { outcomes: ["denial", "ai_denial", "apr"] } },
  { tenant: "crfcu", params: { outcomes: ["denial", "ai_denial"], attributes: ["cohort"], filters: { from: "2026-04-01" } } },
  { tenant: "crfcu", params: { outcomes: ["denial", "ai_denial"], attributes: ["cohort"], controls: [...S, "residence"], filters: { from: "2026-04-01" } } },
  { tenant: "crfcu", params: { attributes: ["cohort"], controls: ["score", "dti", "delinq24", "utilization"], filters: { product: "auto", branch: "northgate", from: "2025-09-01" } } },
  { tenant: "crfcu", params: { attributes: ["cohort"], controls: ["product"], filters: { to: "2026-03-31" } } },
  { tenant: "crfcu", params: { outcomes: ["apr"], attributes: ["sex"], scoreForm: "bands", counteroffers: "approved" } },
];
const rows = Object.fromEntries(["crfcu", "hcb"].map((t) => [t, d.buildBase(t).loans.map((l) => d.toRow(l, l.mon))]));
for (const [t, rs] of Object.entries(rows)) writeFileSync(join(dir, `${t}.json`), JSON.stringify(rs));
const runs = SPECS.map((s) => { const v = d.normalizeParams(s.params); if (v.error) throw new Error(v.error); return { tenant: s.tenant, params: v.params, results: d.runAnalysis(rows[s.tenant], v.params) }; });
writeFileSync(join(dir, "runs.json"), JSON.stringify(runs));
console.log(`wrote ${Object.values(rows).map((r) => r.length).join(" + ")} rows and ${runs.length} runs to ${dir}`);
