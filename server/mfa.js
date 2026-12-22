// Phishing-resistant MFA for privileged roles when people sign in through their institution's identity provider.
// The roles and the reason for each are in STRONG_MFA_ROLES (src/data/permissions.ts). For those roles a sign-in is
// refused unless the signed ID token itself proves strong MFA; a missing claim, an unknown value or missing
// configuration all mean refused. What Okta, Entra ID and Auth0 send, with sources, is in docs/MFA.md.
//
//   LT_OIDC_STRONG_AMR   alternatives separated by commas; values joined with + must all be present in amr.
//                        Example for Entra ID: fido+mfa,hwk+ngcmfa+mfa
//   LT_OIDC_STRONG_ACR   accepted acr values, also requested through acr_values. Example for Okta: phr,phrh
//   LT_OIDC_STRONG_MAX_AGE_SECONDS   how old auth_time may be (default 3600, 300 to 28800)
// When both AMR and ACR are set, both must hold.
import * as domain from "./generated/domain.mjs";

// amr values that do not show a phishing-resistant method on their own. An alternative made only of these would also
// accept a text message or a push approval, so it is refused as a configuration mistake unless acr is checked too.
const NOT_PROOF = new Set(["pwd", "pin", "kba", "mfa", "mca", "otp", "totp", "hotp", "sms", "tel", "email", "emailotp", "swk", "rsa", "ngcmfa", "wia", "wiaormfa", "fed", "user", "geo", "rba",
  "face", "fpt", "iris", "retina", "vbm", "x509", "push", "duo", "symantec", "google_otp", "okta_verify", "oauth_otp", "oath_otp", "multipleauthn", "none"]);
// hwk says that a key in hardware was used, which a push approval can also do. It counts only next to a value that says how.
const HWK_WITH = ["ngcmfa", "rsa", "x509"];
const provesNothing = (alt) => { const v = alt.map((x) => x.toLowerCase()); return v.every((x) => NOT_PROOF.has(x) || (x === "hwk" && !HWK_WITH.some((y) => v.includes(y)))); };
// acr values that name a weaker or unspecific level, whoever sends them.
const WEAK_ACR = /^(0|1|urn:okta:loa:.*|http:\/\/schemas\.openid\.net\/pape\/policies\/2007\/06\/(multi-factor|none).*)$/i;
// These say how phishing-resistant the method was, not that two factors were used, so amr has to show the second one.
const RESISTANT_ONLY = new Set(["phr", "phrh"]);
const TOKEN = /^[\x21\x23-\x2b\x2d-\x5b\x5d-\x7e]{1,100}$/; // printable ASCII without space, quote, comma or backslash

const list = (v) => String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean);

/** { configured, problems, amr: string[][], acr: string[], maxAgeSeconds }. Problems name variables, never values. */
export function strongMfaSettings(e = process.env) {
  const amr = list(e.LT_OIDC_STRONG_AMR).map((alt) => alt.split("+").map((x) => x.trim()));
  const acr = list(e.LT_OIDC_STRONG_ACR);
  const problems = [];
  if (amr.some((alt) => alt.some((x) => !TOKEN.test(x))) || acr.some((x) => !TOKEN.test(x))) problems.push("LT_OIDC_STRONG_AMR or LT_OIDC_STRONG_ACR has an empty or invalid value");
  if (acr.some((x) => WEAK_ACR.test(x))) problems.push("LT_OIDC_STRONG_ACR lists a level that does not mean phishing-resistant");
  if (!acr.length && amr.some(provesNothing)) problems.push("LT_OIDC_STRONG_AMR has an alternative that a text message or push approval could also meet");
  if (!amr.length && acr.some((x) => RESISTANT_ONLY.has(x))) problems.push("LT_OIDC_STRONG_ACR uses phr or phrh, so LT_OIDC_STRONG_AMR must also be set (usually mfa)");
  let maxAgeSeconds = 3600;
  if (e.LT_OIDC_STRONG_MAX_AGE_SECONDS) {
    const n = Number(e.LT_OIDC_STRONG_MAX_AGE_SECONDS);
    if (Number.isInteger(n) && n >= 300 && n <= 28800) maxAgeSeconds = n; else problems.push("LT_OIDC_STRONG_MAX_AGE_SECONDS must be a whole number from 300 to 28800");
  }
  return { configured: (amr.length > 0 || acr.length > 0) && problems.length === 0, problems, amr, acr, maxAgeSeconds };
}

export const needsStrongMfa = (role) => Object.hasOwn(domain.STRONG_MFA_ROLES, role);

const show = (v) => [].concat(v ?? []).filter((x) => typeof x === "string").slice(0, 10).map((x) => x.replace(/[^\x21-\x7e]/g, "?").slice(0, 40)).join("+") || "none";

/**
 * Why these ID token claims do not prove strong, recent MFA, or null when they do.
 * { code, detail, canStepUp }: canStepUp means asking the provider once more, explicitly, may help.
 */
export function strongMfaProblem(claims, s, now = Date.now()) {
  if (!s?.configured) return { code: "strong_mfa_not_configured", detail: s?.problems?.join("; ") || "LT_OIDC_STRONG_AMR and LT_OIDC_STRONG_ACR are not set", canStepUp: false };
  const amr = Array.isArray(claims.amr) ? claims.amr.filter((x) => typeof x === "string") : [];
  const amrOk = !s.amr.length || s.amr.some((alt) => alt.every((x) => amr.includes(x)));
  const acrOk = !s.acr.length || (typeof claims.acr === "string" && s.acr.includes(claims.acr));
  if (!amrOk || !acrOk) return { code: "strong_mfa_required", detail: `amr=${show(claims.amr)} acr=${show(claims.acr)}`, canStepUp: s.acr.length > 0 };
  // auth_time itself, never a fallback to when the token was issued: a silent sign-in issues a new token for an old one.
  const age = Number.isFinite(claims.auth_time) ? now / 1000 - claims.auth_time : null;
  if (age === null) return { code: "strong_mfa_no_time", detail: "auth_time missing", canStepUp: true };
  if (age > s.maxAgeSeconds || age < -120) return { code: "strong_mfa_stale", detail: `auth_time ${Math.round(age)}s ago`, canStepUp: true };
  return null;
}
