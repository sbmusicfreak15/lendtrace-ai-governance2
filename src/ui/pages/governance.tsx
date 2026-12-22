import { useMemo, useState } from "react";
import { useView } from "../api";
import { ViewStatus } from "../view";
import { useApp, useRoute, navigate } from "../ctx";
import { PageHeader, Card, Table, Btn, Select, Badge, Callout, Mono, KV, Field, Drawer, Modal, Stat, Tabs, Empty } from "../components";
import { RiskBadge, StatusBadge, Emp } from "../domain";
import { DEPARTMENTS, MODEL_VERSIONS, POLICIES, vendorName, empName, systemName, EMPLOYEES } from "../../data/reference";
import { fmtDate, fmtDateTime, DEMO_NOW, DAY, fmtNum } from "../../lib/core";
import type { AISystem, PolicyVersion, Vendor } from "../../data/types";

// ---------------- AI inventory ----------------
interface InventoryData { aiSystems: AISystem[]; vendors: Vendor[]; events: Record<string, number> }
export function InventoryPage() {
  const app = useApp(); const { query } = useRoute();
  const v = useView<InventoryData>(app.inst, app.role, "inventory"); const s: InventoryData = v.data ?? { aiSystems: [], vendors: [], events: {} };
  const [q, setQ] = useState(""); const [reg, setReg] = useState(false);
  const risk = query.risk ?? ""; const status = query.status ?? ""; const dept = query.dept ?? "";
  const rows = s.aiSystems.filter((x) => (!risk || x.risk === risk) && (!status || x.status === status) && (!dept || x.department === dept) && (!q || (x.name + x.id + x.purpose).toLowerCase().includes(q.toLowerCase())));
  const sel = query.id ? s.aiSystems.find((x) => x.id === query.id) : undefined;
  const reminders = useMemo(() => {
    const out: { sys: string; text: string; tone: "red" | "amber" }[] = [];
    for (const m of MODEL_VERSIONS.filter((v) => !v.retiredAt)) { if (m.validation === "validation_expired") out.push({ sys: m.systemId, text: `${systemName(m.systemId)} v${m.version}: validation expired`, tone: "red" }); if (m.validation === "conditional") out.push({ sys: m.systemId, text: `${systemName(m.systemId)} v${m.version}: conditional approval — fairness re-test outstanding`, tone: "amber" }); }
    for (const a of s.aiSystems) { const v = s.vendors.find((x) => x.id === a.vendorId); if (a.status === "pending_review" || a.status === "draft") out.push({ sys: a.id, text: `${a.name}: ${a.status.replace(/_/g, " ")} — not approved for use`, tone: "amber" }); if (v && v.documents.some((d) => d.status === "expired" || d.status === "missing") && (a.risk === "high" || a.risk === "critical")) out.push({ sys: a.id, text: `${a.name}: vendor ${v.name} has expired or missing documentation`, tone: "amber" }); }
    return out;
  }, [v.data]);
  return (
    <div className="page">
      <PageHeader title="AI System Inventory" sub="Centralized registry of AI systems: purpose, approved and prohibited uses, owners, risk tier, oversight requirements, validation and vendor status." actions={app.can("register_ai_system") ? <Btn kind="primary" icon="plus" onClick={() => setReg(true)}>Register AI system</Btn> : undefined} />
      {!v.data && <ViewStatus v={v} what="the AI inventory" />}
      <div className="kpis kpis-5">
        {(["critical", "high", "moderate", "low"] as const).map((r) => <Stat key={r} label={`${r[0].toUpperCase() + r.slice(1)} risk`} value={s.aiSystems.filter((x) => x.risk === r).length} onClick={() => navigate("/app/inventory", { risk: r })} tone={r === "critical" ? "danger" : undefined} />)}
        <Stat label="Not approved for use" value={s.aiSystems.filter((x) => x.status !== "approved").length} sub="draft, pending, restricted, suspended" tone="warn" onClick={() => navigate("/app/inventory", { status: "pending_review" })} />
      </div>
      {reminders.length > 0 && <Card title="Governance reminders" sub="Missing documentation, expired validation and pending approvals"><ul className="remind">{reminders.map((r, i) => <li key={i}><Badge tone={r.tone}>{r.tone === "red" ? "Overdue" : "Attention"}</Badge><a href={`#/app/inventory?id=${r.sys}`}>{r.text}</a></li>)}</ul></Card>}
      <div className="filters">
        <input className="inp grow" placeholder="Search systems" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search AI systems" />
        <Select ariaLabel="Risk" value={risk} onChange={(v) => navigate("/app/inventory", { ...query, risk: v || undefined })} options={[{ value: "", label: "All risk tiers" }, ...["critical", "high", "moderate", "low"].map((x) => ({ value: x, label: x }))]} />
        <Select ariaLabel="Status" value={status} onChange={(v) => navigate("/app/inventory", { ...query, status: v || undefined })} options={[{ value: "", label: "All statuses" }, ...["approved", "restricted", "pending_review", "draft", "suspended", "retired"].map((x) => ({ value: x, label: x.replace(/_/g, " ") }))]} />
        <Select ariaLabel="Department" value={dept} onChange={(v) => navigate("/app/inventory", { ...query, dept: v || undefined })} options={[{ value: "", label: "All departments" }, ...DEPARTMENTS.map((d) => ({ value: d, label: d }))]} />
      </div>
      <Card pad={false}>
        <Table rows={rows} rowKey={(x) => x.id} onRow={(x) => navigate("/app/inventory", { ...query, id: x.id })} pageSize={20}
          cols={[{ key: "id", label: "ID", render: (x) => <Mono>{x.id}</Mono>, sort: (x) => x.id }, { key: "n", label: "System", render: (x) => <div><strong>{x.name}</strong><div className="xs muted ell">{x.purpose}</div></div>, sort: (x) => x.name, width: "30%" }, { key: "v", label: "Vendor", render: (x) => vendorName(x.vendorId) }, { key: "d", label: "Department", render: (x) => x.department },
            { key: "r", label: "Risk", render: (x) => <RiskBadge v={x.risk} />, sort: (x) => ["low", "moderate", "high", "critical"].indexOf(x.risk) }, { key: "s", label: "Status", render: (x) => <StatusBadge v={x.status} /> }, { key: "ver", label: "Versions", render: (x) => MODEL_VERSIONS.filter((m) => m.systemId === x.id).map((m) => m.version).join(", ") || "—" }, { key: "i", label: "Integration", render: (x) => <span className="xs">{x.integration.replace(/_/g, " ")}</span> }]} />
      </Card>
      <Drawer open={!!sel} onClose={() => navigate("/app/inventory", { ...query, id: undefined })} title={sel?.name ?? ""} sub={sel ? `${sel.id} • ${vendorName(sel.vendorId)}` : ""}>{sel && <SystemDetail key={sel.id} sys={sel} data={s} />}</Drawer>
      {reg && <RegisterModal vendors={s.vendors} onClose={() => setReg(false)} />}
    </div>
  );
}

