import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppProvider, useApp, useRoute, RANGES, navigate, hrefOf, type RangeKey, type TenantEntry } from "./ctx";
import { RequireFull } from "./view";
import { Icon, Logo, cx, Badge, Restricted, Btn, Select } from "./components";
import { INSTITUTIONS, ROLES, EMPLOYEES, roleLabel, empById } from "../data/reference";
import { Landing } from "./pages/landing";
import { StatusPage } from "./pages/status";
import { Overview } from "./pages/overview";
import { LoansPage, LoanDetail } from "./pages/loans";
import { LedgerPage } from "./pages/ledger";
import { OversightPage } from "./pages/oversight";
import { FairnessPage } from "./pages/fairness";
import { AdversePage } from "./pages/adverse";
import { InventoryPage, VendorsPage, PoliciesPage } from "./pages/governance";
import { ModelRiskPage } from "./pages/modelrisk";
import { ComplaintsPage, ComplaintDetail, IncidentsPage } from "./pages/cases";
import { ReportsPage, IntegrationsPage, AdminPage } from "./pages/evidence";
import { Tour } from "./tour";
import type { RoleId } from "../data/types";

const NAV: { group: string; items: { path: string; label: string; icon: string }[] }[] = [
  { group: "Command", items: [{ path: "/app", label: "Overview", icon: "overview" }] },
  { group: "Decisions", items: [{ path: "/app/loans", label: "Loan Decision Explorer", icon: "loans" }, { path: "/app/ledger", label: "AI Activity Ledger", icon: "ledger" }, { path: "/app/oversight", label: "Human Oversight", icon: "oversight" }, { path: "/app/adverse-action", label: "Adverse Action Review", icon: "adverse" }] },
  { group: "Fairness & Risk", items: [{ path: "/app/fairness", label: "Fair Lending Intelligence", icon: "fairness" }, { path: "/app/model-risk", label: "Model Risk & Performance", icon: "model" }, { path: "/app/incidents", label: "Incidents & Remediation", icon: "incidents" }] },
  { group: "Investigations", items: [{ path: "/app/complaints", label: "Complaints & Investigations", icon: "complaints" }] },
  { group: "Governance", items: [{ path: "/app/inventory", label: "AI System Inventory", icon: "inventory" }, { path: "/app/policies", label: "Policy Management", icon: "policy" }, { path: "/app/vendors", label: "Vendor Management", icon: "vendors" }] },
  { group: "Evidence & Data", items: [{ path: "/app/reports", label: "Reports & Examinations", icon: "reports" }, { path: "/app/integrations", label: "Integrations", icon: "integrations" }, { path: "/app/admin", label: "Administration & Settings", icon: "admin" }] },
];

const HELP: Record<string, { title: string; body: string }> = {
  "/app": { title: "Overview", body: "Every metric is calculated from the underlying records for the selected date range and filters. Click a tile or chart segment to open the matching records. Alerts are review signals, not conclusions." },
  "/app/loans": { title: "Loan Decision Explorer", body: "Search synthetic applications. Each application has a chronological, evidence-linked timeline, a reconstruction that separates known facts from documented rationale, attestations and missing evidence, and a comparable-application view." },
  "/app/ledger": { title: "AI Activity Ledger", body: "Append-only, hash-chained record of observable AI-related events. Corrections append new linked events. Verification recomputes each record's SHA-256 and checks the chain. This is application-level tamper evidence, not immutable storage." },
  "/app/oversight": { title: "Human Oversight", body: "How people interact with AI recommendations: overrides by direction, documentation quality, authority, and reviewer patterns. An unusual rate is a reason to look at documentation — never by itself evidence of discrimination." },
  "/app/fairness": { title: "Fair Lending Intelligence", body: "Descriptive cohort comparisons at the AI-recommendation and final-decision stages with denominators, ratios, significance tests, small-sample warnings and stratified (controlled) comparisons. Monitoring data is synthetic and restricted to authorized roles and is never a decision input." },
  "/app/adverse-action": { title: "Adverse Action Review", body: "Compares recorded decision factors with notice reasons, timing and delivery evidence. Timing rules are configurable and must be validated by the institution. LendTrace never sends notices or invents reasons." },
  "/app/complaints": { title: "Complaints & Investigations", body: "Case workspace with a nine-stage lifecycle, legal hold, comparative analysis, findings, corrective actions, independent review and a downloadable evidence package." },
  "/app/model-risk": { title: "Model Risk & Performance", body: "Version-level monitoring: recommendation distributions, override rates, population stability and simulated outcome metrics. Shifts are indicators requiring review, not proof of drift." },
  "/app/policies": { title: "Policy Management", body: "Versioned policies with effective dates, approvals and configurable rules. Decisions stay linked to the version in effect when they were made." },
  "/app/integrations": { title: "Integrations", body: "Simulated connectors, CSV/JSON import with schema validation and duplicate detection, the documented ingestion API and the AI activity simulator. LendTrace only sees what connected systems send it." },
};

