// Where passkeys may be used. Separate from passkeys.js because server/session.js needs it on every request.
import { parseGroupMap } from "./oidc.js";

/** { configured: true, rpId, origin } or { configured: false, problems }. Problems name variables, never values. */
export function passkeySettings(e = process.env) {
  const rpId = String(e.LT_WEBAUTHN_RP_ID ?? "").trim(); const raw = String(e.LT_WEBAUTHN_ORIGIN ?? "").trim();
  if (!rpId && !raw) return { configured: false, problems: [] };
  const problems = [];
  let u = null; try { u = new URL(raw); } catch { /* reported below */ }
  const local = u && !e.VERCEL && u.protocol === "http:" && u.hostname === "localhost";
  if (!u || (u.protocol !== "https:" && !local) || u.origin !== raw.replace(/\/$/, "")) problems.push("LT_WEBAUTHN_ORIGIN is not this site's https address");
  if (!rpId) problems.push("LT_WEBAUTHN_RP_ID is not set");
  else if (u && !(u.hostname === rpId || (u.hostname.endsWith("." + rpId) && rpId.includes(".") && rpId !== "vercel.app"))) problems.push("LT_WEBAUTHN_RP_ID must be the host name of LT_WEBAUTHN_ORIGIN or a domain above it that you own");
  return problems.length ? { configured: false, problems } : { configured: true, problems: [], rpId, origin: u.origin };
}

/**
 * Passkeys are for institutions without SSO. An institution in LT_OIDC_GROUP_MAP manages people at its identity
 * provider, and a separate account here would survive somebody leaving, so it has to be allowed by name.
 */
export function passkeyTenantAllowed(tenant, e = process.env) {
  if (String(e.LT_PASSKEY_TENANTS ?? "").split(",").map((x) => x.trim()).includes(tenant)) return true;
  if (!e.LT_OIDC_GROUP_MAP) return true;
  const map = parseGroupMap(e.LT_OIDC_GROUP_MAP);
  return map !== null && ![...map.values()].some((v) => v.tenant === tenant); // an unreadable map allows nobody
}