function SystemDetail({ sys, data }: { sys: AISystem; data: InventoryData }) {
  const app = useApp(); const v = data.vendors.find((x) => x.id === sys.vendorId);
  const [note, setNote] = useState("");
  const versions = MODEL_VERSIONS.filter((m) => m.systemId === sys.id);
  const events = data.events[sys.id] ?? 0;
  const tr = async (to: string) => { if (await app.act("ai.transition", { id: sys.id, to, note }, `Status changed to ${to.replace(/_/g, " ")}`)) setNote(""); };
  return <div className="stack">
    <div className="row gap-s wrap"><RiskBadge v={sys.risk} /><StatusBadge v={sys.status} /><Badge tone="slate">{fmtNum(events)} ledger events</Badge></div>
    <KV cols={2} rows={[["Purpose", sys.purpose], ["Department", sys.department], ["Business owner", <Emp id={sys.businessOwner} />], ["Technical owner", <Emp id={sys.technicalOwner} />], ["Model type", sys.modelType], ["Implemented", fmtDate(sys.implementedAt)], ["Human oversight", sys.oversight], ["Explainability available", sys.explainability], ["Data access", sys.dataAccess.join(", ")], ["Data retention", sys.retention], ["Integration", sys.integration.replace(/_/g, " ")], ["Products", sys.products?.join(", ") ?? "—"]]} />
    <div className="grid-2"><div><h4>Approved use cases</h4><ul className="plain-list">{sys.approvedUses.length ? sys.approvedUses.map((u) => <li key={u}>{u}</li>) : <li className="muted">None approved</li>}</ul></div><div><h4>Prohibited use cases</h4><ul className="plain-list neg">{sys.prohibitedUses.map((u) => <li key={u}>{u}</li>)}</ul></div></div>
    <h4>Model versions & validation history</h4>
    {versions.length ? <table className="tbl tbl-dense"><thead><tr><th>Version</th><th>Deployed</th><th>Retired</th><th>Validation</th><th>Validated</th><th>Change</th></tr></thead><tbody>{versions.map((m) => <tr key={m.id}><td>{m.version}</td><td>{fmtDate(m.deployedAt)}</td><td>{fmtDate(m.retiredAt)}</td><td><StatusBadge v={m.validation === "validated" ? "approved" : m.validation} /></td><td>{fmtDate(m.validatedAt)}</td><td className="xs">{m.changeSummary}</td></tr>)}</tbody></table> : <p className="muted sm">No versioned model records.</p>}
    {v && <><h4>Vendor governance — {v.name}</h4><KV cols={2} rows={[["Due diligence", <StatusBadge v={v.dueDiligence} />], ["Controls report", <StatusBadge v={v.socReport} />], ["Security assessment", <StatusBadge v={v.securityAssessment} />], ["Contract renewal", fmtDate(v.contractRenewal)], ["Business continuity", <StatusBadge v={v.bcpStatus} />]]} /><p className="xs muted">Statuses reflect documents on file in this demo. LendTrace does not claim any fictional vendor holds an actual certification.</p></>}
    <h4>Approval history</h4>
    <ol className="hist">{sys.history.map((h, i) => <li key={i}><span className="xs muted">{fmtDate(h.at)}</span> <strong>{h.action}</strong> — <Emp id={h.by} />{h.note && <span className="muted"> • {h.note}</span>}</li>)}</ol>
    {(app.can("register_ai_system") || app.can("approve_ai_system")) && <Card title="Workflow">
      <Field label="Note / basis"><textarea className="inp" rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Document the review or approval basis" /></Field>
      <div className="row gap-s wrap">
        {sys.status === "draft" && <Btn kind="primary" onClick={() => tr("pending_review")}>Submit for review</Btn>}
        {sys.status === "pending_review" && app.can("approve_ai_system") && <><Btn kind="primary" onClick={() => tr("approved")}>Approve</Btn><Btn onClick={() => tr("restricted")}>Approve with restrictions</Btn><Btn kind="ghost" onClick={() => tr("draft")}>Return to draft</Btn></>}
        {(sys.status === "approved" || sys.status === "restricted") && app.can("approve_ai_system") && <>{sys.status === "approved" ? <Btn onClick={() => tr("restricted")}>Restrict</Btn> : <Btn onClick={() => tr("approved")}>Lift restriction</Btn>}<Btn kind="danger" onClick={() => tr("suspended")}>Suspend</Btn></>}
        {sys.status === "suspended" && app.can("approve_ai_system") && <Btn onClick={() => tr("approved")}>Reinstate</Btn>}
        {!app.can("approve_ai_system") && sys.status === "pending_review" && <span className="muted xs">Awaiting approval by a risk manager or executive.</span>}
      </div>
    </Card>}
  </div>;
}

