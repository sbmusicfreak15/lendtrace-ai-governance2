// A stand-in identity provider for tests: OpenID Connect discovery, keys, authorization and token endpoints on
// localhost. It checks the client secret, redirect address, one-time code and PKCE like a real provider, and can be
// told to misbehave (set idp.next before the token call). By default it says the person used a passkey, as Okta does
// (acr phr). next.claims overrides claims (null leaves one out); a function gets the authorization request's query.
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

export async function startIdp({ clientId = "lendtrace-test", clientSecret = "test-only-client-secret" } = {}) {
  const good = await generateKeyPair("RS256"); const other = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(good.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map();
  const idp = { clientId, clientSecret, next: {}, person: { sub: "u-1", name: "Test Person", groups: ["lt-compliance"] }, tokenCalls: 0, redirectUris: new Set() };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, idp.issuer);
    const json = (status, o) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, { issuer: idp.issuer, authorization_endpoint: idp.issuer + "/authorize", token_endpoint: idp.issuer + "/token", jwks_uri: idp.issuer + "/jwks",
        response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"] });
    }
    if (url.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      if (q.get("client_id") !== clientId || q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !idp.redirectUris.has(q.get("redirect_uri"))) return json(400, { error: "invalid_request" });
      const back = new URL(q.get("redirect_uri")); back.searchParams.set("state", q.get("state"));
      if (idp.next.deny) back.searchParams.set("error", idp.next.deny === true ? "access_denied" : idp.next.deny);
      else {
        const code = randomBytes(16).toString("hex");
        idp.lastRequest = q; codes.set(code, { query: q, nonce: q.get("nonce"), challenge: q.get("code_challenge"), redirectUri: q.get("redirect_uri") });
        back.searchParams.set("code", code);
      }
      res.statusCode = 302; res.setHeader("location", back.href); return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      idp.tokenCalls++;
      let raw = ""; for await (const ch of req) raw += ch;
      const f = new URLSearchParams(raw); const c = codes.get(f.get("code")); codes.delete(f.get("code"));
      if (f.get("client_id") !== clientId || f.get("client_secret") !== clientSecret) return json(401, { error: "invalid_client" });
      if (!c || c.redirectUri !== f.get("redirect_uri") || createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url") !== c.challenge) return json(400, { error: "invalid_grant" });
      const n = idp.next; const now = Math.floor(Date.now() / 1000);
      const { sub, ...claims } = { amr: ["pwd", "mfa"], acr: "phr", auth_time: now - 5, ...idp.person, ...(typeof n.claims === "function" ? n.claims(c.query) : n.claims) };
      for (const k of Object.keys(claims)) if (claims[k] === null) delete claims[k];
      const token = await new SignJWT({ ...claims, nonce: n.nonce ?? c.nonce })
        .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(n.issuer ?? idp.issuer).setAudience(n.audience ?? clientId).setSubject(sub)
        .setIssuedAt(n.expired ? now - 7200 : now).setExpirationTime(n.expired ? now - 3600 : now + 300).sign(n.wrongKey ? other.privateKey : good.privateKey);
      return json(200, { access_token: "test-access-token", token_type: "Bearer", expires_in: 300, id_token: token });
    }
    return json(404, { error: "not_found" });
  });
  await new Promise((r) => server.listen(0, "localhost", r));
  idp.issuer = `http://localhost:${server.address().port}`;
  idp.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return idp;
}
