import { useEffect, useRef, useState, type ReactNode } from "react";
import { AppProvider, useApp, useRoute, RANGES, navigate, hrefOf, type RangeKey } from "./ctx";
import { clearViewCache, useView, type ViewResult } from "./api";
import type { SearchHit } from "../data/workspaceViews";
import { Icon, Logo, cx, Badge, Restricted, Btn, Select } from "./components";
import { INSTITUTIONS, ROLES, EMPLOYEES, roleLabel, empById } from "../data/reference";
import { Landing } from "./pages/landing";
import { StatusPage } from "./pages/status";
import { Overview } from "./pages/overview";
import { LoansPage, LoanDetail } from "./pages/loans";
import { LedgerPage } from "./pages/ledger";
import { OversightPage } from "./pages/oversight";
import { ApprovalsPage } from "./pages/approvals";
import { FairnessPage } from "./pages/fairness";
import { AdversePage } from "./pages/adverse";
import { InventoryPage, VendorsPage, PoliciesPage } from "./pages/governance";
import { ModelRiskPage } from "./pages/modelrisk";
import { ComplaintsPage, ComplaintDetail, IncidentsPage } from "./pages/cases";
import { ReportsPage, IntegrationsPage, AdminPage } from "./pages/evidence";
import { ApiDocsPage } from "./pages/apiDocs";
import { Tour } from "./tour";
import type { RoleId } from "../data/types";

import { signOut, useAuth } from "./auth";
import { SignInPage } from "./pages/signin";
import { AdminAccessModal, SessionsModal } from "./pages/access";
import { ELEVATED_PERMS } from "../data/permissions";
import { JoinPage, MyPasskeysModal } from "./pages/passkeys";

const NAV: { group: string; items: { path: string; label: string; icon: string }[] }[] = [
  { group: "Command", items: [{ path: "/app", label: "Overview", icon: "overview" }] },
  { group: "Decisions", items: [{ path: "/app/loans", label: "Loan Decision Explorer", icon: "loans" }, { path: "/app/ledger", label: "AI Activity Ledger", icon: "ledger" }, { path: "/app/approvals", label: "Second Approvals", icon: "check" }, { path: "/app/oversight", label: "Human Oversight", icon: "oversight" }, { path: "/app/adverse-action", label: "Adverse Action Review", icon: "adverse" }] },
  { group: "Fairness & Risk", items: [{ path: "/app/fairness", label: "Fair Lending Intelligence", icon: "fairness" }, { path: "/app/model-risk", label: "Model Risk & Performance", icon: "model" }, { path: "/app/incidents", label: "Incidents & Remediation", icon: "incidents" }] },
  { group: "Investigations", items: [{ path: "/app/complaints", label: "Complaints & Investigations", icon: "complaints" }] },
  { group: "Governance", items: [{ path: "/app/inventory", label: "AI System Inventory", icon: "inventory" }, { path: "/app/policies", label: "Policy Management", icon: "policy" }, { path: "/app/vendors", label: "Vendor Management", icon: "vendors" }] },
  { group: "Evidence & Data", items: [{ path: "/app/reports", label: "Reports & Examinations", icon: "reports" }, { path: "/app/integrations", label: "Integrations", icon: "integrations" }, { path: "/app/admin", label: "Administration & Settings", icon: "admin" }] },
];

