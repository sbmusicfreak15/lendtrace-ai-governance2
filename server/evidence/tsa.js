// RFC 3161 timestamps: ask a timestamp authority to sign a checkpoint's hash, and verify what comes back.
//
// Library: pkijs (with asn1js) parses and verifies the signed token. node:crypto then checks the certificate chain a
// second time. pkijs does not check everything RFC 3161 asks for, so verifyResponse() adds: exactly one signer, signed
// attributes of the right type, no SHA-1 or MD5, the signing-certificate attribute, and the timestamping key usage.
//
// Only the SHA-256 of the statement leaves the application. Off unless LT_TSA_URL is set, and that URL must belong to
// a provider listed here with a compiled-in root certificate.
import { createHash, randomBytes, webcrypto, X509Certificate } from "node:crypto";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import { statementOf } from "./names.js";
import { DIGICERT_TRUSTED_ROOT_G4 } from "./roots.js";

const crypto = new pkijs.CryptoEngine({ name: "node", crypto: webcrypto });
const TIMEOUT_MS = 5000;
const MAX_RESPONSE = 64 * 1024;
const CLOCK_SKEW_MS = 5 * 60_000;
const OID = { sha256: "2.16.840.1.101.3.4.2.1", sha384: "2.16.840.1.101.3.4.2.2", sha512: "2.16.840.1.101.3.4.2.3", tstInfo: "1.2.840.113549.1.9.16.1.4",
  signedData: "1.2.840.113549.1.7.2", contentType: "1.2.840.113549.1.9.3", signingCert: "1.2.840.113549.1.9.16.2.12", signingCertV2: "1.2.840.113549.1.9.16.2.47",
  timeStamping: "1.3.6.1.5.5.7.3.8", extKeyUsage: "2.5.29.37" };
const STRONG = { [OID.sha256]: "sha256", [OID.sha384]: "sha384", [OID.sha512]: "sha512" };

// DigiCert publishes this address with http only. The answer is signed and carries our random nonce, so a changed or
// replayed answer is refused; someone on the network path could see the hash or block the request.
const PROVIDERS = [{ url: "http://timestamp.digicert.com/", name: "DigiCert", root: DIGICERT_TRUSTED_ROOT_G4 }];

export class TimestampError extends Error { constructor(code) { super(code); this.name = "TimestampError"; this.code = code; } }
const refuse = (code) => { throw new TimestampError(code); };

// Local tests use their own authority. Never available on Vercel.
let testProvider = null;
export function setTestProvider(p) {
  if (process.env.VERCEL || process.env.VERCEL_ENV) throw new Error("test provider is not available on Vercel");
  testProvider = p;
}

export function tsaConfig(raw = process.env.LT_TSA_URL) {
  if (testProvider) return { state: "ready", provider: testProvider };
  if (!raw) return { state: "not_configured" };
  let url;
  try { url = new URL(String(raw).trim()).href; } catch { return { state: "invalid" }; }
  const provider = PROVIDERS.find((p) => p.url === url);
  return provider ? { state: "ready", provider } : { state: "invalid" };
}

const sha256 = (b) => createHash("sha256").update(b).digest();
const toArrayBuffer = (b) => new Uint8Array(b).buffer;
const hex = (i) => Buffer.from(i.valueBlock.valueHexView).toString("hex").replace(/^(00)+(?=..)/, "");

export function buildRequest(digest, nonce) {
  const req = new pkijs.TimeStampReq({
    version: 1, certReq: true, nonce: new asn1js.Integer({ valueHex: toArrayBuffer(nonce) }),
    messageImprint: new pkijs.MessageImprint({ hashAlgorithm: new pkijs.AlgorithmIdentifier({ algorithmId: OID.sha256, algorithmParams: new asn1js.Null() }), hashedMessage: new asn1js.OctetString({ valueHex: toArrayBuffer(digest) }) }),
  });
  return Buffer.from(req.toSchema().toBER());
}

// The certificates exactly as sent, so that hashes over them are computed on the original bytes.
function rawCertificates(token) {
  const set = token.valueBlock.value[1]?.valueBlock.value[0]?.valueBlock.value.find((v) => v.idBlock.tagClass === 3 && v.idBlock.tagNumber === 0);
  return (set?.valueBlock.value ?? []).filter((c) => c instanceof asn1js.Sequence).map((c) => Buffer.from(c.valueBeforeDecodeView));
}

