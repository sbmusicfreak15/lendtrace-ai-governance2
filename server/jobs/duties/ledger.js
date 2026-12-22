// Verifies every ledger, writes signed checkpoints, and opens or closes the verification alert.
import { log } from "../../log.js";
import { noteVerification, verificationProblem } from "../../ops/conditions.js";
import { verifyAndCheckpoint } from "../../store.js";

export const ledgerVerification = {
  name: "ledger-verification", reserveMs: 5000,
  async run({ tenants }) {
    const checkpoints = []; let broken = 0;
    for (const t of await tenants()) {
      const r = await verifyAndCheckpoint(t, { write: true });
      const problem = verificationProblem(r);
      checkpoints.push({ tenant: t, chainOk: r.verification.ok, checkpointOk: !r.checkpoint || (r.checkpoint.macValid && r.checkpoint.matchesChain), headSeq: r.verification.headSeq, wrote: Boolean(r.wroteCheckpoint), firstBadSeq: r.verification.firstBadSeq });
      if (problem) { broken++; log("error", "ledger verification failed", { tenant: t, seq: r.verification.firstBadSeq, reason: problem }); }
      try { await noteVerification(t, r, { force: true }); } catch (e) { log("warn", "verification alert could not be recorded", { tenant: t, error: e }); }
    }
    // The duty did its work even when it found a broken chain; that has its own alert, addressed to the tenant.
    // The run record only says how many ledgers were checked, because it is shared across tenants.
    return { counts: { ledgers: checkpoints.length }, response: { checkpoints } };
  },
};