function RegisterModal({ vendors, onClose }: { vendors: Vendor[]; onClose: () => void }) {
  const app = useApp();
  const [f, setF] = useState({ name: "", vendorId: "VEN-05", department: "Consumer Lending", purpose: "", risk: "moderate", modelType: "", approvedUses: "", prohibitedUses: "Credit decisions\nUse of member PII", oversight: "", dataAccess: "", explainability: "" });
  const u = (k: string) => (e: any) => setF({ ...f, [k]: e.target ? e.target.value : e });
  return <Modal open onClose={onClose} wide title="Register AI system" footer={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" onClick={async () => { const r = await app.act("ai.register", f, "AI system registered as draft"); if (r) { onClose(); navigate("/app/inventory", { id: r.id }); } }}>Register (draft)</Btn></>}>
    <div className="grid-2">
      <Field label="System name" req><input className="inp" value={f.name} onChange={u("name")} /></Field>
      <Field label="Vendor" req><Select value={f.vendorId} onChange={u("vendorId")} options={vendors.map((v) => ({ value: v.id, label: v.name }))} /></Field>
      <Field label="Department" req><Select value={f.department} onChange={u("department")} options={DEPARTMENTS.map((d) => ({ value: d, label: d }))} /></Field>
      <Field label="Risk classification"><Select value={f.risk} onChange={u("risk")} options={["low", "moderate", "high", "critical"].map((x) => ({ value: x, label: x }))} /></Field>
      <Field label="Model type"><input className="inp" value={f.modelType} onChange={u("modelType")} /></Field>
      <Field label="Data access (comma-separated)"><input className="inp" value={f.dataAccess} onChange={u("dataAccess")} /></Field>
    </div>
    <Field label="Purpose" req><input className="inp" value={f.purpose} onChange={u("purpose")} /></Field>
    <div className="grid-2"><Field label="Approved use cases (one per line)"><textarea className="inp" rows={3} value={f.approvedUses} onChange={u("approvedUses")} /></Field><Field label="Prohibited use cases (one per line)"><textarea className="inp" rows={3} value={f.prohibitedUses} onChange={u("prohibitedUses")} /></Field></div>
    <Field label="Human oversight requirements"><input className="inp" value={f.oversight} onChange={u("oversight")} /></Field>
  </Modal>;
}

// ---------------- Vendors ----------------
type VendorSystem = Pick<AISystem, "id" | "name" | "status" | "vendorId">;
export function VendorsPage() {
  const app = useApp(); const { query } = useRoute();
  const view = useView<{ vendors: Vendor[]; aiSystems: VendorSystem[] }>(app.inst, app.role, "vendors"); const s = view.data ?? { vendors: [], aiSystems: [] };
  const sel = query.id ? s.vendors.find((v) => v.id === query.id) : undefined;
  const now = DEMO_NOW;
  const reminders = s.vendors.flatMap((v) => [
    ...v.documents.filter((d) => d.status === "expired").map((d) => ({ v, text: `${d.name} expired ${fmtDate(d.expires)}`, tone: "red" as const })),
    ...v.documents.filter((d) => d.status === "missing").map((d) => ({ v, text: `${d.name} missing`, tone: "red" as const })),
    ...v.documents.filter((d) => d.status === "expiring").map((d) => ({ v, text: `${d.name} expires ${fmtDate(d.expires)}`, tone: "amber" as const })),
    ...(v.contractRenewal - now < 60 * DAY && v.contractRenewal > now ? [{ v, text: `Contract renews ${fmtDate(v.contractRenewal)}`, tone: "amber" as const }] : []),
    ...(v.dueDiligence === "overdue" ? [{ v, text: "Annual due diligence overdue", tone: "red" as const }] : []),
  ]);
  return (
    <div className="page">
      <PageHeader title="Vendor Management" sub="Third-party AI vendors: due diligence, vendor-provided assurance reports, security assessments, contingency plans and renewals. Document statuses are records on file — not certifications." />
      {!view.data && <ViewStatus v={view} what="vendors" />}
      <div className="grid-2">
        <Card title="Reminders & alerts" sub={`${reminders.length} items`}><ul className="remind">{reminders.map((r, i) => <li key={i}><Badge tone={r.tone}>{r.tone === "red" ? "Overdue" : "Upcoming"}</Badge><a href={`#/app/vendors?id=${r.v.id}`}><strong>{r.v.name}</strong> — {r.text}</a></li>)}</ul></Card>
        <Card title="Portfolio"><div className="kpis kpis-2"><Stat label="Vendors" value={s.vendors.length} /><Stat label="Critical / high" value={s.vendors.filter((v) => v.criticality === "critical" || v.criticality === "high").length} /><Stat label="Due diligence overdue" value={s.vendors.filter((v) => v.dueDiligence === "overdue").length} tone="danger" /><Stat label="Assurance report expired / missing" value={s.vendors.filter((v) => ["expired", "not_provided"].includes(v.socReport)).length} tone="warn" /></div></Card>
      </div>
      <Card pad={false}>
        <Table rows={s.vendors} rowKey={(v) => v.id} onRow={(v) => navigate("/app/vendors", { id: v.id })} pageSize={20}
          cols={[{ key: "n", label: "Vendor", render: (v) => <div><strong>{v.name}</strong><div className="xs muted">{v.category}</div></div>, sort: (v) => v.name }, { key: "c", label: "Criticality", render: (v) => <RiskBadge v={v.criticality} /> }, { key: "dd", label: "Due diligence", render: (v) => <StatusBadge v={v.dueDiligence} /> }, { key: "soc", label: "Controls report (vendor-provided)", render: (v) => <span><StatusBadge v={v.socReport} />{v.socReportExpires && <span className="xs muted"> exp. {fmtDate(v.socReportExpires)}</span>}</span> }, { key: "sec", label: "Security assessment", render: (v) => <StatusBadge v={v.securityAssessment} /> }, { key: "bcp", label: "Contingency plan", render: (v) => <StatusBadge v={v.bcpStatus} /> }, { key: "r", label: "Renewal", render: (v) => fmtDate(v.contractRenewal), sort: (v) => v.contractRenewal }, { key: "s", label: "AI systems", render: (v) => s.aiSystems.filter((a) => a.vendorId === v.id).length }]} />
      </Card>
      <Drawer open={!!sel} onClose={() => navigate("/app/vendors")} title={sel?.name ?? ""} sub={sel?.category}>{sel && <VendorDetail key={sel.id} v={sel} systems={s.aiSystems.filter((a) => a.vendorId === sel.id)} />}</Drawer>
    </div>
  );
}
function VendorDetail({ v, systems }: { v: Vendor; systems: VendorSystem[] }) {
  const app = useApp(); const [doc, setDoc] = useState<string | null>(null); const [exp, setExp] = useState("2027-12-31");
  return <div className="stack">
    <KV cols={2} rows={[["Criticality", <RiskBadge v={v.criticality} />], ["Owner", <Emp id={v.owner} />], ["Due diligence", <StatusBadge v={v.dueDiligence} />], ["Contract renewal", fmtDate(v.contractRenewal)], ["Notes", v.notes || "—"]]} />
    <h4>Documents</h4>
    <table className="tbl tbl-dense"><thead><tr><th>Document</th><th>Received</th><th>Expires</th><th>Status</th><th /></tr></thead><tbody>{v.documents.map((d) => <tr key={d.id}><td>{d.name}<div className="xs muted">{d.type} (synthetic)</div></td><td>{fmtDate(d.received)}</td><td>{fmtDate(d.expires)}</td><td><StatusBadge v={d.status} /></td><td>{app.can("manage_vendors") && <Btn size="sm" onClick={() => setDoc(d.id)}>Record received</Btn>}</td></tr>)}</tbody></table>
    <h4>AI systems from this vendor</h4>
    <ul className="plain-list">{systems.map((a) => <li key={a.id}><a href={`#/app/inventory?id=${a.id}`}>{a.name}</a> <StatusBadge v={a.status} /></li>)}</ul>
    <Modal open={!!doc} onClose={() => setDoc(null)} title="Record vendor document" footer={<><Btn onClick={() => setDoc(null)}>Cancel</Btn><Btn kind="primary" onClick={async () => { if (await app.act("vendor.update", { id: v.id, docId: doc, expires: exp }, "Document recorded")) setDoc(null); }}>Record</Btn></>}>
      <Callout tone="info">Records that a document was received and its expiration. LendTrace does not verify the document's content or certify the vendor.</Callout>
      <Field label="Expiration date" req><input type="date" className="inp" value={exp} onChange={(e) => setExp(e.target.value)} /></Field>
    </Modal>
  </div>;
}

// ---------------- Policies ----------------
interface PolicyData { policyVersions: PolicyVersion[]; linked: Record<string, number> }
export function PoliciesPage() {
  const app = useApp(); const { query } = useRoute();
  const v = useView<PolicyData>(app.inst, app.role, "policies");
  const pid = POLICIES.some((p) => p.id === query.id) ? query.id! : "POL-CL";
  if (!v.data) return <div className="page"><PageHeader title="Policy Management & Version Control" /><ViewStatus v={v} what="policies" /></div>;
  return <Policies key={pid} pid={pid} s={v.data} />;
}
function Policies({ pid, s }: { pid: string; s: PolicyData }) {
  const app = useApp(); const { query } = useRoute();
  const pol = POLICIES.find((p) => p.id === pid)!;
  const versions = s.policyVersions.filter((v) => v.policyId === pid).sort((a, b) => parseFloat(b.version) - parseFloat(a.version));
  const [cmp, setCmp] = useState<[string, string]>(() => [versions.find((v) => v.status === "superseded")?.id ?? versions[versions.length - 1]?.id, versions.find((v) => v.status === "effective")?.id ?? versions[0]?.id]);
  const [draft, setDraft] = useState(false);
  const linked = (vid: string) => s.linked[vid] ?? 0;
  const A = s.policyVersions.find((v) => v.id === cmp[0]), B = s.policyVersions.find((v) => v.id === cmp[1]);
  const keys = Array.from(new Set([...Object.keys(A?.rules ?? {}), ...Object.keys(B?.rules ?? {})]));
  return (
    <div className="page">
      <PageHeader title="Policy Management & Version Control" sub="Historical versions are preserved. Every recorded decision stays associated with the policy version effective when it was made." actions={app.can("draft_policy") ? <Btn kind="primary" icon="plus" onClick={() => setDraft(true)}>Draft new version</Btn> : undefined} />
      <div className="pol-layout">
        <nav className="pol-list" aria-label="Policies">{POLICIES.map((p) => { const cur = s.policyVersions.find((v) => v.policyId === p.id && v.status === "effective"); const pend = s.policyVersions.filter((v) => v.policyId === p.id && (v.status === "pending_approval" || v.status === "draft")).length; return <button key={p.id} className={p.id === pid ? "on" : ""} onClick={() => navigate("/app/policies", { id: p.id })}><strong>{p.name}</strong><span className="xs muted">{p.category} • v{cur?.version ?? "—"}</span>{pend > 0 && <Badge tone="amber">{pend} pending</Badge>}</button>; })}</nav>
        <div className="stack">
          <Card title={pol.name} sub={`${pol.id} • Owner ${empName(pol.owner)} • Approval authority: ${pol.approvalAuthority}`}>
            <table className="tbl"><thead><tr><th>Version</th><th>Status</th><th>Effective</th><th>Superseded</th><th>Approved</th><th>Change summary</th><th style={{ textAlign: "right" }}>Linked decisions</th><th /></tr></thead>
              <tbody>{versions.map((v) => <tr key={v.id} className={query.v === v.id ? "row-sel" : ""}><td><strong>{v.version}</strong></td><td><StatusBadge v={v.status} /></td><td>{fmtDate(v.effectiveFrom)}</td><td>{fmtDate(v.effectiveTo)}</td><td className="xs">{v.approvedBy ? `${v.approvedBy}, ${fmtDate(v.approvedAt)}` : v.createdBy ? `Drafted by ${empName(v.createdBy)}` : "—"}</td><td className="sm">{v.changeSummary}</td><td style={{ textAlign: "right" }}>{linked(v.id) ? <a href={`#/app/loans?policy=${v.id}`}>{fmtNum(linked(v.id))}</a> : "—"}</td><td><PolicyActions v={v} /></td></tr>)}</tbody></table>
          </Card>
          {versions.length > 1 && <Card title="Compare versions" actions={<><Select ariaLabel="Version A" value={cmp[0]} onChange={(x) => setCmp([x, cmp[1]])} options={versions.map((v) => ({ value: v.id, label: `v${v.version} (${v.status})` }))} /><span className="muted">vs</span><Select ariaLabel="Version B" value={cmp[1]} onChange={(x) => setCmp([cmp[0], x])} options={versions.map((v) => ({ value: v.id, label: `v${v.version} (${v.status})` }))} /></>}>
            {A && B && <><table className="tbl sbs"><thead><tr><th>Rule</th><th>v{A.version}</th><th>v{B.version}</th></tr></thead><tbody>{keys.map((k) => <tr key={k} className={String(A.rules[k]) !== String(B.rules[k]) ? "diff" : ""}><td><Mono>{k}</Mono></td><td>{String(A.rules[k] ?? "—")}</td><td>{String(B.rules[k] ?? "—")}</td></tr>)}<tr><td>Effective</td><td>{fmtDate(A.effectiveFrom)} – {fmtDate(A.effectiveTo)}</td><td>{fmtDate(B.effectiveFrom)} – {fmtDate(B.effectiveTo)}</td></tr><tr><td>Text</td><td className="sm">{A.text}</td><td className="sm">{B.text}</td></tr></tbody></table>
              {pid === "POL-CL" && <Callout tone="info" title="Example: superseded policy">LN-DEMO-1007 (DTI 47%) was declined on Sep 3, 2025 under v3.2 (maximum DTI 45%). v4.0 later raised the maximum to 50%, but the historical decision remains linked to v3.2. <a href="#/app/loans/LN-DEMO-1007?tab=policy">Open LN-DEMO-1007</a></Callout>}</>}
          </Card>}
          <Callout tone="info" title="Internal policy exceptions vs. regulatory violations">A policy exception is a documented deviation from an institutional standard approved under delegated authority. It is not by itself a regulatory violation. Potential regulatory issues are tracked as findings and incidents.</Callout>
        </div>
      </div>
      {draft && <DraftModal pid={pid} versions={s.policyVersions} onClose={() => setDraft(false)} />}
    </div>
  );
}
function PolicyActions({ v }: { v: PolicyVersion }) {
  const app = useApp();
  if (v.status === "draft" && app.can("draft_policy")) return <Btn size="sm" onClick={() => app.act("policy.submit", { id: v.id }, "Submitted for approval")}>Submit</Btn>;
  if (v.status === "pending_approval" && app.can("approve_policy")) return <span className="row gap-xs"><Btn size="sm" kind="primary" onClick={() => app.act("policy.approve", { id: v.id }, `${v.id} approved and published`)}>Approve & publish</Btn><Btn size="sm" kind="ghost" onClick={() => app.act("policy.reject", { id: v.id, note: "Returned for revision" }, "Returned")}>Return</Btn></span>;
  if (v.status === "pending_approval") return <span className="xs muted">Awaiting {v.approvalAuthority}</span>;
  return null;
}
function DraftModal({ pid, versions, onClose }: { pid: string; versions: PolicyVersion[]; onClose: () => void }) {
  const app = useApp(); const base = versions.filter((v) => v.policyId === pid && v.status === "effective")[0] ?? versions.filter((v) => v.policyId === pid)[0];
  const [rules, setRules] = useState<Record<string, string>>(Object.fromEntries(Object.entries(base?.rules ?? {}).map(([k, v]) => [k, String(v)])));
  const [summary, setSummary] = useState(""); const [text, setText] = useState(base?.text ?? "");
  if (!base) return <Modal open onClose={onClose} title="Draft"><Empty title="No base version" /></Modal>;
  return <Modal open onClose={onClose} wide title={`Draft new version of ${POLICIES.find((p) => p.id === pid)?.name}`} footer={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" onClick={async () => { if (await app.act("policy.draft", { baseVersionId: base.id, rules, changeSummary: summary, text }, "Draft created — submit it for approval")) onClose(); }}>Create draft</Btn></>}>
    <Callout tone="info">Drafts do not affect decisions. After approval (by someone other than the author) the new version becomes effective going forward; historical decisions keep their original version.</Callout>
    <div className="grid-3">{Object.keys(rules).map((k) => <Field key={k} label={k}><input className="inp" value={rules[k]} onChange={(e) => setRules({ ...rules, [k]: e.target.value })} /></Field>)}</div>
    <Field label="Change summary" req><input className="inp" value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="e.g. Require second approval for approve→decline overrides" /></Field>
    <Field label="Policy text"><textarea className="inp" rows={3} value={text} onChange={(e) => setText(e.target.value)} /></Field>
  </Modal>;
}
export { Tabs, fmtDateTime, EMPLOYEES };
