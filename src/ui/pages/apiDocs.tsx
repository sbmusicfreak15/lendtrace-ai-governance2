// Public API reference (/#/docs/api), rendered from shared/openapi.js, the same document the API serves and the tests check.
// "Try it" is offered only for GET operations. A pasted API key lives in this component's state: it is never written to
// storage, the URL or a curl example, it is sent only to this site, and it is gone when the page is left or reloaded.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { openapi, SCOPES_BY_ROLE } from "../../../shared/openapi.js";
import { Badge, Btn, Callout, Icon, Logo, Mono, cx } from "../components";

type Any = any;
const spec: Any = openapi;
const deref = (o: Any): Any => (o?.$ref ? o.$ref.slice(2).split("/").reduce((x: Any, k: string) => x[k], spec) : o);
const JSON_TYPE = "application/json";

interface Op { id: string; method: string; path: string; op: Any }
const OPS: Op[] = Object.entries(spec.paths).flatMap(([path, item]: [string, Any]) => Object.entries(item).map(([m, op]: [string, Any]) => ({ id: op.operationId, method: m.toUpperCase(), path, op })));
const GUIDES: [string, string][] = [["start", "Getting started"], ["auth", "Keys, roles and scopes"], ["errors", "Errors"], ["idempotency", "Safe retries"], ["limits", "Rate and size limits"], ["paging", "Pagination"]];
const link = (id: string) => `#/docs/api?s=${id}`;
const origin = () => (typeof location === "undefined" ? "https://<deployment>" : location.origin);

function typeName(s: Any): string {
  const t = deref(s);
  if (t.oneOf) return t.oneOf.map(typeName).join(" or ");
  if (t.const) return `"${t.const}"`;
  if (Array.isArray(t.type)) return t.type.join(" or ");
  if (t.type === "array") return `array of ${typeName(t.items)}`;
  return t.format ? `${t.type} (${t.format})` : t.type ?? "any";
}
function rules(s: Any): string {
  const t = deref(s); const out: string[] = [];
  if (t.enum) out.push(t.enum.length > 6 ? "" : "One of " + t.enum.join(", "));
  if (t.minimum != null && t.maximum != null) out.push(`${t.minimum} to ${t.maximum}`);
  if (t.maxLength) out.push(`at most ${t.maxLength} characters`);
  if (t.maxItems) out.push(`at most ${t.maxItems} items`);
  if (t.default !== undefined) out.push(`default ${t.default}`);
  return out.filter(Boolean).join("; ");
}
const sentences = (...parts: string[]) => parts.filter(Boolean).map((x) => x[0].toUpperCase() + x.slice(1).replace(/\.$/, "")).join(". ");
interface Row { name: string; type: string; required: boolean; text: string; depth: number }
function rows(schema: Any, depth = 0): Row[] {
  const t = deref(schema);
  return Object.entries(t.properties ?? {}).flatMap(([name, p]: [string, Any]) => {
    const d = deref(p); const inner = deref(d.type === "array" ? d.items : d.oneOf ? d.oneOf[0] : d); const text = sentences(d.description ?? "", rules(p));
    return [{ name, type: typeName(p), required: (t.required ?? []).includes(name), text, depth }, ...(inner?.properties && depth < 4 ? rows(inner, depth + 1) : [])];
  });
}

const Fields = ({ schema, request }: { schema: Any; request?: boolean }) => {
  const list = useMemo(() => rows(schema), [schema]);
  if (!list.length) return null;
  return <div className="tbl-scroll"><table className="tbl tbl-dense api-fields"><thead><tr><th>Field</th><th>Type</th><th>Description</th></tr></thead><tbody>
    {list.map((r, i) => <tr key={i}><td><code className={"d" + r.depth}>{r.name}</code>{request && r.required && <span className="api-req">required</span>}</td><td className="sm">{r.type}</td><td className="sm">{r.text}</td></tr>)}
  </tbody></table></div>;
};