function Shell({ children, path }: { children: ReactNode; path: string }) {
  const app = useApp(); const { s, role } = app;
  const [menu, setMenu] = useState(false);
  const [notif, setNotif] = useState(false);
  const [help, setHelp] = useState(false);
  const [profile, setProfile] = useState(false);
  const openAlerts = s.alerts.filter((a) => a.status !== "closed");
  const base = "/" + path.split("/").slice(1, 3).join("/");
  const helpDoc = HELP[base] ?? HELP[path] ?? { title: "Contextual help", body: "LendTrace is an independent system of record for AI-related lending activity. All data in this workspace is synthetic. Use the role switcher to see how permissions change what each user can do." };
  useEffect(() => { setMenu(false); setNotif(false); setProfile(false); }, [path]);
  const visibleNav = NAV.map((g) => ({ ...g, items: g.items.filter((i) => role !== "external_examiner" || i.path === "/app/reports") })).filter((g) => g.items.length);
  return (
    <div className="shell">
      <aside className={cx("side", menu && "open")} aria-label="Primary">
        <a className="brand" href="#/"><Logo size={28} /><div><strong>LendTrace</strong><span>AI governance for lenders</span></div></a>
        <nav>{visibleNav.map((g) => <div key={g.group} className="nav-g"><div className="nav-h">{g.group}</div>{g.items.map((i) => { const active = i.path === "/app" ? path === "/app" : path.startsWith(i.path); const blocked = app.routeBlocked(i.path); return <a key={i.path} href={"#" + i.path} className={cx("nav-i", active && "on")} aria-current={active ? "page" : undefined}><Icon name={i.icon} size={17} /><span>{i.label}</span>{blocked && <Icon name="lock" size={12} />}{i.path === "/app/complaints" && !blocked && <span className="nav-c">{s.complaints.filter((c) => c.status === "open").length}</span>}</a>; })}</div>)}</nav>
        <div className="side-f"><Badge tone="violet">Demo workspace</Badge><span>Synthetic data only. Simulated integrations. Not legal advice.</span></div>
      </aside>
      {menu && <div className="scrim" onClick={() => setMenu(false)} />}
      <div className="main-col">
        <header className="top">
          <button className="icon-btn only-m" onClick={() => setMenu(true)} aria-label="Open navigation"><Icon name="menu" /></button>
          <GlobalSearch />
          <div className="top-r">
            <label className="top-sel hide-s" title="Institution (tenant)"><span className="sr">Institution</span>
              <select value={app.inst} onChange={(e) => { app.setInst(e.target.value); navigate("/app"); }} aria-label="Institution">{INSTITUTIONS.map((i) => <option key={i.id} value={i.id}>{i.short}</option>)}</select></label>
            <label className="top-sel hide-s" title="Date range"><Icon name="clock" size={14} /><select value={app.range} onChange={(e) => app.setRange(e.target.value as RangeKey)} aria-label="Date range">{RANGES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}</select></label>
            <div className="pop-wrap"><button className="icon-btn" onClick={() => setNotif(!notif)} aria-label={`Notifications (${openAlerts.length} open)`}><Icon name="bell" />{openAlerts.length > 0 && <span className="pip">{openAlerts.length > 99 ? "99+" : openAlerts.length}</span>}</button>
              {notif && <div className="pop pop-r notif"><div className="pop-h"><strong>Alerts</strong><span className="muted sm">{openAlerts.length} open</span></div>{role === "external_examiner" ? <div className="pad muted sm">No notifications for this role.</div> : openAlerts.slice(0, 9).map((a) => <a key={a.id} className="notif-i" href={a.route ? "#" + a.route : "#/app"}><span className={cx("sev-dot", "sev-" + a.severity)} /><div><div className="sm">{a.title}</div><div className="xs muted">{a.id} • {a.category.replace(/_/g, " ")}{a.simulated ? " • simulated" : ""}</div></div></a>)}<a className="pop-f" href="#/app?tab=alerts">View all alerts</a></div>}
            </div>
            <button className="icon-btn" onClick={() => setHelp(!help)} aria-label="Contextual help"><Icon name="help" /></button>
            <div className="pop-wrap"><button className="profile" onClick={() => setProfile(!profile)} aria-label="User and role"><span className="avatar">{empById(app.user)?.name.split(" ").map((x) => x[0]).join("")}</span><span className="hide-s"><strong>{empById(app.user)?.name}</strong><em>{roleLabel(role)}</em></span><Icon name="down" size={14} /></button>
              {profile && <div className="pop pop-r prof"><div className="pop-h"><strong>Explore as a role</strong><span className="muted xs">Demo only — no real credentials</span></div>
                <div className="role-list">{ROLES.map((r) => <button key={r.id} className={cx("role-i", r.id === role && "on")} onClick={() => { app.setRole(r.id as RoleId); app.toast(`Now acting as ${r.label}`, "info"); if (r.id === "external_examiner") navigate("/app/reports", { tab: "exam-room" }); }}><strong>{r.label}</strong><span>{r.blurb}</span></button>)}</div>
                <div className="pad"><label className="field"><span className="field-l">Acting user</span><Select value={app.user} onChange={app.setUser} options={EMPLOYEES.filter((e) => e.role === role).map((e) => ({ value: e.id, label: `${e.name} — ${e.title}` }))} /></label>
                <label className="field only-s"><span className="field-l">Institution</span><Select value={app.inst} onChange={(v) => { app.setInst(v); navigate("/app"); }} options={INSTITUTIONS.map((i) => ({ value: i.id, label: i.short }))} /></label>
                <label className="field only-s"><span className="field-l">Date range</span><Select value={app.range} onChange={(v) => app.setRange(v as RangeKey)} options={RANGES.map((r) => ({ value: r.id, label: r.label }))} /></label></div>
                <div className="pop-f row gap-s"><Btn size="sm" kind="ghost" icon="compass" onClick={() => { app.setTour(true); app.setTourStep(0); setProfile(false); }}>Guided demo</Btn><a href="#/" className="btn btn-ghost btn-sm">Product page</a></div></div>}
            </div>
          </div>
        </header>
        {help && <div className="helpbar" role="note"><Icon name="help" size={16} /><div><strong>{helpDoc.title}.</strong> {helpDoc.body}</div><button className="icon-btn" onClick={() => setHelp(false)} aria-label="Close help"><Icon name="close" size={14} /></button></div>}
        <main id="main">{children}</main>
      </div>
      {app.tourOn && <Tour />}
      <div className="toasts" aria-live="polite">{app.toasts.map((t) => <div key={t.id} className={cx("toast", "t-" + t.tone)}>{t.text}</div>)}</div>
    </div>
  );
}

