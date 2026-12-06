// Mock Encompass Developer Connect, used when LT_ENCOMPASS_MODE=mock.
// It sits behind the same client code as the real API (same URLs, allowlist, timeouts, validation), replacing only
// the network transport. All data is synthetic and derived deterministically from the loan GUID.
//
// Special GUID prefixes for failure testing:
//   deadbeef…  -> HTTP 500 on every call (retries, then dead-letter)
//   f00dcafe…  -> HTTP 404 (not retryable, dead-letter immediately)
//   0badda7a…  -> AUS/decision fields missing (evidence gaps)
import { createHash, randomUUID } from "node:crypto";
import { FIELD_MAP } from "./fields.js";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function seeded(guid) {
  const h = createHash("sha256").update(String(guid).toLowerCase()).digest();
  let i = 0;
  return () => h[i++ % h.length] / 255;
}

const F = Object.fromEntries(Object.entries(FIELD_MAP).map(([k, v]) => [k, v.id]));

export function mockLoan(guid, now = Date.now()) {
  const g = String(guid).toLowerCase().replace(/[{}]/g, "");
  const r = seeded(g);
  const day = 86_400_000;
  const appAt = new Date(now - (20 + Math.floor(r() * 30)) * day);
  const ausAt = new Date(appAt.getTime() + 2 * day);
  const decisionAt = new Date(appAt.getTime() + (8 + Math.floor(r() * 10)) * day);
  const aus = r() < 0.5 ? "DU" : "LPA";
  const ausResult = r() < 0.62 ? (aus === "DU" ? "Approve/Eligible" : "Accept/Eligible") : aus === "DU" ? "Refer/Eligible" : "Caution/Eligible";
  const roll = r();
  const action = ausResult.startsWith("Approve") || ausResult.startsWith("Accept") ? (roll < 0.8 ? "1" : "3") : roll < 0.55 ? "3" : "1";
  const denied = action === "3";
  const gaps = g.startsWith("0badda7a");
  const fields = {
    [F.applicationDate]: appAt.toISOString().slice(0, 10),
    [F.loanProduct]: r() < 0.6 ? "Conventional 30yr fixed (synthetic)" : "FHA 30yr fixed (synthetic)",
    [F.ausSystem]: gaps ? null : aus,
    [F.ausRecommendation]: gaps ? null : ausResult,
    [F.ausVersion]: gaps || r() < 0.3 ? null : aus === "DU" ? "DU 12.1 (synthetic)" : "LPA 6.0 (synthetic)",
    [F.ausRunAt]: gaps ? null : ausAt.toISOString(),
    [F.actionTaken]: gaps ? null : action,
    [F.actionDate]: gaps ? null : decisionAt.toISOString().slice(0, 10),
    [F.denialReasons]: denied ? (r() < 0.5 ? "1;3" : "2") : null,
    // Some denied files deliberately lack a notice date so the gap is visible.
    [F.adverseNoticeSentAt]: denied && r() < 0.6 ? new Date(decisionAt.getTime() + (5 + Math.floor(r() * 30)) * day).toISOString().slice(0, 10) : null,
    [F.policyVersion]: r() < 0.75 ? "MTG-CP-4.1 (synthetic)" : null,
  };
  const uw = `uw.synthetic.${String(1 + Math.floor(r() * 6)).padStart(2, "0")}`;
  const milestones = [
    { milestoneName: "Started", doneIndicator: true, completedDate: appAt.toISOString(), loanAssociate: { id: "lo.synthetic.01", roleName: "Loan Officer" } },
    { milestoneName: "Processing", doneIndicator: true, completedDate: new Date(appAt.getTime() + day).toISOString(), loanAssociate: { id: "proc.synthetic.02", roleName: "Loan Processor" } },
    { milestoneName: gaps ? "Submittal" : "Underwriting", doneIndicator: !gaps, completedDate: gaps ? null : decisionAt.toISOString(), loanAssociate: { id: gaps ? null : uw, roleName: "Underwriter" } },
  ];
  const nCond = denied ? 0 : 3 + Math.floor(r() * 6);
  const conditions = Array.from({ length: nCond }, (_, i) => ({
    title: `Synthetic condition ${i + 1} — borrower detail that must not be stored`,
    status: r() < 0.7 ? "Cleared" : "Open",
    category: ["Income", "Assets", "Credit", "Property"][Math.floor(r() * 4)],
    priorTo: r() < 0.5 ? "Approval" : "Closing",
    statusDate: decisionAt.toISOString(),
  }));
  return { fields, milestones, conditions };
}

// A synthetic event history for the mock instance: a few recent events, one of which the webhook "missed".
export function mockEventHistory(now = Date.now()) {
  const dayKey = new Date(now).toISOString().slice(0, 10);
  const h = createHash("sha256").update("lt-mock-history:" + dayKey).digest("hex");
  const guid = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  return [{
    eventId: `${h.slice(32, 40)}-${h.slice(40, 44)}-4${h.slice(45, 48)}-b${h.slice(49, 52)}-${h.slice(52, 64)}`,
    eventTime: new Date(now - 45 * 60_000).toISOString(), eventType: "change",
    meta: { instanceId: "BE-MOCK-0001", resourceId: guid, resourceType: "Loan", userId: "lo.synthetic.01" },
  }];
}

// fetch-compatible transport for the mock API.
export async function mockFetch(url, init = {}) {
  const u = new URL(url);
  const method = (init.method || "GET").toUpperCase();
  if (u.pathname === "/oauth2/v1/token" && method === "POST") {
    const form = new URLSearchParams(String(init.body || ""));
    if (form.get("scope") !== "lp") return json(400, { error: "invalid_scope" });
    return json(200, { access_token: "mock-" + randomUUID(), token_type: "Bearer", expires_in: 1800 });
  }
  const auth = init.headers?.authorization || "";
  if (!/^Bearer mock-/.test(auth)) return json(401, { error: "unauthorized" });
  if (u.pathname === "/webhook/v1/events" && method === "GET") return json(200, mockEventHistory());
  const m = /^\/encompass\/v3\/loans\/([0-9a-fA-F-]{32,36})\/(fieldReader|milestones|conditions)$/.exec(u.pathname);
  if (!m) return json(404, { error: "not_found" });
  const guid = m[1].toLowerCase();
  if (guid.startsWith("deadbeef")) return json(500, { error: "synthetic upstream failure" });
  if (guid.startsWith("f00dcafe")) return json(404, { error: "loan not found" });
  const loan = mockLoan(guid);
  if (m[2] === "fieldReader") {
    const ids = JSON.parse(String(init.body || "[]"));
    if (!Array.isArray(ids)) return json(400, { error: "bad request" });
    return json(200, ids.map((id) => ({ fieldId: id, value: loan.fields[id] ?? "" })));
  }
  if (m[2] === "milestones") return json(200, loan.milestones);
  return json(200, loan.conditions);
}
