// Stand-ins for local tests: a timestamp authority made with `openssl ts`, and a small imitation of the S3 calls the
// archive uses. Neither is the real service. Both listen on 127.0.0.1 only.
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`)));
const bodyOf = async (req) => { const b = []; for await (const c of req) b.push(c); return Buffer.concat(b); };
const close = (server) => new Promise((r) => { server.closeAllConnections(); server.close(r); });

// ---------------------------------------------------------------- timestamp authority
export async function startTsa() {
  const dir = mkdtempSync(join(tmpdir(), "lt-tsa-")); const at = (f) => join(dir, f);
  const ssl = (...a) => execFileSync("openssl", a, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  writeFileSync(at("ca.cnf"), `[ca]\ndefault_ca=d\n[d]\ndir=${dir}\nnew_certs_dir=${dir}\ndatabase=${dir}/index.txt\nserial=${dir}/serial\ndefault_md=sha256\npolicy=p\nunique_subject=no\n[p]\ncommonName=supplied\n
[root]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n[inter]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid
[tsa]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,timeStamping\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid
[cross]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,serverAuth\n[both]\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=critical,timeStamping,codeSigning\n`);
  writeFileSync(at("index.txt"), ""); writeFileSync(at("serial"), "1000");
  writeFileSync(at("req.cnf"), "[req]\ndistinguished_name=dn\n[dn]\n");
  const csr = (n) => ssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-config", "req.cnf", "-subj", `/CN=LendTrace local test ${n}`, "-keyout", `${n}.key`, "-out", `${n}.csr`);
  const root = (n) => { csr(n); ssl("x509", "-req", "-in", `${n}.csr`, "-signkey", `${n}.key`, "-days", "3650", "-extfile", "ca.cnf", "-extensions", "root", "-out", `${n}.pem`); };
  const issue = (n, by, ext, from = "20200101000000Z", to = "20400101000000Z") => { csr(n); ssl("ca", "-batch", "-notext", "-config", "ca.cnf", "-in", `${n}.csr`, "-cert", `${by}.pem`, "-keyfile", `${by}.key`, "-extensions", ext, "-startdate", from, "-enddate", to, "-out", `${n}.pem`); };
  root("root"); root("other-root");
  issue("inter", "root", "inter"); issue("other-inter", "other-root", "inter");
  issue("tsa", "inter", "tsa"); issue("expired", "inter", "tsa", "20200101000000Z", "20210101000000Z"); issue("untrusted", "other-inter", "tsa");
  issue("server", "inter", "server"); issue("both", "inter", "both"); issue("not-ca-child", "tsa", "tsa");
  // Like DigiCert's answer: the root's own key, also certified by an older root that we do not pin (a "cross" certificate).
  ssl("ca", "-batch", "-notext", "-config", "ca.cnf", "-in", "root.csr", "-cert", "other-root.pem", "-keyfile", "other-root.key", "-extensions", "cross", "-startdate", "20200101000000Z", "-enddate", "20400101000000Z", "-out", "cross.pem");
  for (const f of ["key", "pem"]) writeFileSync(at("tsa-cross." + f), readFileSync(at("tsa." + f)));
  const pem = (n) => readFileSync(at(n + ".pem"), "utf8");
  for (const [n, chain] of [["tsa", ["inter"]], ["tsa-cross", ["inter", "cross"]], ["expired", ["inter"]], ["untrusted", ["other-inter"]], ["not-ca-child", ["tsa", "inter"]]]) writeFileSync(at(n + ".chain"), chain.map(pem).join(""));
  writeFileSync(at("ts.cnf"), `[tsa]\ndefault_tsa=t\n[t]\nserial=${dir}/tsserial\ncrypto_device=builtin\nsigner_digest=sha256\ndefault_policy=1.2.3.4.1\ndigests=sha256,sha384,sha512\naccuracy=secs:1\nordering=no\ntsa_name=no\ness_cert_id_chain=no\ness_cert_id_alg=sha256\n`);
  writeFileSync(at("tsserial"), "01");

  /** Issues a timestamping certificate that expires `seconds` from now. */
  const issueShort = (seconds) => { issue("short", "inter", "tsa", "20200101000000Z", new Date(Date.now() + seconds * 1000).toISOString().replace(/\D/g, "").slice(0, 14) + "Z"); writeFileSync(at("short.chain"), pem("inter")); };
  let n = 0;
  /** Answers a DER query with the named certificate, using `openssl ts -reply`. */
  const reply = (query, who = "tsa") => {
    const q = at(`q${++n}`), r = at(`r${n}`); writeFileSync(q, query);
    ssl("ts", "-reply", "-config", "ts.cnf", "-queryfile", q, "-signer", `${who}.pem`, "-inkey", `${who}.key`, "-chain", `${who}.chain`, "-out", r);
    return readFileSync(r);
  };
  /** Signs a TSTInfo with any certificate as CMS, for certificates that `openssl ts` itself refuses to use. */
  const signInfo = (tstInfo, who, { cades = true } = {}) => {
    const i = at(`i${++n}`), o = at(`o${n}`); writeFileSync(i, tstInfo);
    ssl("cms", "-sign", "-binary", "-nodetach", "-econtent_type", "1.2.840.113549.1.9.16.1.4", ...(cades ? ["-cades"] : []), "-md", "sha256", "-signer", `${who}.pem`, "-inkey", `${who}.key`, "-certfile", "inter.pem", "-in", i, "-outform", "DER", "-out", o);
    return readFileSync(o);
  };
  const calls = []; const state = { respond: null };
  const server = createServer(async (req, res) => {
    const query = await bodyOf(req); calls.push({ method: req.method, type: req.headers["content-type"], query });
    if (state.respond) return state.respond(req, res, query);
    res.writeHead(200, { "content-type": "application/timestamp-reply" }); res.end(reply(query));
  });
  const url = (await listen(server)) + "/";
  return { url, provider: { url, name: "Local test authority", root: pem("root") }, root: pem("root"), otherRoot: pem("other-root"), rootFile: at("root.pem"), otherRootFile: at("other-root.pem"), calls, state, reply, signInfo, issueShort, ssl, dir,
    close: async () => { await close(server); rmSync(dir, { recursive: true, force: true }); } };
}

// ---------------------------------------------------------------- S3
// Checks the SigV4 signature independently of aws4fetch, the checksum, the conditional header and the lock headers,
// and enforces the lock on DELETE. Behaviour follows Amazon's documentation; it has not been compared with Amazon S3.
const sha = (b) => createHash("sha256").update(b).digest("hex");
const mac = (k, d) => createHmac("sha256", k).update(d).digest();
export async function startS3({ accessKeyId, secretAccessKey, sessionToken = null, region, lockEnabled = true, versioned = true }) {
  const objects = new Map(); // key -> [{ versionId, body, mode, until, marker }], newest last
  const state = { fail: null, allowList: true, pageSize: 1000 }; const calls = [];
  const error = (res, status, code) => { res.writeHead(status, { "content-type": "application/xml" }); res.end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>stand-in</Message></Error>`); };
  const signed = (req, url, body) => {
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? "");
    if (!m || m[1] !== accessKeyId || m[3] !== region) return false;
    if ((req.headers["x-amz-security-token"] ?? null) !== sessionToken) return false; // temporary credentials need it
    const names = m[4].split(";");
    if (Object.keys(req.headers).some((h) => (h.startsWith("x-amz-") || h === "if-none-match") && !names.includes(h))) return false;
    if (Math.abs(Date.now() - Date.parse(req.headers["x-amz-date"].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"))) > 300_000) return false;
    const payload = req.headers["x-amz-content-sha256"];
    if (payload !== "UNSIGNED-PAYLOAD" && payload !== sha(body)) return false;
    const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    const query = [...url.searchParams].map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join("&");
    const canonical = [req.method, url.pathname, query, ...names.map((h) => `${h}:${req.headers[h].trim()}`), "", names.join(";"), payload].join("\n");
    const key = [m[2], region, "s3", "aws4_request"].reduce(mac, "AWS4" + secretAccessKey);
    return mac(key, ["AWS4-HMAC-SHA256", req.headers["x-amz-date"], `${m[2]}/${region}/s3/aws4_request`, sha(canonical)].join("\n")).toString("hex") === m[5];
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1"); const body = await bodyOf(req); const key = url.pathname.slice(1); const h = req.headers;
    calls.push({ method: req.method, key, query: url.search, headers: h });
    if (state.fail) { const f = state.fail; if (f.times !== undefined && --f.times <= 0) state.fail = null; return f.drop ? req.socket.destroy() : error(res, f.status, f.code); }
    if (!signed(req, url, body)) return error(res, 403, "SignatureDoesNotMatch");
    if (req.method === "PUT") {
      const versions = objects.get(key) ?? []; const current = versions.at(-1);
      if (h["if-none-match"] === "*" && current && !current.marker) return error(res, 412, "PreconditionFailed");
      if (h["x-amz-checksum-sha256"] && h["x-amz-checksum-sha256"] !== createHash("sha256").update(body).digest("base64")) return error(res, 400, "BadDigest");
      const mode = h["x-amz-object-lock-mode"]; const until = h["x-amz-object-lock-retain-until-date"];
      if (Boolean(mode) !== Boolean(until)) return error(res, 400, "InvalidArgument");
      if (mode && !lockEnabled) return error(res, 400, "InvalidRequest");
      if (mode && !h["content-md5"] && !h["x-amz-sdk-checksum-algorithm"]) return error(res, 400, "InvalidRequest");
      const versionId = versioned ? randomBytes(12).toString("hex") : null;
      objects.set(key, [...(versioned ? versions : []), { versionId, body, mode: mode ?? null, until: until ? new Date(until) : null }]);
      res.writeHead(200, versionId ? { "x-amz-version-id": versionId } : {}); return res.end();
    }
    if (req.method === "GET" && url.searchParams.has("versions")) {
      if (!state.allowList) return error(res, 403, "AccessDenied");
      const all = [...objects.keys()].filter((k) => k.startsWith(url.searchParams.get("prefix") ?? "") && k > (url.searchParams.get("key-marker") ?? "")).sort();
      const page = all.slice(0, state.pageSize);
      const xml = page.flatMap((k) => objects.get(k).map((v) => (v.marker ? `<DeleteMarker><Key>${k}</Key><VersionId>${v.versionId}</VersionId></DeleteMarker>` : `<Version><Key>${k}</Key><VersionId>${v.versionId}</VersionId></Version>`)));
      res.writeHead(200, { "content-type": "application/xml" });
      return res.end(`<?xml version="1.0"?><ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${all.length > page.length}</IsTruncated>${all.length > page.length ? `<NextKeyMarker>${page.at(-1)}</NextKeyMarker><NextVersionIdMarker>x1</NextVersionIdMarker>` : ""}${xml.join("")}</ListVersionsResult>`);
    }
    return error(res, 405, "MethodNotAllowed");
  });
  const url = await listen(server);
  return { url, objects, calls, state,
    /** What someone with delete rights could do: a plain delete adds a marker; deleting a locked version is refused. */
    remove(key, versionId) {
      const versions = objects.get(key) ?? [];
      if (!versionId) { versions.push({ marker: true, versionId: randomBytes(12).toString("hex") }); return "marker"; }
      const v = versions.find((x) => x.versionId === versionId);
      if (v?.until && v.until > new Date()) return "AccessDenied";
      objects.set(key, versions.filter((x) => x !== v)); return "deleted";
    },
    close: () => close(server) };
}
