// Sign-in with the institution's identity provider: OpenID Connect authorization code flow with PKCE, state and
// nonce, through the openid-client library (no protocol code of our own). Works with Okta, Entra ID and Auth0; see
// docs/AUTH.md for the setup. When the LT_OIDC_* variables are not set, this is off and everything else works.
//
// A person gets in only when their identity provider puts them in a group listed in LT_OIDC_GROUP_MAP. There is no
// default role: no listed group, or groups that map to different roles, means they are refused with a clear message.
import { isLocalHostname, publicOrigin } from "./config.js";
import { withRole } from "./db.js";
import { decryptField, encryptField, sha256Hex } from "./keys.js";
import { needsStrongMfa, strongMfaProblem, strongMfaSettings } from "./mfa.js";
import * as domain from "./generated/domain.mjs";

export const CALLBACK_PATH = "/api/auth/callback";
export const FLOW_COOKIE = "lt_flow";
const REQUIRED = ["LT_OIDC_ISSUER", "LT_OIDC_CLIENT_ID", "LT_OIDC_CLIENT_SECRET", "LT_OIDC_GROUP_MAP"];

/** A refusal with a stable code; the page shows the matching message (src/ui/session.tsx). */
export class SignInError extends Error {
  constructor(code, detail) { super(code); this.name = "SignInError"; this.code = code; this.detail = detail; }
}

export function parseGroupMap(text) {
  let m;
  try { m = JSON.parse(text); } catch { return null; }
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  const out = new Map();
  for (const [group, v] of Object.entries(m)) {
    if (!group || !v || typeof v !== "object" || !/^[a-z0-9_-]{2,40}$/.test(String(v.tenant)) || !domain.isRole(v.role)) return null;
    out.set(group, { tenant: v.tenant, role: v.role });
  }
  return out.size ? out : null;
}

/** { configured: true, … } or { configured: false, problems: [variable names or short notes; never values] }. */
export function oidcSettings(e = process.env) {
  const missing = REQUIRED.filter((k) => !e[k]);
  if (missing.length === REQUIRED.length) return { configured: false, problems: [] };
  const problems = missing.map((k) => `${k} is not set`);
  let issuer = null;
  if (e.LT_OIDC_ISSUER) {
    try { issuer = new URL(e.LT_OIDC_ISSUER); } catch { /* reported below */ }
    const local = issuer && !e.VERCEL && issuer.protocol === "http:" && isLocalHostname(issuer.hostname);
    if (!issuer || (issuer.protocol !== "https:" && !local)) problems.push("LT_OIDC_ISSUER must be an https address");
  }
  const groupMap = e.LT_OIDC_GROUP_MAP ? parseGroupMap(e.LT_OIDC_GROUP_MAP) : null;
  if (e.LT_OIDC_GROUP_MAP && !groupMap) problems.push("LT_OIDC_GROUP_MAP is not a valid map of group to { tenant, role }");
  const origin = publicOrigin(e);
  if (!origin) problems.push("LT_PUBLIC_ORIGIN is not set to this site's https address");
  if (problems.length) return { configured: false, problems };
  return {
    configured: true, issuer, clientId: e.LT_OIDC_CLIENT_ID, clientSecret: e.LT_OIDC_CLIENT_SECRET, groupMap, origin,
    groupsClaim: e.LT_OIDC_GROUPS_CLAIM || "groups", scopes: e.LT_OIDC_SCOPES || "openid profile email", redirectUri: origin + CALLBACK_PATH,
    strong: strongMfaSettings(e),
  };
}

/** Only a path on this site: "/…" but not "//host" or "/\host". Anything else becomes the app's start page. */
export function safeReturnPath(v, fallback = "/#/app") {
  if (typeof v !== "string" || v.length > 300 || !/^\/(?![/\\])[\x21-\x7e]*$/.test(v)) return fallback;
  const base = "https://lendtrace.invalid";
  try { const u = new URL(v, base); const path = u.pathname + u.search + u.hash;
    // "/x/..//host" is a path until it is normalized, and then it is "//host": check what will actually be sent.
    return u.origin === base && !u.pathname.startsWith("/api/") && new URL(path, base).origin === base ? path : fallback; } catch { return fallback; }
}

/** Exactly one (tenant, role) from the ID token's groups, or a refusal. */
export function mapGroups(claims, { groupMap, groupsClaim }) {
  const raw = claims[groupsClaim];
  const groups = Array.isArray(raw) ? raw.filter((g) => typeof g === "string") : typeof raw === "string" ? [raw] : null;
  if (!groups) throw new SignInError("groups_missing"); // claim not configured, or too many groups to list (Entra ID)
  const hits = new Map();
  for (const g of groups) { const m = groupMap.get(g); if (m) hits.set(`${m.tenant}|${m.role}`, m); }
  if (!hits.size) throw new SignInError("not_assigned");
  if (hits.size > 1) throw new SignInError("ambiguous_groups");
  return [...hits.values()][0];
}

export function personFrom(claims) {
  const name = [claims.name, claims.preferred_username, claims.email].find((x) => typeof x === "string" && x.trim());
  return {
    // Stable per person and provider; the provider's own identifier is not stored.
    user: "SSO-" + sha256Hex(claims.iss + "|" + claims.sub).slice(0, 20).toUpperCase(),
    userName: (name ?? "Signed-in user").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 80) || "Signed-in user",
  };
}

// ---------------------------------------------------------------- provider configuration (cached while warm)

