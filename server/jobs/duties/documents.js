// Safety net for documents whose preparation was cut short, then expiry. Normally the queue is empty here.
import { expireDocuments, processDocument } from "../../documents/queue.js";

export const documentQueue = {
  name: "document-queue", reserveMs: 12_000,
  async run({ tenants, remainingMs }) {
    const counts = { ready: 0, retry: 0, failed: 0, expired: 0 };
    for (const t of await tenants()) {
      counts.expired += await expireDocuments(t);
      // At most a few per institution and run, and never into the last seconds of the function's time.
      for (let i = 0; i < 5 && remainingMs() > 10_000; i++) { const r = await processDocument(t); if (!r) break; counts[r]++; if (r === "retry") break; }
    }
    return { counts };
  },
};
