// The records of one institution as one role may see them. Every page view, report, document and export starts here, so
// the rules of src/data/scope.ts cannot be left out in one place.
import * as domain from "./generated/domain.mjs";

/**
 * name, params: the view asked for (they decide whether monitoring data is needed). Returns
 *   entry    the dataset entry with the full state; only for decisions about access
 *   s        the state cut down to the role, with monitoring data when the view needs it and the role may use it.
 *            Roles without loan-level monitoring data get group figures from the decisions as last loaded, not as they
 *            stand now (asLoaded in src/data/views.ts)
 *   hidden   ids of the cases whose ledger records the role may not read
 *   events   (list) => those records as the role may read them; restricted ones are left out
 */
export async function roleState(d, tenant, role, name, params = {}) {
  const access = domain.accessFor(role);
  const entry = await d.state(tenant); const seen = domain.scopeState(entry.state, role);
  const s = domain.needsMonitoring(name, access, params)
    ? domain.withMonitoring(access.prot ? seen : domain.asLoaded(seen, entry.base ?? entry.state), await d.monitoring(tenant)) : seen;
  const hidden = new Set(domain.restrictedCases(entry.state, role));
  return { entry, s, access, hidden, events: (list) => domain.scopeEvents(list, hidden, role) };
}
