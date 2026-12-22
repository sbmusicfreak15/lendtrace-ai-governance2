// Which services outside LendTrace this self-test really called. A deployment can pass every check while none of them has
// ever been contacted, so the answer names them.
import { config } from "../config.js";
import { archiveConfig } from "../evidence/archive.js";
import { tsaConfig } from "../evidence/tsa.js";

export const TSA_CHECK = "Evidence: a timestamp from the configured authority verifies";
export const ARCHIVE_CHECK = "Evidence: the bucket locks an object, refuses to replace it and can be listed";

/** results: the finished checks. A service counts as exercised only if a check called it. */
export function externalServices(results, e = process.env) {
  const ran = (name) => results.some((r) => r.name === name && !r.notTested);
  const setting = (state, variable) => (state === "not_configured" ? `${variable} is not set` : state === "invalid" ? "its settings are not accepted, so nothing was sent" : "its check did not run");
  const { encompass } = config();
  return [
    { service: "Timestamp authority (DigiCert)", exercised: tsaConfig().state === "ready" && ran(TSA_CHECK), why: setting(tsaConfig().state, "LT_TSA_URL") },
    { service: "Write-once storage (Amazon S3)", exercised: archiveConfig().state === "ready" && ran(ARCHIVE_CHECK), why: setting(archiveConfig().state, "LT_EVIDENCE_BUCKET") },
    { service: "Encompass API (ICE Mortgage Technology)", exercised: false, why: encompass.mode === "mock" ? "the built-in mock answered in its place" : "the self-test never calls the live API" },
    { service: "Identity provider for single sign-on", exercised: false, why: e.LT_OIDC_ISSUER ? "the self-test does not sign in" : "LT_OIDC_ISSUER is not set" },
    { service: "Alert webhook", exercised: false, why: e.LT_ALERT_WEBHOOK_URL ? "the self-test sends no message" : "LT_ALERT_WEBHOOK_URL is not set" },
  ].map(({ why, ...s }) => (s.exercised ? s : { ...s, why }));
}

/** One plain sentence for the top of the answer. */
export function selftestSummary({ passed, failed, notTested }, services) {
  const off = services.filter((s) => !s.exercised).map((s) => s.service);
  return `${passed} checks passed, ${failed} failed${notTested ? `, ${notTested} could not be tested here` : ""}. ${off.length ? `NOT exercised: ${off.join("; ")}. A pass says nothing about ${off.length === 1 ? "that service" : "those services"}.` : "Every external service was called."}`;
}
