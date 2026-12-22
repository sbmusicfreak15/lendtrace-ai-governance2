// Integrity check of a single event record.
import { eventHash } from "./base";
import type { AIEvent } from "./types";

/**
 * Demo history: recompute the hash here. User actions: Postgres recomputed it when the record was read. When part of a
 * record was left out for a role (scope.ts), the check was made before that and its result travels with the record.
 */
export const verifyOne = (e: AIEvent) => (e.withheld ? e.withheld.ok : e.chain === "database" ? e.ok === true : eventHash(e) === e.hash);