const HELP: Record<string, { title: string; body: string }> = {
  "/app": { title: "Overview", body: "Every metric is calculated from the underlying records for the selected date range and filters. Click a tile or chart segment to open the matching records. Alerts are review signals, not conclusions." },
  "/app/loans": { title: "Loan Decision Explorer", body: "Search synthetic applications. Each application has a chronological, evidence-linked timeline, a reconstruction that separates known facts from documented rationale, attestations and missing evidence, and a comparable-application view." },
  "/app/ledger": { title: "AI Activity Ledger", body: "Append-only, hash-chained record of observable AI-related events. Corrections append new linked events. Verification recomputes each record's SHA-256 and checks the chain. This is application-level tamper evidence, not immutable storage." },
  "/app/approvals": { title: "Second Approvals", body: "A decision above the reviewer's authority, or outside policy, is a proposal until the named lending manager confirms it. Until then the application counts as pending everywhere." },
  "/app/oversight": { title: "Human Oversight", body: "How people interact with AI recommendations: overrides by direction, documentation quality, authority, and reviewer patterns. An unusual rate is a reason to look at documentation — never by itself evidence of discrimination." },
  "/app/fairness": { title: "Fair Lending Intelligence", body: "Descriptive cohort comparisons at the AI-recommendation and final-decision stages with denominators, ratios, significance tests, small-sample warnings and stratified (controlled) comparisons. Monitoring data is synthetic and restricted to authorized roles and is never a decision input." },
  "/app/adverse-action": { title: "Adverse Action Review", body: "Compares recorded decision factors with notice reasons, timing and delivery evidence. Timing rules are configurable and must be validated by the institution. LendTrace never sends notices or invents reasons." },
  "/app/complaints": { title: "Complaints & Investigations", body: "Case workspace with a nine-stage lifecycle, legal hold, comparative analysis, findings, corrective actions, independent review and a downloadable evidence package." },
  "/app/model-risk": { title: "Model Risk & Performance", body: "Version-level monitoring: recommendation distributions, override rates, population stability and simulated outcome metrics. Shifts are indicators requiring review, not proof of drift." },
  "/app/policies": { title: "Policy Management", body: "Versioned policies with effective dates, approvals and configurable rules. Decisions stay linked to the version in effect when they were made." },
  "/app/integrations": { title: "Integrations", body: "Simulated connectors, CSV/JSON import with schema validation and duplicate detection, the documented ingestion API and the AI activity simulator. LendTrace only sees what connected systems send it." },
};