function GlobalSearch() {
  const { s, can } = useApp(); const [q, setQ] = useState(""); const [open, setOpen] = useState(false); const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { const f = (e: KeyboardEvent) => { if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "TEXTAREA")) { e.preventDefault(); ref.current?.focus(); } }; window.addEventListener("keydown", f); return () => window.removeEventListener("keydown", f); }, []);
  const res = useMemo(() => {
    const t = q.trim().toLowerCase(); if (t.length < 2) return [];
    const out: { kind: string; id: string; label: string; href: string }[] = [];
    for (const l of s.loans) { if (out.length > 6) break; if (l.id.toLowerCase().includes(t) || l.borrowerRef.toLowerCase().includes(t)) out.push({ kind: "Application", id: l.id, label: `${l.product} • ${l.final}`, href: hrefOf(`/app/loans/${l.id}`) }); }
    if (can("view_complaints")) for (const c of s.complaints) if ((c.id + " " + c.type + " " + c.allegation).toLowerCase().includes(t)) out.push({ kind: "Complaint", id: c.id, label: c.type, href: hrefOf(`/app/complaints/${c.id}`) });
    for (const a of s.aiSystems) if ((a.id + " " + a.name).toLowerCase().includes(t)) out.push({ kind: "AI system", id: a.id, label: a.name, href: hrefOf("/app/inventory", { id: a.id }) });
    for (const i of s.incidents) if ((i.id + " " + i.title).toLowerCase().includes(t)) out.push({ kind: "Incident", id: i.id, label: i.title, href: hrefOf("/app/incidents", { id: i.id }) });
    for (const a of s.alerts) if ((a.id + " " + a.title).toLowerCase().includes(t)) out.push({ kind: "Alert", id: a.id, label: a.title, href: a.route ? "#" + a.route : "#/app" });
    for (const e of EMPLOYEES) if (e.name.toLowerCase().includes(t)) out.push({ kind: "Employee", id: e.id, label: `${e.name} — ${e.title}`, href: hrefOf("/app/oversight", { reviewer: e.id }) });
    if (/^ev-\d+/.test(t)) { const e = s.eventById.get(t.toUpperCase()); if (e) out.push({ kind: "Ledger event", id: e.id, label: e.summary.slice(0, 60), href: hrefOf("/app/ledger", { event: e.id }) }); }
    for (const p of s.policyVersions) if ((p.id + " " + p.changeSummary).toLowerCase().includes(t)) out.push({ kind: "Policy", id: p.id, label: p.changeSummary.slice(0, 60), href: hrefOf("/app/policies", { id: p.policyId, v: p.id }) });
    return out.slice(0, 14);
  }, [q, s, can]);
  return (
    <div className="search pop-wrap">
      <Icon name="search" size={16} />
      <input ref={ref} value={q} onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 180)} placeholder="Search applications, complaints, AI systems, events…  ( / )" aria-label="Global search" onKeyDown={(e) => { if (e.key === "Enter" && res[0]) { location.hash = res[0].href.slice(1); setQ(""); setOpen(false); } }} />
      {open && q.trim().length >= 2 && <div className="pop search-pop">{!s.full && <div className="pad muted xs">Still loading records from the database — application and ledger results appear when loading finishes.</div>}{res.length ? res.map((r) => <a key={r.kind + r.id} href={r.href} className="sr-i" onMouseDown={(e) => e.preventDefault()} onClick={() => { setQ(""); setOpen(false); }}><Badge tone="slate">{r.kind}</Badge><span className="mono">{r.id}</span><span className="muted sm ell">{r.label}</span></a>) : <div className="pad muted sm">No results for “{q}”. Try an application ID like LN-DEMO-1001.</div>}</div>}
    </div>
  );
}

