import { useState } from "react";
import { useApp, navigate } from "../ctx";
import { Btn, Modal, Field, Select, Badge, Callout, cx } from "../components";
import { ClassBadge, SevBadge, SimTag } from "../domain";
import { FINDING_CLASSES, FINDING_LABEL } from "../../data/labels";
import { INCIDENT_TYPES } from "../../data/labels";
import { EMPLOYEES, empName } from "../../data/reference";
import { fmtDate, DEMO_NOW, DAY } from "../../lib/core";
import type { Alert } from "../../data/types";

export function AlertRow({ a, compact }: { a: Alert; compact?: boolean }) {
  const [mode, setMode] = useState<null | "classify" | "incident" | "complaint">(null);
  const app = useApp();
  return (
    <div className={cx("alert-row", "sev-l-" + a.severity)}>
      <div className="alert-main">
        <div className="row gap-s wrap"><SevBadge v={a.severity} /><ClassBadge v={a.classification} /><Badge tone="slate">{a.category.replace(/_/g, " ")}</Badge>{a.simulated && <SimTag />}<span className="muted xs mono">{a.id} • {fmtDate(a.at)}</span>{a.status !== "open" && <Badge tone={a.status === "closed" ? "slate" : "amber"}>{a.status.replace(/_/g, " ")}</Badge>}</div>
        <div className="alert-t">{a.title}</div>
        {!compact && <div className="muted sm">{a.detail}</div>}
        {a.disposition && <div className="sm disp"><strong>Disposition:</strong> {a.disposition}</div>}
      </div>
      <div className="alert-act">
        {a.route && <Btn size="sm" kind="primary" onClick={() => navigate(a.route!.split("?")[0], Object.fromEntries(new URLSearchParams(a.route!.split("?")[1] || "")))}>Open analysis</Btn>}
        {a.status !== "closed" && (app.can("manage_fairness") || app.can("manage_incidents")) && <Btn size="sm" onClick={() => setMode("classify")}>Classify</Btn>}
        {a.status !== "closed" && app.can("manage_incidents") && <Btn size="sm" onClick={() => setMode("incident")}>Create incident</Btn>}
        {app.can("manage_complaints") && (a.category === "override" || a.category === "fair_lending" || a.category === "adverse_action") && <Btn size="sm" kind="ghost" onClick={() => setMode("complaint")}>Open investigation</Btn>}
      </div>
      {mode === "classify" && <ClassifyModal a={a} onClose={() => setMode(null)} />}
      {mode === "incident" && <IncidentModal a={a} onClose={() => setMode(null)} />}
      {mode === "complaint" && <InvestigationModal alert={a} loanId={a.loanIds[0]} onClose={() => setMode(null)} />}
    </div>
  );
}

