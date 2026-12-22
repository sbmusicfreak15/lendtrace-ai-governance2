// Visitors to the shared synthetic workspaces start from a clean state every day. Nothing is deleted: a reset starts a new
// workspace epoch (docs/ACTIONS.md). Only the scheduled run does this; an institution's own key cannot.
import { resetDemoWorkspaces } from "../../actions.js";
import { SkipDuty } from "../run.js";

export const workspaceReset = {
  name: "demo-workspace-reset", platformOnly: true, reserveMs: 3000,
  async run({ actor, tenants }) {
    if (actor !== "cron") throw new SkipDuty("scheduled_run_only");
    const all = await resetDemoWorkspaces({ tenants: await tenants(), actor: "cron" });
    return { counts: { reset: all.filter((r) => r.reset).length }, response: { workspaceResets: all } };
  },
};
