// Server-side entry point: everything the seeder and the API functions reuse from the domain code.
// Bundled by scripts/build-server.mjs into server/generated/domain.mjs.
export { buildBase, splitLoan, joinLoan, eventHash, GENERATOR_VERSION, DEMO_TENANTS, DEFAULT_THRESHOLDS, type BaseDataset } from "./base";
export { canonical } from "../lib/core";
export { stateFromBase } from "./store";
export * from "./views";