function Shell({ children, path }: { children: ReactNode; path: string }) {
  const app = useApp(); const { shell, role } = app;
  const [menu, setMenu] = useState(false);
  const [notif, setNotif] = useState(false);
  const [help, setHelp] = useState(false);
  const [profile, setProfile] = useState(false);
  const [sessions, setSessions] = useState(false); const [adminAccess, setAdminAccess] = useState(false);
  const [passkeys, setPasskeys] = useState(false);
  const demo = app.session.isDemo;
  const base = "/" + path.split("/").slice(1, 3).join("/");
  const helpDoc = HELP[base] ?? HELP[path] ?? { title: "Contextual help", body: "LendTrace is an independent system of record for AI-related lending activity. All data in this workspace is synthetic. Use the role switcher to see how permissions change what each user can do." };
  useEffect(() => { setMenu(false); setNotif(false); setProfile(false); }, [path]);
  const visibleNav = NAV.map((g) => ({ ...g, items: g.items.filter((i) => role !== "external_examiner" || i.path === "/app/reports") })).filter((g) => g.items.length);
  return (
    <div className="shell">
      <aside className={cx("side", menu && "open")} aria-label="Primary">
        <a className="brand" href="#/"><Logo size={28} /><div><strong>LendTrace</strong><span>AI governance for lenders</span></div></a>
        <nav>{visibleNav.map((g) => <div key={g.group} className="nav-g"><div className="nav-h">{g.group}</div>{g.items.map((i) => { const active = i.path === "/app" ? path === "/app" : path.startsWith(i.path); const blocked = app.routeBlocked(i.path); return <a key={i.path} href={"#" + i.path} className={cx("nav-i", active && "on")} aria-current={active ? "page" : undefined}><Icon name={i.icon} size={17} /><span>{i.label}</span>{blocked && <Icon name="lock" size={12} />}{i.path === "/app/complaints" && !blocked && <span className="nav-c">{shell.openComplaints ?? ""}</span>}{i.path === "/app/approvals" && !!shell.approvals[app.user] && <span className="nav-c" title="Waiting for you">{shell.approvals[app.user]}</span>}</a>; })}</div>)}</nav>
        <div className="side-f"><Badge tone="violet">Demo workspace</Badge><span>Synthetic data only. Simulated integrations. Not legal advice. Shared with other visitors and reset every night: do not enter real personal information.</span></div>
      </aside>
      {menu && <div className="scrim" onClick={() => setMenu(false)} />}
      <div className="main-col">
        <header className="top">
          <button className="icon-btn only-m" onClick={() => setMenu(true)} aria-label="Open navigation"><Icon name="menu" /></button>
          <GlobalSearch />
          <div className="top-r">
            {demo ? <label className="top-sel hide-s" title="Institution (tenant)"><span className="sr">Institution</span>
              <select value={app.inst} onChange={(e) => { void app.switchPersona({ inst: e.target.value }).then((ok) => { if (ok) navigate("/app"); }); }} aria-label="Institution">{INSTITUTIONS.map((i) => <option key={i.id} value={i.id}>{i.short}</option>)}</select></label> : <span className="sm muted hide-s">{INSTITUTIONS.find((i) => i.id === app.inst)?.short ?? app.inst}</span>}
            <label className="top-sel hide-s" title="Date range"><Icon name="clock" size={14} /><select value={app.range} onChange={(e) => app.setRange(e.target.value as RangeKey)} aria-label="Date range">{RANGES.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}</select></label>
            <div className="pop-wrap"><button className="icon-btn" onClick={() => setNotif(!notif)} aria-label={`Notifications (${shell.openAlerts} open)`}><Icon name="bell" />{shell.openAlerts > 0 && <span className="pip">{shell.openAlerts > 99 ? "99+" : shell.openAlerts}</span>}</button>
              {notif && <div className="pop pop-r notif"><div className="pop-h"><strong>Alerts</strong><span className="muted sm">{shell.openAlerts} open</span></div>{role === "external_examiner" ? <div className="pad muted sm">No notifications for this role.</div> : shell.alerts.map((a) => <a key={a.id} className="notif-i" href={a.route ? "#" + a.route : "#/app"}><span className={cx("sev-dot", "sev-" + a.severity)} /><div><div className="sm">{a.title}</div><div className="xs muted">{a.id} • {a.category.replace(/_/g, " ")}{a.simulated ? " • simulated" : ""}</div></div></a>)}<a className="pop-f" href="#/app?tab=alerts">View all alerts</a></div>}
            </div>
            <button className="icon-btn" onClick={() => setHelp(!help)} aria-label="Contextual help"><Icon name="help" /></button>
            <div className="pop-wrap"><button className="profile" onClick={() => setProfile(!profile)} aria-label="User and role"><span className="avatar">{app.userName.split(" ").map((x) => x[0]).join("").slice(0, 2)}</span><span className="hide-s"><strong>{app.userName}</strong><em>{roleLabel(role)}{demo ? " (demo)" : ""}{app.session.elevatedUntil ? ", admin access on" : ""}</em></span><Icon name="down" size={14} /></button>
              {profile && <div className="pop pop-r prof">
                {demo ? <><div className="pop-h"><strong>Switch demo persona</strong><span className="muted xs">Synthetic people, no passwords</span></div>
                <div className="role-list">{ROLES.map((r) => <button key={r.id} className={cx("role-i", r.id === role && "on")} onClick={() => { void app.switchPersona({ role: r.id }).then((ok) => { if (!ok) return; app.toast(`Now signed in as ${r.label.toLowerCase()} (demo)`, "info"); if (r.id === "external_examiner") navigate("/app/reports", { tab: "exam-room" }); }); }}><strong>{r.label}</strong><span>{r.blurb}</span></button>)}</div></>
                  : <div className="pop-h"><div><strong>{app.userName}</strong><div className="muted xs">{roleLabel(role)}, signed in with {app.session.authMethod === "passkey" ? "a passkey" : "your organization's account"}</div></div></div>}
                <div className="pad">{demo && <><label className="field"><span className="field-l">Acting user</span><Select value={app.user} onChange={(u) => void app.switchPersona({ user: u })} options={EMPLOYEES.filter((e) => e.role === role).map((e) => ({ value: e.id, label: `${e.name} — ${e.title}` }))} /></label>
                <label className="field only-s"><span className="field-l">Institution</span><Select value={app.inst} onChange={(v) => { void app.switchPersona({ inst: v }).then((ok) => { if (ok) navigate("/app"); }); }} options={INSTITUTIONS.map((i) => ({ value: i.id, label: i.short }))} /></label></>}
                <label className="field only-s"><span className="field-l">Date range</span><Select value={app.range} onChange={(v) => app.setRange(v as RangeKey)} options={RANGES.map((r) => ({ value: r.id, label: r.label }))} /></label></div>
                <div className="pop-f row wrap gap-xs"><Btn size="sm" kind="ghost" icon="compass" onClick={() => { app.setTour(true); app.setTourStep(0); setProfile(false); }}>Guided demo</Btn><Btn size="sm" kind="ghost" onClick={() => { setSessions(true); setProfile(false); }}>Your sessions</Btn>{app.session.authMethod === "passkey" && <Btn size="sm" kind="ghost" onClick={() => { setPasskeys(true); setProfile(false); }}>My passkeys</Btn>}{ELEVATED_PERMS.some((p) => app.can(p)) && <Btn size="sm" kind="ghost" onClick={() => { setAdminAccess(true); setProfile(false); }}>Admin access</Btn>}<Btn size="sm" kind="ghost" onClick={() => { void signOut().then(() => { clearViewCache(); navigate("/signin"); }, (e) => app.toast((e as Error).message, "error")); }}>Sign out</Btn></div></div>}
            </div>
          </div>
        </header>
        {help && <div className="helpbar" role="note"><Icon name="help" size={16} /><div><strong>{helpDoc.title}.</strong> {helpDoc.body}</div><button className="icon-btn" onClick={() => setHelp(false)} aria-label="Close help"><Icon name="close" size={14} /></button></div>}
        {app.localNotice && <div className="helpbar" role="status"><Icon name="help" size={16} /><div><strong>Actions are now recorded on the server.</strong> Actions you recorded here earlier were kept only in this browser. They are no longer used and have been removed.</div><button className="icon-btn" onClick={app.dismissLocalNotice} aria-label="Dismiss notice"><Icon name="close" size={14} /></button></div>}
        <main id="main">{children}</main>
      </div>
      <AdminAccessModal open={adminAccess} onClose={() => setAdminAccess(false)} />
      <SessionsModal open={sessions} onClose={() => setSessions(false)} />
      <MyPasskeysModal open={passkeys} onClose={() => setPasskeys(false)} />
      {app.tourOn && <Tour />}
      <div className="toasts" aria-live="polite">{app.toasts.map((t) => <div key={t.id} className={cx("toast", "t-" + t.tone)}>{t.text}</div>)}</div>
    </div>
  );
}