function Code({ children, label }: { children: string; label: string }) {
  const [state, setState] = useState("Copy");
  const copy = async () => { try { await navigator.clipboard.writeText(children); setState("Copied"); } catch { setState("Select and copy"); } setTimeout(() => setState("Copy"), 1600); };
  return <div className="api-code"><div className="api-code-h"><span>{label}</span><button onClick={copy} aria-label={`Copy: ${label}`}>{state}</button></div><pre tabIndex={0} aria-label={label}>{children}</pre></div>;
}

function curlFor(o: Op, path = o.path, withKey = true): string {
  const example = o.op.requestBody?.content[JSON_TYPE].example;
  const concrete = path.replace(/\{(\w+)\}/g, (_, n) => encodeURIComponent(o.op.parameters?.find((p: Any) => p.name === n)?.example ?? n));
  const lines = [`curl ${o.method === "GET" ? "" : `-X ${o.method} `}'${origin()}${concrete}'`];
  if (o.op.security.length && withKey) lines.push(`-H "Authorization: Bearer $LENDTRACE_API_KEY"`);
  if (o.op.operationId === "ingestEvents") lines.push(`-H 'Idempotency-Key: ${o.op.parameters[0].example}'`);
  if (example) lines.push(`-H 'Content-Type: application/json'`, `-d '${JSON.stringify(example, null, 2)}'`);
  return lines.join(" \\\n  ");
}

