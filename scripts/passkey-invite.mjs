// Creates a passkey invitation from the command line: for an institution's first administrator, who has nobody to
// invite them, or when its only administrator lost every passkey. Everyone else is invited in the app.
//   node scripts/passkey-invite.mjs --tenant <id> --name "<name>" --role system_admin
//   node scripts/passkey-invite.mjs --tenant <id> --user <PK-…>          (replaces that person's passkeys)
// Needs the site's DATABASE_URL, LT_MASTER_KEY, LT_WEBAUTHN_RP_ID and LT_WEBAUTHN_ORIGIN. Prints the link once, so run
// it where the output is not recorded. No second person confirms these, so use them only when nobody else can invite. The invitation is written to the admin audit trail as made by the operator.
import { parseArgs } from "node:util";
const { values: a } = parseArgs({ options: { tenant: { type: "string" }, name: { type: "string" }, role: { type: "string" }, user: { type: "string" } } });
const { createInvitation, passkeySettings, passkeyTenantAllowed } = await import("../server/passkeys.js");
const { withRole } = await import("../server/db.js");
const stop = (m) => { console.error(m); process.exit(1); };
const s = passkeySettings();
if (!s.configured) stop("Passkeys are not set up: " + (s.problems.join("; ") || "set LT_WEBAUTHN_RP_ID and LT_WEBAUTHN_ORIGIN") + ".");
if (!a.tenant || (!a.user && !(a.name && a.role))) stop('Give --tenant and either --name and --role, or --user.');
if (!(await withRole("auth", (c) => c.query("SELECT 1 FROM lt.tenants WHERE id = $1", [a.tenant]))).rowCount) stop("No such institution.");
if (!passkeyTenantAllowed(a.tenant)) stop("This institution signs in through its identity provider (LT_OIDC_GROUP_MAP). To allow passkeys as well, add it to LT_PASSKEY_TENANTS.");
const operator = { tenant: a.tenant, user: "operator", userName: "Operator (command line)", role: "operator", isDemo: false };
try {
  const i = await createInvitation(operator, a.user ? { userId: a.user } : { name: a.name, role: a.role }, { settings: s });
  console.log(`Invitation for ${JSON.stringify(i.name)} (${i.role}). Works once, until ${new Date(i.expiresAt).toISOString()}.\n${i.link}`);
  process.exit(0);
} catch (e) { stop(e.message); }