function GlobalSearch() {
  const app = useApp(); const [q, setQ] = useState(""); const [open, setOpen] = useState(false); const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { const f = (e: KeyboardEvent) => { if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "TEXTAREA")) { e.preventDefault(); ref.current?.focus(); } }; window.addEventListener("keydown", f); return () => window.removeEventListener("keydown", f); }, []);
  const [qd, setQd] = useState("");
  useEffect(() => { const t = setTimeout(() => setQd(q.trim()), 200); return () => clearTimeout(t); }, [q]);
  const v = useView<{ hits: SearchHit[] }>(app.inst, app.role, qd.length >= 2 && app.role !== "external_examiner" ? "search" : null, { q: qd });
  const res = q.trim().length >= 2 ? (v.data?.hits ?? []).map((r) => ({ ...r, href: hrefOf(r.path, r.query) })) : [];
  const pending = v.loading || qd !== q.trim();
  return (
    <div className="search pop-wrap">
      <Icon name="search" size={16} />
      <input ref={ref} value={q} onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 180)} placeholder="Search applications, complaints, AI systems, events…  ( / )" aria-label="Global search" onKeyDown={(e) => { if (e.key === "Enter" && res[0]) { location.hash = res[0].href.slice(1); setQ(""); setOpen(false); } }} />
      {open && q.trim().length >= 2 && <div className="pop search-pop">{res.length ? res.map((r) => <a key={r.kind + r.id} href={r.href} className="sr-i" onMouseDown={(e) => e.preventDefault()} onClick={() => { setQ(""); setOpen(false); }}><Badge tone="slate">{r.kind}</Badge><span className="mono">{r.id}</span><span className="muted sm ell">{r.label}</span></a>) : pending ? <div className="pad muted sm">Searching…</div> : <div className="pad muted sm">{v.error ? "Search is not available right now." : <>No results for “{q}”. Try an application ID like LN-DEMO-1001.</>}</div>}</div>}
    </div>
  );
}

