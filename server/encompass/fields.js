// Which Encompass fields the connector reads, by LendTrace concept.
//
// IMPORTANT: lenders differ in where they keep AUS results, decision data and adverse action dates
// (standard fields, custom "CX." fields, or both). Every entry below is a placeholder that the
// institution's Encompass administrator must confirm (V3 Get Field Schema / custom field settings)
// before live use. The connector asks only for these fields (Field Reader API), never the whole loan.
export const FIELD_MAP = Object.freeze({
  applicationDate:     { id: "CX.LT.APP.DATE",        confirmed: false, note: "Application date" },
  loanProduct:         { id: "CX.LT.PRODUCT",         confirmed: false, note: "Product / loan type label" },
  ausSystem:           { id: "CX.LT.AUS.SYSTEM",      confirmed: false, note: "DU or LPA" },
  ausRecommendation:   { id: "CX.LT.AUS.RESULT",      confirmed: false, note: "e.g. Approve/Eligible, Refer/Eligible" },
  ausVersion:          { id: "CX.LT.AUS.VERSION",     confirmed: false, note: "AUS engine/version identifier" },
  ausRunAt:            { id: "CX.LT.AUS.RUNDATE",     confirmed: false, note: "When the AUS ran" },
  actionTaken:         { id: "CX.LT.ACTION.TAKEN",    confirmed: false, note: "HMDA action-taken code (1–8)" },
  actionDate:          { id: "CX.LT.ACTION.DATE",     confirmed: false, note: "Date of the action taken" },
  denialReasons:       { id: "CX.LT.DENIAL.REASONS",  confirmed: false, note: "Semicolon-separated reason codes" },
  adverseNoticeSentAt: { id: "CX.LT.AAN.SENT",        confirmed: false, note: "Adverse action notice sent date" },
  policyVersion:       { id: "CX.LT.POLICY.VERSION",  confirmed: false, note: "Credit policy version in effect" },
});

// Fields that hold direct identifiers. The connector refuses to request them even if misconfigured.
// The standard IDs listed are commonly cited for borrower name parts, SSNs and dates of birth; confirm and extend per institution.
export const DENIED_FIELD_IDS = Object.freeze(new Set(["4000", "4001", "4002", "4003", "65", "97", "1402", "1403"]));

export function fieldIdsToRequest(map = FIELD_MAP) {
  const ids = Object.values(map).map((f) => f.id);
  for (const id of ids) {
    if (DENIED_FIELD_IDS.has(id)) throw new Error(`Refusing to request identifier field ${id}`);
    if (!/^[A-Za-z0-9._-]{1,60}$/.test(id)) throw new Error("Invalid field id in map");
  }
  return [...new Set(ids)];
}
