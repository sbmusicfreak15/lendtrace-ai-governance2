// Monitoring's own daily duties.
import { withRole, withTenant } from "../../db.js";
import { checkConditions } from "../../ops/conditions.js";

export const operationsCheck = {
  name: "operations-check", reserveMs: 3000,
  async run({ tenant }) {
    const failures = await checkConditions({ tenant, only: Boolean(tenant) });
    if (failures.length) throw failures[0].error;
    return {};
  },
};

export const operationsPrune = {
  name: "operations-prune", platformOnly: true,
  async run({ tenants }) {
    let pruned = await withRole("ops", async (c) => (await c.query("SELECT lt.ops_prune() AS n")).rows[0].n);
    for (const t of await tenants()) pruned += await withTenant("ops", t, async (c) => (await c.query("SELECT lt.ops_prune() AS n")).rows[0].n);
    return { counts: { pruned } };
  },
};