function Routes({ path }: { path: string }) {
  const app = useApp();
  const blocked = app.routeBlocked(path);
  if (blocked) return <div className="page"><Restricted reason={blocked} /><p className="muted sm" style={{ marginTop: 12 }}>{app.session.isDemo ? "Switch demo persona from the profile menu to explore other permissions." : "Ask your administrator if you need access."} {app.role === "external_examiner" && <a href="#/app/reports?tab=exam-room">Open the Examination Evidence Room</a>}</p></div>;
  const seg = path.split("/").filter(Boolean); // ["app", ...]
  const page = seg[1] ?? ""; const id = seg[2];
  switch (page) {
    case "": return app.role === "external_examiner" ? <ReportsPage /> : <Overview />;
    case "loans": return id ? <LoanDetail id={decodeURIComponent(id)} /> : <LoansPage />;
    case "ledger": return <LedgerPage />;
    case "approvals": return <ApprovalsPage />;
    case "oversight": return <OversightPage />;
    case "fairness": return <FairnessPage />;
    case "adverse-action": return <AdversePage />;
    case "inventory": return <InventoryPage />;
    case "policies": return <PoliciesPage />;
    case "vendors": return <VendorsPage />;
    case "model-risk": return <ModelRiskPage />;
    case "complaints": return id ? <ComplaintDetail id={decodeURIComponent(id)} /> : <ComplaintsPage />;
    case "incidents": return <IncidentsPage />;
    case "reports": return <ReportsPage />;
    case "integrations": return <IntegrationsPage />;
    case "admin": return <AdminPage />;
    default: return <div className="page"><h1>Page not found</h1><p><a href="#/app">Return to Overview</a></p></div>;
  }
}

function LoadFailed({ v }: { v: ViewResult<unknown> }) {
  return <div className="loading"><Logo size={44} /><strong>Could not load the workspace</strong><span className="muted sm">{v.error?.reason || v.error?.code}</span><Btn kind="primary" onClick={v.reload}>Retry</Btn></div>;
}

export function App() {
  const route = useRoute(); const auth = useAuth();
  const inApp = route.path.startsWith("/app");
  if (route.path === "/signin") return <SignInPage error={route.query.error} reference={route.query.ref} />;
  if (route.path === "/status") return <StatusPage />;
  if (route.path === "/docs/api") return <ApiDocsPage section={route.query.s} />;
  if (route.path === "/join") return <JoinPage />;
  if (!inApp) return <Landing />;
  if (auth.status === "loading") return <div className="loading"><Logo size={44} /><strong>Checking your session…</strong><div className="loading-bar"><div /></div></div>;
  if (!auth.session) return <SignInPage next={location.hash.slice(1)} />;
  return <AppProvider session={auth.session} loading={(v) => <LoadFailed v={v} />}><Shell path={route.path}><Routes path={route.path} /></Shell></AppProvider>;
}
