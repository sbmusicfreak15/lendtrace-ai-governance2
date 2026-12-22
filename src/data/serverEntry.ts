// Server-side entry point: everything the seeder and the API functions reuse from the domain code.
// Bundled by scripts/build-server.mjs into server/generated/domain.mjs.
export { buildBase, splitLoan, joinLoan, eventHash, GENERATOR_VERSION, DEMO_TENANTS, DEFAULT_THRESHOLDS, type BaseDataset } from "./base";
export { canonical } from "../lib/core";
export { stateFromBase, forkState, applyServerAction, replayActions, comparableState, normalizePayload, actionFromRow, actionDenied, permForAction, refreshIntegrations, ActionError, Store } from "./store";
export * from "./actionSchema";
export * from "./views";
export * from "./workspaceViews";
export * from "./documents";
export { reportCsv } from "./reports";
export { REPORTS } from "./reportList";
export { draftResponse } from "./reconstruct";
export { can, permsFor, routeAccess, ALL_PERMS, ELEVATED_PERMS, PERM_LABELS, STRONG_MFA_ROLES } from "./permissions";
export { INSTITUTIONS, ROLES, EMPLOYEES, DEMO_USER_FOR_ROLE, empById, roleLabel } from "./reference";
export * from "./approvals";
export * from "./scope";
export * from "./stats/index";