// ESSCertID / ESSCertIDv2 (RFC 5035): which certificate the authority says it signed with.
function certificateHash(attributes) {
  for (const a of attributes) {
    if (a.type !== OID.signingCert && a.type !== OID.signingCertV2) continue;
    const parts = a.values[0]?.valueBlock.value[0]?.valueBlock.value[0]?.valueBlock.value ?? [];
    const explicit = a.type === OID.signingCertV2 && parts[0] instanceof asn1js.Sequence;
    const alg = a.type === OID.signingCert ? "sha1" : explicit ? STRONG[parts[0].valueBlock.value[0].valueBlock.toString()] : "sha256";
    const value = parts[explicit ? 1 : 0];
    if (alg && value instanceof asn1js.OctetString) return { alg, value: Buffer.from(value.valueBlock.valueHexView) };
  }
  return null;
}

// From the signer up to the pinned root, using node:crypto only.
function checkChain(signer, others, root, at) {
  const valid = (c) => at >= new Date(c.validFrom) && at <= new Date(c.validTo);
  // Certificates allowed below this one (RFC 5280 pathLenConstraint); neither library enforces it here.
  const pathLength = (c) => { const v = pkijs.Certificate.fromBER(c.raw).extensions?.find((x) => x.extnID === "2.5.29.19")?.parsedValue?.pathLenConstraint; return v === undefined ? Infinity : typeof v === "number" ? v : Number("0x" + hex(v)); };
  const strongKey = (c) => { const k = c.publicKey; return k.asymmetricKeyType !== "rsa" || k.asymmetricKeyDetails.modulusLength >= 2048; };
  let current = signer;
  for (let depth = 0; depth < 6; depth++) {
    if (!valid(current)) refuse("certificate_not_valid_at_time");
    const issuer = [root, ...others].find((c) => c.ca && c.fingerprint256 !== current.fingerprint256 && current.checkIssued(c) && current.verify(c.publicKey));
    if (!issuer || pathLength(issuer) < depth) refuse("untrusted_certificate");
    if (!strongKey(current) || !strongKey(issuer)) refuse("weak_algorithm");
    if (issuer.fingerprint256 === root.fingerprint256) { if (!valid(root)) refuse("certificate_not_valid_at_time"); return; }
    current = issuer;
  }
  refuse("untrusted_certificate");
}

/**
 * Verifies a DER-encoded TimeStampResp for `data`. `nonce` and `now` are given for a fresh answer and left out when a
 * stored one is checked again. Returns { time, serial, policy }; throws TimestampError with a short code.
 */