let cached = null; // { key, at, client }
async function provider(s) {
  const oidc = await import("openid-client");
  const key = sha256Hex([s.issuer.href, s.clientId, s.clientSecret].join("|"));
  if (!cached || cached.key !== key || Date.now() - cached.at > 3600_000) {
    const insecure = s.issuer.protocol === "http:"; // localhost only (oidcSettings)
    const client = await oidc.discovery(s.issuer, s.clientId, s.clientSecret, undefined, { timeout: 8, execute: insecure ? [oidc.allowInsecureRequests] : [] });
    oidc.enableNonRepudiationChecks(client); // also verify the ID token's signature against the provider's keys
    cached = { key, at: Date.now(), client };
  }
  return { oidc, client: cached.client };
}

const aad = (what) => "auth_flow|" + what;

// Sign-in attempts in Postgres (role lt_auth). Tests pass an in-memory store with the same three functions.
export const dbStore = {
  save: (f) => withRole("auth", (c) => c.query("INSERT INTO lt.auth_flows (state_hash, browser_hash, nonce_enc, verifier_enc, return_to, strong) VALUES ($1,$2,$3,$4,$5,$6)",
    [f.stateHash, f.browserHash, f.nonceEnc, f.verifierEnc, f.returnTo, f.strong])),
  /** Uses up the stored attempt. It must exist, be under 10 minutes old and belong to this browser. */
  take: (stateHash, browserHash) => withRole("auth", async (c) => {
    await c.query("SELECT set_config('lt.flow_hash', $1, true)", [stateHash]);
    const r = (await c.query("DELETE FROM lt.auth_flows WHERE state_hash = $1 AND browser_hash = $2 AND expires_at > now() RETURNING nonce_enc, verifier_enc, return_to, strong", [stateHash, browserHash])).rows[0];
    return r ? { nonceEnc: r.nonce_enc, verifierEnc: r.verifier_enc, returnTo: r.return_to, strong: r.strong } : null;
  }),
  tenantExists: (tenant) => withRole("auth", async (c) => (await c.query("SELECT 1 FROM lt.tenants WHERE id = $1", [tenant])).rowCount === 1),
};

/**
 * Starts a sign-in: stores the one-time state and returns the address to send the browser to.
 * strong: ask for a fresh sign-in with phishing-resistant MFA (what is asked never replaces checking the answer).
 */
export async function startSignIn(s, { returnTo, browserToken, strong = false }, store = dbStore) {
  const { oidc, client } = await provider(s);
  const state = oidc.randomState(); const nonce = oidc.randomNonce(); const verifier = oidc.randomPKCECodeVerifier();
  const url = oidc.buildAuthorizationUrl(client, {
    redirect_uri: s.redirectUri, scope: s.scopes, response_type: "code", state, nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
    ...(strong ? { prompt: "login", max_age: String(s.strong.maxAgeSeconds), ...(s.strong.acr.length ? { acr_values: s.strong.acr.join(" ") } : {}) } : {}),
  });
  await store.save({ stateHash: sha256Hex(state), browserHash: sha256Hex(browserToken), nonceEnc: encryptField(nonce, aad("nonce")), verifierEnc: encryptField(verifier, aad("verifier")), returnTo: safeReturnPath(returnTo), strong });
  return url;
}

/** Finishes a sign-in. params: the callback's query. Returns who the person is, or throws SignInError. */
export async function finishSignIn(s, { params, browserToken }, store = dbStore) {
  const states = params.getAll("state");
  if (states.length !== 1 || !states[0] || !browserToken) throw new SignInError("sign_in_expired");
  const flow = await store.take(sha256Hex(states[0]), sha256Hex(browserToken));
  if (!flow) throw new SignInError("sign_in_expired");
  if (params.get("error") === "unmet_authentication_requirements") throw new SignInError("strong_mfa_unmet");
  if (params.get("error")) throw new SignInError(params.get("error") === "access_denied" ? "provider_denied" : "provider_error", params.get("error").slice(0, 60));

  const { oidc, client } = await provider(s);
  // The address is rebuilt from configuration; only the query comes from the request.
  const current = new URL(s.redirectUri); current.search = params.toString();
  let claims;
  try {
    const tokens = await oidc.authorizationCodeGrant(client, current, {
      pkceCodeVerifier: decryptField(flow.verifierEnc, aad("verifier")), expectedState: states[0], expectedNonce: decryptField(flow.nonceEnc, aad("nonce")), idTokenExpected: true,
    });
    claims = tokens.claims();
  } catch (e) {
    // Codes and claim names only: the provider's response may contain tokens.
    throw new SignInError("verification_failed", [e?.code, e?.cause?.claim ?? e?.cause?.cause?.claim, e?.error].filter((x) => typeof x === "string").join(" ").slice(0, 120));
  }
  // From here the identity is verified, so repeated refusals can be counted per account (kept only as a keyed hash).
  const refuse = (e) => { if (e instanceof SignInError) e.account = personFrom(claims).user; throw e; };
  let mapped; try { mapped = mapGroups(claims, s); } catch (e) { refuse(e); }
  const { tenant, role } = mapped;
  if (!(await store.tenantExists(tenant))) refuse(new SignInError("unknown_institution"));
  const weak = strongMfaProblem(claims, s.strong);
  if (weak && needsStrongMfa(role)) {
    const err = new SignInError(weak.code, weak.detail);
    if (weak.canStepUp && !flow.strong) err.stepUp = safeReturnPath(flow.returnTo); // ask the provider once, explicitly
    refuse(err);
  }
  return {
    tenant, role, strongMfa: !weak, ...personFrom(claims), returnTo: safeReturnPath(flow.returnTo),
    authTime: new Date((Number.isFinite(claims.auth_time) ? claims.auth_time : claims.iat) * 1000),
    amr: Array.isArray(claims.amr) ? claims.amr.filter((x) => typeof x === "string").slice(0, 10).map((x) => x.slice(0, 40)) : [],
  };
}