function ClassifyModal({ a, onClose }: { a: Alert; onClose: () => void }) {
  const app = useApp(); const [cls, setCls] = useState(a.classification); const [status, setStatus] = useState(a.status === "open" ? "under_review" : a.status); const [note, setNote] = useState("");
  return <Modal open onClose={onClose} title={`Classify ${a.id}`} footer={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" onClick={async () => { if (await app.act("alert.disposition", { id: a.id, classification: cls, status, note }, "Disposition recorded in the ledger")) onClose(); }}>Record disposition</Btn></>}>
    <Callout tone="info">Classifications document a qualified reviewer's judgment. A statistical threshold alone never establishes unlawful discrimination; “Substantiated finding following human review” requires a documented basis.</Callout>
    <Field label="Classification" req><Select value={cls} onChange={(v) => setCls(v as any)} options={FINDING_CLASSES.map((c) => ({ value: c, label: FINDING_LABEL[c] }))} /></Field>
    <Field label="Status"><Select value={status} onChange={(v) => setStatus(v as any)} options={["open", "under_review", "escalated", "closed"].map((x) => ({ value: x, label: x.replace(/_/g, " ") }))} /></Field>
    <Field label="Documented basis" req hint="Reference the evidence reviewed (20+ characters; 40+ for substantiated)."><textarea className="inp" rows={4} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
  </Modal>;
}

export function IncidentModal({ a, onClose, preset }: { a?: Alert; onClose: () => void; preset?: { type?: string; title?: string; related?: { kind: string; id: string }[] } }) {
  const app = useApp();
  const typeFor: Record<string, string> = { fair_lending: "Potential fair lending disparity", override: "Policy inconsistency", adverse_action: "Adverse action mismatch", model_risk: "Model performance anomaly", audit_coverage: "Missing decision records", vendor: "Vendor security concern", unauthorized_ai: "Unauthorized AI usage", policy: "Policy inconsistency", privacy: "Sensitive data exposure", integrity: "Audit integrity failure" };
  const [type, setType] = useState(preset?.type ?? (a ? typeFor[a.category] : INCIDENT_TYPES[0])); const [title, setTitle] = useState(preset?.title ?? a?.title ?? ""); const [sev, setSev] = useState<string>(a?.severity ?? "medium");
  const [owner, setOwner] = useState(app.user); const [note, setNote] = useState("");
  return <Modal open onClose={onClose} title={a ? `Create incident from ${a.id}` : "New incident"} footer={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" onClick={async () => { const r = await app.act("incident.create", { type, title, severity: sev, owner, note, fromAlert: a?.id, related: [...(preset?.related ?? []), ...(a ? [{ kind: "alert", id: a.id }, ...a.loanIds.slice(0, 5).map((id) => ({ kind: "loan", id }))] : [])] }, "Incident opened"); if (r) { onClose(); navigate("/app/incidents", { id: r.id }); } }}>Create incident</Btn></>}>
    <Field label="Incident type" req><Select value={type} onChange={setType} options={INCIDENT_TYPES.map((t) => ({ value: t, label: t }))} /></Field>
    <Field label="Title" req><input className="inp" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
    <div className="grid-2"><Field label="Severity"><Select value={sev} onChange={setSev} options={["low", "medium", "high", "critical"].map((x) => ({ value: x, label: x }))} /></Field>
      <Field label="Owner"><Select value={owner} onChange={setOwner} options={EMPLOYEES.filter((e) => ["compliance_officer", "risk_manager", "system_admin", "lending_manager"].includes(e.role)).map((e) => ({ value: e.id, label: e.name }))} /></Field></div>
    <Field label="Initial note"><textarea className="inp" rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
  </Modal>;
}
export { INCIDENT_TYPES };

/** alert may also describe a pattern computed on a page; only a stored alert is linked (its id starts with ALR- and it has a record). */
export function InvestigationModal({ alert, loanId, onClose }: { alert?: Alert & { computed?: boolean }; loanId?: string; onClose: () => void }) {
  const app = useApp();
  const [source, setSource] = useState(alert ? "Internal audit" : "CFPB"); const [type, setType] = useState(alert ? (alert.category === "override" ? "Override pattern review" : alert.category === "adverse_action" ? "Inaccurate adverse action reasons" : "Potential disparity review") : "Alleged discrimination");
  const [allegation, setAllegation] = useState(alert ? `Compliance-initiated review${alert.computed ? "" : ` from alert ${alert.id}`}: ${alert.title}. ${alert.detail}` : "");
  const [lid, setLid] = useState(loanId ?? ""); const [inv, setInv] = useState("EMP-302"); const [pri, setPri] = useState(alert?.severity === "critical" ? "urgent" : alert?.severity ?? "medium");
  return <Modal open onClose={onClose} title={alert ? alert.computed ? "Open investigation" : `Open investigation from ${alert.id}` : "New complaint"} wide footer={<><Btn onClick={onClose}>Cancel</Btn><Btn kind="primary" onClick={async () => { const r = await app.act("complaint.create", { source, type, allegation, loanId: lid.trim() || undefined, investigator: inv, priority: pri, fromAlert: alert?.computed ? undefined : alert?.id }, "Investigation created"); if (r) { onClose(); navigate(`/app/complaints/${r.id}`); } }}>Create</Btn></>}>
    <div className="grid-2">
      <Field label="Source" req><Select value={source} onChange={setSource} options={["CFPB", "NCUA", "State regulator", "Internal member complaint", "Internal audit", "Attorney letter"].map((x) => ({ value: x, label: x + (x === "CFPB" || x === "NCUA" || x === "State regulator" ? " (simulated)" : "") }))} /></Field>
      <Field label="Complaint type" req><input className="inp" value={type} onChange={(e) => setType(e.target.value)} /></Field>
      <Field label="Application reference" hint="e.g. LN-DEMO-1002"><input className="inp mono" value={lid} onChange={(e) => setLid(e.target.value)} /></Field>
      <Field label="Assigned investigator"><Select value={inv} onChange={setInv} options={EMPLOYEES.filter((e) => e.role === "compliance_officer").map((e) => ({ value: e.id, label: e.name }))} /></Field>
      <Field label="Priority"><Select value={pri} onChange={setPri} options={["low", "medium", "high", "urgent"].map((x) => ({ value: x, label: x }))} /></Field>
      <Field label="Response deadline" hint="Configurable rule: 15 days for CFPB, 30 for others (illustrative)."><input className="inp" disabled value={fmtDate(DEMO_NOW + (source === "CFPB" ? 15 : 30) * DAY) + " (from today)"} /></Field>
    </div>
    <Field label="Allegation" req><textarea className="inp" rows={4} value={allegation} onChange={(e) => setAllegation(e.target.value)} /></Field>
    <p className="muted xs">Assigned investigator: {empName(inv)}. Creating the case records a linked ledger event. No borrower is contacted.</p>
  </Modal>;
}
