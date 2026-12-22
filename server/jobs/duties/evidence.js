// Daily: sign, archive and timestamp whatever is missing, compare every ledger with the archive, and keep the alerts current.
import { anchor, evidenceConfigured, noteBehind } from "../../evidence/anchor.js";
import { SkipDuty } from "../run.js";

export const evidenceCopies = {
  name: "evidence-copies", reserveMs: 8000,
  async run({ tenants, remainingMs }) {
    const cfg = evidenceConfigured(); const evidence = []; const counts = { archived: 0, stamped: 0, failures: 0 };
    const off = cfg.archive === "not_configured" && cfg.timestamps === "not_configured";
    for (const t of await tenants()) {
      if (!off) {
        const r = await anchor(t, { daily: true, remainingMs: () => remainingMs() - 5000 });
        counts.archived += r.archived; counts.stamped += r.stamped; counts.failures += r.failures.length;
        evidence.push({ tenant: t, archived: r.archived, stamped: r.stamped, matchesArchive: r.comparison?.ok ?? null, failures: r.failures });
      }
      await noteBehind(t);
    }
    if (off) throw new SkipDuty("evidence_not_configured");
    // Settings that are present but wrong would otherwise stay unnoticed until something is late.
    if (cfg.archive === "invalid" || cfg.timestamps === "invalid") throw new Error("evidence settings are not valid");
    return { counts, response: { evidence } };
  },
};
