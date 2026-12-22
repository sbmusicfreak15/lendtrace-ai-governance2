# Signing in: how it works and how to set it up

LendTrace has three ways in:

- **Demo sign-in.** A visitor clicks once and becomes one of eight synthetic people. No account, no password. It works only while `LT_DEMO_MODE=on` and `LT_ENCOMPASS_MODE=mock`, and it can only ever reach the two synthetic institutions.
- **Single sign-on (SSO).** Staff sign in with the account they already have at their institution, through Okta, Microsoft Entra ID or Auth0. This is **off until you set the variables below**. While it is off, the demo works as usual.
- **Passkeys**, for institutions without SSO. An administrator invites each person. Also off until set up: see [MFA.md](MFA.md).

Status: the SSO code has been tested against a stand-in identity provider that runs on a developer's machine. It has **not** yet been tested against a real Okta, Entra ID or Auth0 account. Do that on a preview deployment before relying on it.

## What to set in Vercel

Vercel > your project > Settings > Environment Variables. Add these, then redeploy (new values only apply to new deployments).

| Variable | What to put in it | Required |
|---|---|---|
| `LT_OIDC_ISSUER` | The provider's issuer address (see your provider below) | Yes |
| `LT_OIDC_CLIENT_ID` | The client ID the provider gives you | Yes |
| `LT_OIDC_CLIENT_SECRET` | The client secret. Mark it **Sensitive**. | Yes |
| `LT_OIDC_GROUP_MAP` | Which group gets which role (next section) | Yes |
| `LT_PUBLIC_ORIGIN` | This site's address, for example `https://lendtrace.example.com`, with no path | Yes for preview deployments. On production it defaults to Vercel's own production address. |
| `LT_OIDC_GROUPS_CLAIM` | The name of the field that lists a person's groups | Only if it is not `groups` |
| `LT_OIDC_SCOPES` | What to ask the provider for | Only for Okta (below). The default is `openid profile email`. |

No database variable is needed. The build creates the new database role and tables by itself (`003_auth.sql`).

**The return address.** Every provider asks for a "redirect URI" or "callback URL". It is your site's address followed by `/api/auth/callback`, for example:

```
https://lendtrace.example.com/api/auth/callback
```

It must match `LT_PUBLIC_ORIGIN` exactly. LendTrace never works this address out from the incoming request, because a forged request could then send someone's sign-in elsewhere.

## Deciding who gets which role

`LT_OIDC_GROUP_MAP` is one line of JSON that connects a group at your provider to an institution and a role in LendTrace:

```json
{"LendTrace Compliance": {"tenant": "crfcu", "role": "compliance_officer"}, "LendTrace Admins": {"tenant": "crfcu", "role": "system_admin"}}
```

- `tenant` is the institution's short id. The two that exist today are `crfcu` and `hcb`.
- `role` is one of `compliance_officer`, `executive`, `risk_manager`, `lending_manager`, `underwriter`, `internal_auditor`, `system_admin`, `external_examiner`.

Put each person in **exactly one** LendTrace group. Someone in no listed group is refused with a message that says so. Someone in two groups with different roles is refused too, because LendTrace will not guess. Nobody ever gets a default role.

A role is read when the person signs in. If you move someone to another group, end their session (Administration > Admin access & sessions) or wait up to 8 hours. To shut someone out at once, use Administration > Access reviews and also take them out of the group at your provider ([details](ACCESS-REVIEWS.md)).

## Okta

1. In the Okta Admin Console, open **Applications** and create an app integration: **OIDC - OpenID Connect**, then **Web Application**.
2. Leave the grant type at **Authorization Code**. Enter the return address as the sign-in redirect URI.
3. Under assignments, choose the LendTrace groups rather than everyone.
4. Copy the client ID and client secret.
5. Open the app's **Sign On** tab, find **OpenID Connect ID Token** and choose **Edit**. Set the group claim type to **Filter**, the name to `groups`, and a filter that matches only your LendTrace groups, for example **Starts with** `LendTrace`. Save.
6. In Vercel:
   - `LT_OIDC_ISSUER` = `https://your-company.okta.com`
   - `LT_OIDC_SCOPES` = `openid profile email groups` (Okta sends the groups only when asked for `groups`)
   - The names in the group map are the Okta group names.

Okta's own instructions: [groups claim for the org authorization server](https://developer.okta.com/docs/guides/customize-tokens-groups-claim/add-groups-claim-org-as/).

## Microsoft Entra ID

1. In the Entra admin center, open **App registrations** and choose **New registration**. Pick accounts in **this organizational directory only**. Add the return address as a redirect URI of type **Web**.
2. On the overview page, copy the **Application (client) ID** and the **Directory (tenant) ID**.
3. Open **Certificates & secrets**, create a client secret and copy its **value** straight away. It expires, so put the date in your calendar.
4. Open **Token configuration**, choose **Add groups claim**, tick **Groups assigned to the application** and save.
5. Open **Enterprise applications**, select the app, then **Users and groups**, and assign the LendTrace groups. People must be direct members; members of a nested group are not included. In **Properties**, turn on **Assignment required**.
6. In Vercel:
   - `LT_OIDC_ISSUER` = `https://login.microsoftonline.com/<Directory (tenant) ID>/v2.0`
   - The names in the group map are the groups' **Object IDs** (long codes like `1b2c…`), not their display names, because that is what Entra sends.

