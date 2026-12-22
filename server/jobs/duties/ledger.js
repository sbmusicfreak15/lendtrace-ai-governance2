// Verifies what is new in every ledger, writes signed checkpoints, continues the rolling full verification, and opens or
// closes the alerts. What each part detects is described in docs/EVIDENCE.md, section 2.
import { verifyDaily } from "../../ledger.js";
import { log } from "../../log.js";
import { noteFullPass, noteVerification, verificationProblem } from "../../ops/conditions.js";

const LEAVE_MS = 20_000; // for the duties after this one; copying evidence waits for other services

export const ledgerVerification = {
  name: "ledger-verification", reserveMs: 5000,
  async run({ tenants, remainingMs }) {
    const results = await verifyDaily(await tenants(), { deadline: Date.now() + Math.max(3000, remainingMs() - LEAVE_MS) });
    const checkpoints = []; let unfinished = 0;
    for (const [t, r] of results) {
      const problem = verificationProblem(r); const v = r.verification;
      if (!v.complete) unfinished++;
      checkpoints.push({ tenant: t, chainOk: v.chainOk, checkpointOk: !r.failedCheckpoint, headSeq: v.headSeq, wrote: Boolean(r.wroteCheckpoint), firstBadSeq: v.firstBadSeq, complete: v.complete, fullPass: r.fullPass, sweep: r.sweep });
      if (problem) log("error", "ledger verification failed", { tenant: t, seq: v.firstBadSeq, reason: problem });
      try { await noteVerification(t, r, { force: true }); await noteFullPass(t, r); } catch (e) { log("warn", "verification alert could not be recorded", { tenant: t, error: e }); }
    }
    // The duty did its work even when it found a broken chain; that has its own alert, addressed to the tenant.
    // The run record only says how many ledgers were checked, because it is shared across tenants.
    return { counts: { ledgers: checkpoints.length, unfinished }, response: { checkpoints } };
  },
};