interface Reply { status: number; headers: [string, string][]; body: string; ms: number }
const SHOWN = ["x-request-id", "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", "retry-after"];
function TryIt({ o, apiKey }: { o: Op; apiKey: string }) {
  const params: Any[] = o.op.parameters ?? []; const needsKey = o.op.security.length > 0;
  const [v, setV] = useState<Record<string, string>>(() => Object.fromEntries(params.filter((p) => p.in === "path").map((p) => [p.name, p.name === "subjectRef" ? p.example : ""])));
  const [reply, setReply] = useState<Reply | null>(null); const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  useEffect(() => { if (!apiKey) setReply(null); }, [apiKey]);
  const missing = params.some((p) => p.in === "path" && !v[p.name]?.trim());
  const path = o.path.replace(/\{(\w+)\}/g, (_, n) => encodeURIComponent(v[n]?.trim() ?? ""));
  const qs = params.filter((p) => p.in === "query" && v[p.name]?.trim()).map((p) => `${p.name}=${encodeURIComponent(v[p.name].trim())}`).join("&");
  const url = path + (qs ? "?" + qs : "");
  const send = async () => {
    setBusy(true); setError(""); const t0 = performance.now();
    try {
      const r = await fetch(url, { headers: { accept: JSON_TYPE, ...(needsKey ? { authorization: "Bearer " + apiKey.trim() } : {}) }, credentials: "omit", cache: "no-store", redirect: "error" });
      const text = await r.text(); let body = text; try { body = JSON.stringify(JSON.parse(text), null, 2); } catch { /* not JSON */ }
      setReply({ status: r.status, headers: SHOWN.flatMap((h) => (r.headers.get(h) ? [[h, r.headers.get(h)!] as [string, string]] : [])), body: body.length > 20000 ? body.slice(0, 20000) + "\n… (shortened here)" : body, ms: Math.round(performance.now() - t0) });
    } catch { setReply(null); setError("The request could not be sent. The API runs on the deployed site, not in a static preview."); }
    finally { setBusy(false); }
  };
  return <details className="api-try"><summary>Try it</summary><div className="api-try-b">
    {params.length > 0 && <div className="api-try-f">{params.map((p) => <label key={p.name} className="field"><span className="field-l">{p.name}{p.in === "path" && <em aria-hidden="true"> *</em>}</span>
      {p.schema.enum ? <select className="inp" value={v[p.name] ?? ""} onChange={(e) => setV({ ...v, [p.name]: e.target.value })}><option value="">{p.schema.default ? `Default (${p.schema.default})` : "Any"}</option>{p.schema.enum.map((x: string) => <option key={x}>{x}</option>)}</select>
        : <input className="inp" value={v[p.name] ?? ""} placeholder={p.schema.default != null ? String(p.schema.default) : p.schema.format === "date-time" ? "2026-11-30T00:00:00Z" : ""} onChange={(e) => setV({ ...v, [p.name]: e.target.value })} />}</label>)}</div>}
    <div className="row gap-s wrap"><Btn kind="primary" size="sm" disabled={busy || missing || (needsKey && !apiKey.trim())} onClick={send}>{busy ? "Sending…" : "Send request"}</Btn><code className="api-url">GET {url}</code></div>
    {needsKey && !apiKey.trim() && <p className="sm muted">Enter an API key in <a href={link("start")}>Getting started</a> first.</p>}
    {o.id === "getEvidence" && <p className="sm muted">This request is recorded in your institution's audit trail.</p>}
    <div aria-live="polite">{error && <p className="sm txt-red">{error}</p>}
      {reply && <><p className="sm"><Badge tone={reply.status < 400 ? "teal" : "red"}>{reply.status}</Badge> in {reply.ms} ms{reply.headers.map(([k, x]) => <span key={k} className="api-hd"><code>{k}</code> {x}</span>)}</p><Code label="Response">{reply.body}</Code></>}</div>
  </div></details>;
}

function Operation({ o, apiKey }: { o: Op; apiKey: string }) {
  const { op } = o; const [status, setStatus] = useState(Object.keys(op.responses).find((s) => s < "300")!);
  const res = deref(op.responses[status]); const media = res.content?.[JSON_TYPE]; const req = op.requestBody?.content[JSON_TYPE];
  const scope = op["x-required-scope"]; const roles = Object.entries(SCOPES_BY_ROLE).filter(([, s]) => (s as string[]).includes(scope)).map(([r]) => r);
  return <section className="api-op" id={"api-" + o.id}>
    <h3><a href={link(o.id)}>{op.summary}</a></h3>
    <p className="api-path"><span className={cx("api-m", "m-" + o.method)}>{o.method}</span><code>{o.path}</code></p>
    <div className="api-cols"><div className="api-text">
      <p>{op.description}</p>
      <p className="sm">{!op.security.length ? "No API key needed." : scope === "none" ? "Any valid API key." : <>Scope <Mono>{scope}</Mono>, held by {roles.join(" and ")} keys.</>}</p>
      {op.parameters?.length > 0 && <><h4>Parameters</h4><div className="tbl-scroll"><table className="tbl tbl-dense api-fields"><thead><tr><th>Name</th><th>In</th><th>Description</th></tr></thead><tbody>{op.parameters.map((p: Any) => <tr key={p.name}><td><code>{p.name}</code>{p.required && <span className="api-req">required</span>}</td><td className="sm">{p.in}</td><td className="sm">{sentences(p.description, rules(p.schema))}</td></tr>)}</tbody></table></div></>}
      {req && <><h4>Request body{op.requestBody.required ? "" : " (optional)"}</h4><Fields schema={req.schema} request /></>}
      <h4>Responses</h4>
      <div className="api-st" role="group" aria-label="Response status">{Object.keys(op.responses).map((s) => <button key={s} className={cx(s === status && "on")} aria-pressed={s === status} onClick={() => setStatus(s)}>{s}</button>)}</div>
      <p className="sm">{res.description}</p>
      {status < "300" && media && <details className="api-try"><summary>Response fields</summary><Fields schema={media.schema} /></details>}
    </div>
    <div className="api-side"><Code label="Request">{curlFor(o)}</Code>{media?.example && <Code label={`Response ${status}`}>{JSON.stringify(media.example, null, 2)}</Code>}
      {o.method === "GET" && <TryIt o={o} apiKey={apiKey} />}</div></div>
  </section>;
}

const Guide = ({ id, title, children }: { id: string; title: string; children: ReactNode }) => <section className="api-guide" id={"api-" + id}><h2><a href={link(id)}>{title}</a></h2>{children}</section>;

export function ApiDocsPage({ section }: { section?: string }) {
  // Uncontrolled on purpose: React would mirror a controlled value into the page's HTML as an attribute.
  const [apiKey, setApiKey] = useState(""); const keyInput = useRef<HTMLInputElement>(null);
  useEffect(() => { const t = document.title; document.title = "API reference | LendTrace"; return () => { document.title = t; }; }, []);
  useEffect(() => { if (section) document.getElementById("api-" + section)?.scrollIntoView({ block: "start" }); }, [section]);
  const nav = <>{GUIDES.map(([id, label]) => <a key={id} href={link(id)} className={cx(section === id && "on")}>{label}</a>)}
    {spec.tags.map((t: Any) => <div key={t.name}><strong>{t.name}</strong>{OPS.filter((o) => o.op.tags[0] === t.name).map((o) => <a key={o.id} href={link(o.id)} className={cx(section === o.id && "on")}>{o.op.summary}</a>)}</div>)}</>;
  return <div className="api-docs">
    <header className="api-top"><a className="brand light" href="#/"><Logo size={26} /><div><strong>LendTrace</strong></div></a><nav aria-label="Site"><a href="#/app">Demo workspace</a><a href="/v1/openapi.json" target="_blank" rel="noreferrer">OpenAPI file</a></nav></header>
    <div className="api-body">
      <nav className="api-nav" aria-label="API reference">{nav}</nav>
      <main id="main">
        <h1>API reference</h1>
        <p className="api-lead">{spec.info.summary} Version {spec.info.version}, served under <code>/v1</code>.</p>
        <Callout tone="sim" title="Prototype: synthetic data only">Do not send real borrower information. The API records and returns evidence. It does not decide whether a lending decision was lawful.</Callout>

        <Guide id="start" title="Getting started">
          <p>All requests go to <code>{origin()}</code> over HTTPS and all bodies are JSON in UTF-8. Ask your LendTrace administrator for an API key, keep it in an environment variable or a secrets manager, and check it with this request:</p>
          <Code label="Check your key">{curlFor(OPS.find((o) => o.id === "getKey")!)}</Code>
          <p>Then <a href={link("ingestEvents")}>send an event</a> with an integration key, and <a href={link("listEvents")}>list events</a> with a reader key.</p>
          <div className="api-key"><label className="field"><span className="field-l">API key for “Try it” on this page</span>
            <input className="inp" type="password" autoComplete="off" spellCheck={false} data-1p-ignore data-lpignore="true" ref={keyInput} onChange={(e) => setApiKey(e.target.value)} placeholder="lt_…" />
            <span className="field-h">Kept in this page's memory only and sent only to this site. It is cleared when you leave or reload the page. Use a reader key.</span></label>
            <Btn size="sm" disabled={!apiKey} onClick={() => { setApiKey(""); if (keyInput.current) keyInput.current.value = ""; }}>Clear key</Btn></div>
        </Guide>

        <Guide id="auth" title="Keys, roles and scopes">
          <p>Send the key in the <code>Authorization</code> header as <code>Bearer lt_&lt;prefix&gt;_&lt;secret&gt;</code>. A key belongs to one institution and one role. The institution always comes from the key: a request cannot name another one, and records of other institutions are answered as if they did not exist.</p>
          <table className="tbl tbl-dense"><thead><tr><th>Role</th><th>Scopes</th><th>Use it for</th></tr></thead><tbody>{Object.entries(SCOPES_BY_ROLE).map(([r, s]) => <tr key={r}><td><code>{r}</code></td><td>{(s as string[]).map((x) => <code key={x} className="api-scope">{x}</code>)}</td><td className="sm">{{ integration: "A system that sends events. It cannot read anything back.", reader: "Reporting and audit tools. It cannot write.", system_admin: "Administering keys. Do not use it in an integration." }[r]}</td></tr>)}</tbody></table>
          <p>To replace a key without downtime, <a href={link("rotateKey")}>rotate it</a>: the old key keeps working for the overlap you choose while you deploy the new one. LendTrace stores only a hash, so a lost key cannot be recovered. Call the API from a server: browsers on other sites are not allowed to.</p>
        </Guide>

        <Guide id="errors" title="Errors">
          <p>Every error has the same shape. Branch on <code>error.code</code>. The request id is also in the <code>x-request-id</code> header of every response.</p>
          <Code label="Error body">{JSON.stringify(spec.components.responses.BadRequest.content[JSON_TYPE].example, null, 2)}</Code>
          <table className="tbl tbl-dense"><thead><tr><th>Status</th><th>Meaning</th><th>Retry?</th></tr></thead><tbody>
            {([["400", "BadRequest", "No, fix the request"], ["401", "Unauthorized", "No, use a valid key"], ["403", "Forbidden", "No, use a key with the scope"], ["404", "NotFound", "No"], ["405", "MethodNotAllowed", "No"], ["413", "TooLarge", "Yes, in smaller batches"], ["415", "UnsupportedMediaType", "No"], ["429", "RateLimited", "Yes, after Retry-After seconds"], ["500", "InternalError", "Yes, with the same Idempotency-Key"], ["503", "Unavailable", "Yes, after Retry-After seconds, with the same Idempotency-Key"]] as const).map(([s, n, retry]) => <tr key={s}><td>{s}</td><td className="sm">{spec.components.responses[n].description}</td><td className="sm">{retry}</td></tr>)}
            <tr><td>409</td><td className="sm">Conflict with earlier state. Codes: idempotency_key_reused, key_already_rotated, key_not_active, key_limit_reached</td><td className="sm">No</td></tr>
            <tr><td>422</td><td className="sm">Every event failed validation. Code: all_events_rejected</td><td className="sm">No, fix the events</td></tr></tbody></table>
          <p className="sm muted">The hosting platform can answer before LendTrace does, for example during an outage or for a body over its own size limit. Those answers do not have this shape, so check the content type before parsing.</p>
        </Guide>

        <Guide id="idempotency" title="Safe retries">
          <p>If a connection drops you cannot know whether your events were stored. Send an <code>Idempotency-Key</code> header with a new unique value for each logical request, and repeat the request with the same value and body.</p>
          <ul className="plain-list"><li>The same key and body within 24 hours returns the original response, with <code>Idempotency-Replayed: true</code>. Key order and spacing in the JSON do not matter.</li><li>The same key with a different body is refused with 409.</li><li>Parallel requests with one key store the events once. The others wait and get the same answer.</li><li>Only 202 responses are remembered, so you can fix a rejected request and reuse the key.</li><li>Keys are separate for each API key. A rotated API key continues with the same ones.</li></ul>
          <p>There is a second safeguard: an <code>eventId</code> already in the ledger is reported as a duplicate and never stored twice. If a duplicate has different content, <code>matchesStored</code> is false and the first version is kept. Send corrections as new events. The field is left out when your key cannot read events and did not send the original.</p>
        </Guide>

        <Guide id="limits" title="Rate and size limits">
          <p>A key may make 120 requests a minute unless your administrator set another limit. Chain verification and evidence packages share a limit of 10 a minute for your whole institution, one at a time. There is also a limit of 600 a minute for each IP address. Limits count in fixed one-minute windows.</p>
          <p>Responses to authenticated requests carry <code>RateLimit-Limit</code>, <code>RateLimit-Remaining</code> and <code>RateLimit-Reset</code> (seconds until the window ends). A 429 also has <code>Retry-After</code>. These header names follow an IETF draft, not a finished standard.</p>
          <p>A request body can be up to 512 KB and 500 events. Unknown fields, repeated keys and wrong types are refused rather than ignored.</p>
        </Guide>

        <Guide id="paging" title="Pagination">
          <p>Lists return <code>page.nextCursor</code>. Pass it back as <code>cursor</code> with the same filters and order until <code>page.hasMore</code> is false. Pages follow the ledger sequence, so events added while you read do not shift them.</p>
          <p>To follow the ledger, use <code>order=asc</code>. The last page still has a cursor: keep it and poll with it for new events.</p>
          <Code label="Next page">{`curl '${origin()}/v1/events?order=asc&limit=100&cursor=<nextCursor>' \\\n  -H "Authorization: Bearer $LENDTRACE_API_KEY"`}</Code>
        </Guide>

        {spec.tags.map((t: Any) => <div key={t.name} className="api-tag"><h2>{t.name}</h2><p className="muted">{t.description}.</p>{OPS.filter((o) => o.op.tags[0] === t.name).map((o) => <Operation key={o.id} o={o} apiKey={apiKey} />)}</div>)}
        <p className="sm muted">Portfolio prototype. Not production-secure, not a compliance certification and not legal advice.</p>
      </main>
    </div>
  </div>;
}
