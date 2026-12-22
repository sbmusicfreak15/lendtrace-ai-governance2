// Deletes expired idempotency records of the public API. Writes also purge a few, so this mostly serves quiet tenants.
import { purgeIdempotency } from "../../publicApiStore.js";

export const idempotencyPurge = {
  name: "idempotency-purge",
  async run({ tenants }) {
    let purged = 0;
    for (const t of await tenants()) purged += await purgeIdempotency(t);
    return { counts: { purged } };
  },
};