Use your own directory ID in the issuer, not `common`. If you choose all groups in step 4, a person in more than 200 groups arrives with no groups and is refused; step 4 as written avoids that.

Microsoft's own instructions: [optional claims](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims) and [group claims](https://learn.microsoft.com/en-us/entra/identity/hybrid/connect/how-to-connect-fed-group-claims).

## Auth0

1. In the Auth0 dashboard, open **Applications** and create a **Regular Web Application**. In its settings, add the return address to **Allowed Callback URLs**. Copy the domain, client ID and client secret.
2. Under **User Management > Roles**, create the LendTrace roles and assign people to them.
3. Auth0 does not send roles by itself. Create a custom **Post Login** Action with this code, deploy it and add it to the Login flow:

   ```js
   exports.onExecutePostLogin = async (event, api) => {
     api.idToken.setCustomClaim("https://lendtrace.example.com/groups", event.authorization?.roles ?? []);
   };
   ```

   Use your own site's address in place of `https://lendtrace.example.com`.
4. In Vercel:
   - `LT_OIDC_ISSUER` = `https://your-tenant.us.auth0.com/` (your Auth0 domain)
   - `LT_OIDC_GROUPS_CLAIM` = the same text as in the code, here `https://lendtrace.example.com/groups`
   - The names in the group map are the Auth0 role names.

Auth0's own instructions: [roles in the ID token](https://support.auth0.com/center/s/article/add-roles-and-permissions-to-the-id-token-using-actions).

## Multi-factor authentication

**Required for most roles before SSO is useful.** People in roles that approve, administer or read loan-level monitoring data are refused until the provider proves that they used a passkey, a security key or similar. That needs one or two more variables and a policy at the provider, and Auth0 cannot prove it at all. [MFA.md](MFA.md) has the steps for each provider. Underwriters and external examiners can sign in without it.

## Checking that it works

1. Redeploy, open the site and choose **Sign in**. The page shows "Sign in with your organization's account". If it does not, the page names the variable that is missing or malformed (never its value).
2. Sign in as someone in a LendTrace group. Their name and role appear at the top right, and there is no persona switcher.
3. Sign in as someone in no LendTrace group. They should see "You are not signed in" and why.

| Message | Usual cause |
|---|---|
| Not in a group that has access | The person is not in a mapped group, or the name in the map does not match exactly (Entra needs Object IDs) |
| Did not send your groups | The groups claim is not set up, or `LT_OIDC_SCOPES` lacks `groups` for Okta, or `LT_OIDC_GROUPS_CLAIM` has the wrong name |
| In more than one LendTrace group | Leave the person in one |
| Needs a phishing-resistant sign-in | See [MFA.md](MFA.md): the person used no passkey or security key, or the provider does not pass that on |
| Could not verify the answer | Wrong client secret or issuer, or the return address differs from the one registered |
| Could not be reached | Wrong issuer address, or the provider is down |

Each refusal shows a reference that matches a line in the Vercel logs with the technical reason. Logs never contain names, tokens or secrets.

## Sessions

- A session ends after 15 minutes without activity, and after 8 hours whatever happens. Signing out ends it at once.
- The browser holds a random token in a cookie that page scripts cannot read. The database holds only the token's SHA-256, so a copy of the database does not let anyone in.
- Everyone can see and end their own sessions (profile menu > **Your sessions**). System administrators can end other people's at the same institution. It takes effect on that person's next request.
- Signing out of LendTrace does not sign the person out of Okta, Entra ID or Auth0. On a shared computer, sign out there too.

## Administrator access

Holding an administrative role is not enough for administrative operations: ending other people's sessions, pausing the connector, reviewing or removing people's access, inviting people to use a passkey, or changing monitoring thresholds. The person first asks for administrator access (profile menu > **Admin access**), writes a reason of at least 20 characters, and gets 60 minutes. Nobody else approves it; the control is that it is time-limited and recorded. The exception is an invitation into a privileged role, which a second person has to confirm.

Each request, each administrative operation and each refused attempt is written to an audit trail (Administration > **Admin access & sessions**). The application's database roles can add entries but cannot change or delete them. Someone with the database owner's password still could.

Threshold changes go through `/api/actions` ([ACTIONS.md](ACTIONS.md)). The server checks the administrator access there, and stores the change and its audit entry in one transaction.

## What demo visitors can and cannot do

- They get real sessions, marked as demo in the database, which refuses a demo session for any institution other than the two synthetic ones.
- They all share those two institutions, so a visitor sees only their own sessions and audit entries, and cannot pause the shared connector.
- Institution staff signed in with SSO do not see demo visitors' sessions or entries.
- To turn the demo off, set `LT_DEMO_MODE` to anything but `on` and redeploy. Existing demo sessions stop working at once. Do this before any real data is loaded.

## For developers

`server/session.js` starts with the interface other routes import (`requireSession`, `requirePermission`, `requireAdminPermission`, `requireSameOrigin`, `recordAdminAudit`). The permission matrix is `src/data/permissions.ts`; what each view needs is `VIEW_PERMS` in `src/data/views.ts`; what each role receives of the raw records is `src/data/scope.ts`. `tests/core-permissions.test.mjs` holds the expected answers for every role, written by hand: change it together with the matrix.
