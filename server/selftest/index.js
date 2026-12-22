// Track-specific self-test checks, run by server/selftest.js on preview deployments.
// Each module exports default async ({ check, c, as, attempt, inRollback }) => { await check(name, async () => ({ ok, detail })); }
//   c           owner connection (never commit through it: wrap work in inRollback(c, fn))
//   as(c, role, tenant)   SET LOCAL ROLE + tenant, inside inRollback
//   attempt(c, sql, params)   runs a statement expected to fail, in a savepoint
// Checks that need real logins use withTenant()/withRole() and must clean up after themselves.
import auth from "./auth.js";
import actions from "./actions.js";
import signin from "./signin.js";
import analysis from "./analysis.js";
import ops from "./ops.js";
import documents from "./documents.js";
import publicApi from "./publicApi.js";
import mfa from "./mfa.js";
import review from "./review.js";
import evidence from "./evidence.js";

export const TRACK_CHECKS = [auth, actions, signin, analysis, ops, documents, publicApi, review, evidence, mfa];
