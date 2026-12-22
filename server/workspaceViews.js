// Dispatch for the views in src/data/workspaceViews.ts. api/data.js has already checked viewAccess(); what depends on
// the record asked for (examination items, reports) is checked here.
// The records come from roleState() (server/roleState.js). entry.state is the full state, used only where a comment says why.
import * as domain from "./generated/domain.mjs";

const NOT_FOUND = [404, { error: "not_found" }];
const forbidden = (reason) => [403, { error: "forbidden", reason }];

/** Returns [status, body], or null when the view is not one of these. */
export async function workspaceView(d, ctx, { s, entry, hidden, events }) {
  const { tenant, name, role, params: p, access: a } = ctx;
  const id = String(p.id ?? "").slice(0, 60); const examiner = !domain.can(role, "view_app");
  const ws = { epoch: entry.epoch || 1, actions: entry.seq, startedAt: entry.startedAt };
  switch (name) {
    case "shell": return [200, domain.shellView(s, a, ws)];
    case "approvals": return [200, domain.approvalsView(s, Date.now())];
    case "search": {
      const q = String(p.q ?? "").trim().toUpperCase();
      const known = domain.can(role, "view_ledger") && /^EV-[0-9A-Z-]{3,30}$/.test(q) && s.eventById.has(q) ? await d.event(tenant, q) : null;
      return [200, domain.searchView(s, p, a, known ? domain.scopeEvent(known.event, hidden, role) : null)];
    }
    case "complaints": return [200, domain.complaintsView(s, a)];
    case "complaint": {
      const c = s.complaints.find((x) => x.id === id);
      if (!c) return NOT_FOUND;
      const [evs, caseEvents] = await Promise.all([c.loanId && a.detail ? d.eventsForLoan(tenant, c.loanId) : [], d.eventsForCase(tenant, id)]);
      return [200, domain.complaintView(s, id, events(evs), events(caseEvents), a)];
    }
    case "incidents": return [200, domain.incidentsView(s)];
    case "inventory": return [200, domain.inventoryView(s)];
    case "vendors": return [200, domain.vendorsView(s)];
    case "policies": return [200, domain.policiesView(s)];
    case "adverseDetail": { const v = domain.adverseDetailView(s, id); return v ? [200, v] : NOT_FOUND; }
    case "reportHistory": return [200, domain.reportHistoryView(entry.state, role, ctx.user)]; // keeps a person's own entries
    case "readiness": return [200, domain.readinessView(s)];
    // An examiner's role hides almost everything; what was shared with them is shown in full, and only that.
    case "examRoom": return [200, domain.examRoomView(examiner ? entry.state : s, a)];
    case "examItem": {
      const denied = domain.examItemAccess(entry.state, role, p.kind, id); if (denied) return forbidden(denied);
      const v = domain.examItemView(entry.state, p.kind, id, p.kind === "loan" ? await d.eventsForLoan(tenant, id) : [], role);
      return v ? [200, v] : NOT_FOUND;
    }
    case "report": {
      // The figures as a table. PDFs are prepared by server/documents, which records who fetched them.
      if (p.format !== "csv") return [400, { error: "invalid_parameter", message: "Ask for a PDF with op=document." }];
      const denied = domain.reportAccess(role, id, entry.state.examPackages, "csv"); if (denied) return forbidden(denied);
      return [200, { csv: domain.reportCsv(s, id, domain.rangeFrom(p), role) }];
    }
    case "integrations": return [200, domain.integrationsView(s)];
    case "integrity": return [200, domain.integrityView(s)];
    case "admin": return [200, domain.adminView(s, ws)];
    case "tamperDemo": {
      const target = domain.tamperTarget(s);
      const r = target ? await d.event(tenant, target) : null;
      return r ? [200, domain.tamperDemo(r.event)] : NOT_FOUND;
    }
    default: return null;
  }
}