function Routes({ path }: { path: string }) {
  const app = useApp();
  const blocked = app.routeBlocked(path);
  if (blocked) return <div className="page"><Restricted reason={blocked} /><p className="muted sm" style={{ marginTop: 12 }}>Switch roles from the profile menu to explore other permissions. {app.role === "external_examiner" && <a href="#/app/reports?tab=exam-room">Open the Examination Evidence Room</a>}</p></div>;
  const seg = path.split("/").filter(Boolean); // ["app", ...]
  const page = seg[1] ?? ""; const id = seg[2];
  switch (page) {
    case "": return app.role === "external_examiner" ? <RequireFull><ReportsPage /></RequireFull> : <Overview />;
    case "loans": return id ? <LoanDetail id={decodeURIComponent(id)} /> : <LoansPage />;
    case "ledger": return <LedgerPage />;
    case "oversight": return <OversightPage />;
    case "fairness": return <FairnessPage />;
    case "adverse-action": return <AdversePage />;
    case "inventory": return <RequireFull><InventoryPage /></RequireFull>;
    case "policies": return <RequireFull><PoliciesPage /></RequireFull>;
    case "vendors": return <RequireFull><VendorsPage /></RequireFull>;
    case "model-risk": return <ModelRiskPage />;
    case "complaints": return <RequireFull>{id ? <ComplaintDetail id={decodeURIComponent(id)} /> : <ComplaintsPage />}</RequireFull>;
    case "incidents": return <RequireFull><IncidentsPage /></RequireFull>;
    case "reports": return <RequireFull><ReportsPage /></RequireFull>;
    case "integrations": return <RequireFull><IntegrationsPage /></RequireFull>;
    case "admin": return <RequireFull><AdminPage /></RequireFull>;
    default: return <div className="page"><h1>Page not found</h1><p><a href="#/app">Return to Overview</a></p></div>;
  }
}

const PublicPage = ({ path }: { path: string }) => (path === "/status" ? <StatusPage /> : <Landing />);

function AppInner() {
  const route = useRoute();
  if (!route.path.startsWith("/app")) return <PublicPage path={route.path} />;
  return <Shell path={route.path}><Routes path={route.path} /></Shell>;
}

function Loading({ t, retry }: { t: TenantEntry; retry: () => void }) {
  return <div className="loading"><Logo size={44} /><strong>{t.status === "error" ? "Could not load the synthetic dataset" : "Loading the synthetic dataset from the database…"}</strong>
    {t.status === "error" ? <><span className="muted sm">{t.error}</span><Btn kind="primary" onClick={retry}>Retry</Btn></> : <><span className="muted sm">Applications, decisions and AI activity are stored in Postgres and read through the LendTrace API.</span><div className="loading-bar"><div /></div></>}</div>;
}

export function App() {
  const route = useRoute();
  if (!route.path.startsWith("/app")) return <PublicPage path={route.path} />;
  return <AppProvider loading={(t, retry) => <Loading t={t} retry={retry} />}><AppInner /></AppProvider>;
}
