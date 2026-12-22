// A software authenticator for tests: answers WebAuthn requests the way a browser and security key would, and can be
// told to misbehave. Test double only; tests/browser/mfa_browser.py runs the same flows with Chrome's own.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const b64 = (b) => Buffer.from(b).toString("base64url");
const sha = (b) => createHash("sha256").update(b).digest();
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

export class Authenticator {
  constructor(origin, { counter = 0 } = {}) { this.origin = origin; this.counter = counter; this.keys = []; }
  flags({ uv = true, up = true, attested = false }) { return Buffer.from([(up ? 1 : 0) | (uv ? 4 : 0) | (attested ? 0x40 : 0)]); }
  /** Creates a passkey. change: { origin, rpId, uv, challenge, type } */
  create(options, change = {}) {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }); const jwk = publicKey.export({ format: "jwk" });
    const id = randomBytes(32); const cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(jwk.x, "base64url"), Buffer.from("225820", "hex"), Buffer.from(jwk.y, "base64url")]);
    const authData = Buffer.concat([sha(change.rpId ?? options.rp.id), this.flags({ ...change, attested: true }), u32(this.counter), Buffer.alloc(16), u16(id.length), id, cose]);
    const text = (s) => Buffer.concat([Buffer.from([0x60 | s.length]), Buffer.from(s)]);
    const attestationObject = Buffer.concat([Buffer.from([0xa3]), text("fmt"), text("none"), text("attStmt"), Buffer.from([0xa0]), text("authData"), Buffer.from([0x59]), u16(authData.length), authData]);
    this.keys.push({ id: b64(id), privateKey, userHandle: options.user.id, rpId: options.rp.id });
    return { id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(clientData(change.type ?? "webauthn.create", change.challenge ?? options.challenge, change.origin ?? this.origin)), attestationObject: b64(attestationObject), transports: ["usb"] } };
  }
  /** Signs in with a passkey (the newest by default). change also takes { key, userHandle, counter, tamper, id }. */
  get(options, change = {}) {
    const key = change.key ?? this.keys.at(-1); const count = change.counter ?? (this.counter ? ++this.counter : 0);
    const authenticatorData = Buffer.concat([sha(change.rpId ?? key.rpId), this.flags(change), u32(count)]);
    const cd = clientData(change.type ?? "webauthn.get", change.challenge ?? options.challenge, change.origin ?? this.origin);
    const signature = sign("sha256", Buffer.concat([authenticatorData, sha(cd)]), key.privateKey);
    if (change.tamper) authenticatorData[36] ^= 1;
    const id = change.id ?? key.id;
    return { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(cd), authenticatorData: b64(authenticatorData), signature: b64(signature), userHandle: change.userHandle ?? key.userHandle } };
  }
}