export async function verifyResponse(der, { data, root, nonce = null, now = null }) {
  const rootCert = new X509Certificate(root);
  let resp, signed, info, raw;
  try {
    const parsed = asn1js.fromBER(toArrayBuffer(der));
    if (parsed.offset !== der.length) refuse("malformed");
    resp = new pkijs.TimeStampResp({ schema: parsed.result });
    if (![0, 1].includes(resp.status.status)) refuse("not_granted");
    if (resp.timeStampToken?.contentType !== OID.signedData) refuse("malformed");
    raw = rawCertificates(asn1js.fromBER(toArrayBuffer(der)).result.valueBlock.value[1]);
    signed = new pkijs.SignedData({ schema: resp.timeStampToken.content });
    if (signed.encapContentInfo.eContentType !== OID.tstInfo) refuse("malformed");
    info = pkijs.TSTInfo.fromBER(signed.encapContentInfo.eContent.getValue());
  } catch (e) { throw e instanceof TimestampError ? e : new TimestampError("malformed"); }

  // ---- the statement
  if (info.version !== 1) refuse("malformed");
  if (info.messageImprint.hashAlgorithm.algorithmId !== OID.sha256 || !sha256(data).equals(Buffer.from(info.messageImprint.hashedMessage.valueBlock.valueHexView))) refuse("wrong_imprint");
  if (nonce && (!info.nonce || hex(info.nonce) !== Buffer.from(nonce).toString("hex").replace(/^(00)+(?=..)/, ""))) refuse("wrong_nonce");
  if (now !== null && Math.abs(info.genTime.getTime() - now) > CLOCK_SKEW_MS) refuse("implausible_time");

  // DigiCert also sends its root's key certified by an older root, for old systems (a "cross" certificate). Following it
  // would lead past the root we pin, so any other certificate for the pinned root's own key is left out. This cannot add
  // trust: the chain still has to end at the pinned certificate itself.
  const rootKey = rootCert.publicKey.export({ type: "spki", format: "der" });
  const forRootKey = (c) => { try { const x = new X509Certificate(c); return x.fingerprint256 !== rootCert.fingerprint256 && x.publicKey.export({ type: "spki", format: "der" }).equals(rootKey); } catch { return refuse("malformed"); } };
  const kept = raw.map((r) => !forRootKey(r));
  if ((signed.certificates?.length ?? 0) !== raw.length) refuse("malformed");
  signed.certificates = signed.certificates.filter((_, i) => kept[i]);
  raw = raw.filter((_, i) => kept[i]);

  // ---- the signature and certificate chain (pkijs), as of the time in the token
  if (signed.signerInfos.length !== 1) refuse("malformed");
  const signer = signed.signerInfos[0]; const attributes = signer.signedAttrs?.attributes ?? [];
  if (!STRONG[signer.digestAlgorithm.algorithmId]) refuse("weak_algorithm");
  const types = attributes.filter((a) => a.type === OID.contentType);
  if (types.length !== 1 || types[0].values[0]?.valueBlock.toString() !== OID.tstInfo) refuse("malformed");
  let result;
  try {
    result = await signed.verify({ signer: 0, data: toArrayBuffer(data), checkChain: true, trustedCerts: [pkijs.Certificate.fromBER(rootCert.raw)], passedWhenNotRevValues: true, extendedMode: true }, crypto);
  } catch (e) { refuse(e?.code === 5 ? "untrusted_certificate" : "bad_signature"); }
  if (result.signatureVerified !== true || !result.signerCertificate) refuse("bad_signature");

  // ---- the signing certificate is the one named in the signed attributes, and may only be used for timestamping
  const named = certificateHash(attributes);
  if (!named) refuse("no_signing_certificate");
  const certs = raw.map((r) => { try { return new X509Certificate(r); } catch { return refuse("malformed"); } });
  const mine = certs.find((c) => createHash(named.alg).update(c.raw).digest().equals(named.value));
  if (!mine || !Buffer.from(pkijs.Certificate.fromBER(mine.raw).tbsView).equals(Buffer.from(result.signerCertificate.tbsView))) refuse("wrong_signing_certificate");
  const eku = result.signerCertificate.extensions?.find((x) => x.extnID === OID.extKeyUsage);
  if (!eku?.critical || mine.keyUsage?.length !== 1 || mine.keyUsage[0] !== OID.timeStamping) refuse("not_a_timestamping_certificate");
  checkChain(mine, certs.filter((c) => c !== mine), rootCert, info.genTime);

  return { time: info.genTime, serial: hex(info.serialNumber), policy: info.policy };
}

/**
 * Checks a stored row again. The columns next to the response are only the application's notes, so time, serial and
 * provider are taken from the signed answer. Null unless it covers this checkpoint and leads to a root we know.
 */
export async function readStamp(row, point) {
  for (const p of [testProvider, ...PROVIDERS]) {
    if (!p) continue;
    try { const v = await verifyResponse(row.response, { data: Buffer.from(statementOf(point)), root: p.root }); return { response: row.response, gen_time: v.time, serial: v.serial, provider: p.name }; }
    catch (e) { if (!(e instanceof TimestampError)) throw e; }
  }
  return null;
}

async function readLimited(res) {
  const chunks = []; let size = 0;
  for await (const c of res.body ?? []) { size += c.length; if (size > MAX_RESPONSE) refuse("response_too_large"); chunks.push(c); }
  return Buffer.concat(chunks);
}

/** Requests and verifies a timestamp for `data` (bytes). Returns { response, time, serial, provider }. */
export async function requestTimestamp(data, { fetchImpl = fetch } = {}) {
  const { state, provider } = tsaConfig();
  if (state !== "ready") refuse(state);
  const nonce = randomBytes(16); nonce[0] = (nonce[0] & 0x7f) | 0x01; // positive, and never shortened when encoded
  let der;
  try {
    const res = await fetchImpl(provider.url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "content-type": "application/timestamp-query", accept: "application/timestamp-reply" }, body: buildRequest(sha256(data), nonce) });
    if (res.status !== 200) refuse("http_" + res.status);
    if (!/^application\/timestamp-reply\b/i.test(res.headers.get("content-type") ?? "")) refuse("wrong_content_type");
    der = await readLimited(res);
  } catch (e) { throw e instanceof TimestampError ? e : new TimestampError(e?.name === "TimeoutError" ? "timeout" : "connection_failed"); }
  const v = await verifyResponse(der, { data, root: provider.root, nonce, now: Date.now() });
  return { response: der, time: v.time, serial: v.serial, provider: provider.name };
}
