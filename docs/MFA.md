# Phishing-resistant sign-in

Some LendTrace roles can sign in only with a method that a fake website cannot capture: a passkey or security key, Windows Hello, or a smart card. Passwords, text messages, app codes and push approvals are not enough for them.

> **Still to do by the owner: a test with real devices and a real identity provider.** Everything here has been tested with Chrome's virtual authenticator, a software authenticator and a stand-in identity provider. No real YubiKey, phone, laptop sensor, Okta, Entra ID or Auth0 tenant has been used. Do the [real-device test](#test-with-your-own-phone-laptop-or-yubikey) before relying on this or showing it as working. Synthetic data only; this is a prototype, not a certified control.

## Who needs it

The list and the reasons are in one place, `STRONG_MFA_ROLES` in `src/data/permissions.ts`.

| Role | Why |
|---|---|
| System administrator | Controls sign-in, sessions, the connector and settings |
| Compliance officer | Approves policies, classifies fairness findings, reads loan-level monitoring data |
| Risk manager | Approves AI systems and policies, changes thresholds |
| Executive | Approves policies and AI systems |
| Lending manager | Approves policy exceptions |
| Internal auditor | Reads loan-level monitoring data and the administrator audit trail |

Underwriters and external examiners are not on it. A test fails if a role gains an approving, administrative or protected-data permission without being added. The database repeats the list and refuses to create such a session even if the application is wrong.

**Demo people have no MFA.** They are synthetic and labelled as demo. The database ties a demo session to the two synthetic institutions, and the server refuses them everything about real people: seeing, inviting or removing them. What a demo visitor does in an access review touches only the synthetic staff list of that visit.

## Two ways to sign in

| | Single sign-on (SSO) | LendTrace passkey |
|---|---|---|
| For | Institutions with Okta, Entra ID or similar | Institutions without SSO |
| Who manages people | The institution's IT, in the identity provider | A LendTrace administrator, by invitation |
| How strong MFA is shown | Claims in the signed ID token | LendTrace checks the passkey itself |

An institution listed in `LT_OIDC_GROUP_MAP` cannot also have LendTrace passkeys, because an account here would keep working after IT closed the person's account. `LT_PASSKEY_TENANTS` (institution ids, separated by commas) allows it anyway. If you set it, removing a leaver becomes a second manual step.

## Part 1: SSO

After sign-in LendTrace looks at three claims in the ID token:

- `amr`, the methods used, against `LT_OIDC_STRONG_AMR`. Commas separate alternatives; `+` means all of them must be present. `hwk` alone, or with only `mfa`, is refused: a push approval backed by a key in the phone can produce it.
- `acr`, the assurance level, against `LT_OIDC_STRONG_ACR`. If this is set, LendTrace also asks for it with `acr_values`.
- `auth_time`, which must be at most `LT_OIDC_STRONG_MAX_AGE_SECONDS` old (3600 unless set; 300 to 28800).

If both `amr` and `acr` are set, both must match. Anything missing or unknown is a refusal, and so is having neither variable set. Values that a text message or push approval could also produce are rejected as a configuration mistake. When asking again can help, LendTrace sends the person back to the provider once, asking for a fresh, stronger sign-in; after that they see a page that tells them what to do. The server log records which `amr` and `acr` values arrived.

### What each provider really sends

Checked against vendor documentation on 22 December 2026. Providers change this, so check again when you set it up.

| Provider | What proves it | Reliable? |
|---|---|---|
| **Okta** (Identity Engine) | `acr` of `phr` (passkey, FIDO2) or `phrh` (Okta Verify with a hardware-protected key), when asked for it | Yes for `acr`. Okta does not publish a full list of `amr` values for ID tokens that we could find; its example includes `mfa` |
| **Entra ID** | `amr` with `fido` and `mfa` (security key or passkey), or `hwk`, `ngcmfa` and `mfa` (Windows Hello for Business) | Yes, once the optional claim is added. `acr` is a legacy claim there and is not used |
| **Auth0** | Nothing. `amr` contains `mfa`, whichever factor was used | **No. Privileged roles are refused** |

Sources:
- Okta: [step-up authentication and acr values](https://developer.okta.com/docs/guides/step-up-authentication/main/), [authorize endpoint](https://developer.okta.com/docs/api/openapi/okta-oauth/oauth/customas/authorizecustomas), [ID token claims](https://developer.okta.com/docs/reference/api/oidc/), [phishing-resistant policies](https://help.okta.com/oie/en-us/content/topics/identity-engine/authenticators/pr-set-up-policies.htm)
- Entra ID: [amr values per method](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference), [acr is a legacy claim](https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference), [adding optional claims](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims), [authentication strengths](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-strengths), [phishing-resistant policy](https://learn.microsoft.com/en-us/entra/identity/conditional-access/policy-admin-phish-resistant-mfa)
- Auth0: [amr in ID tokens](https://auth0.com/docs/secure/multi-factor-authentication/step-up-authentication/configure-step-up-authentication-for-web-apps), [community forum answer that no claim shows user verification](https://community.auth0.com/t/primary-passkey-uv-enforcement-and-verifiable-oidc-evidence/205748)

### Okta

1. **Security > Authentication Policies > App sign-in.** Open or create the policy for the LendTrace app and add a rule:
   - User's group membership includes: your privileged LendTrace groups
   - User must authenticate with: **Any 2 factor types**
   - Possession factor constraints: **Phishing resistant**, **Require user interaction** and **Require PIN or biometric user verification**
2. Move the rule to the top of the list.
3. Make sure each of these people has a passkey, security key or Okta Verify enrolled first, or the rule locks them out.
4. In LendTrace set `LT_OIDC_STRONG_ACR=phr,phrh` and `LT_OIDC_STRONG_AMR=mfa`. Both are needed: `phr` says the method resists phishing, not that a second factor was used.
5. Test with a real account. If you are refused after using a passkey, look for `sso sign-in refused` in the log and compare the `amr` and `acr` it shows. That `mfa` appears for a passkey with a PIN is our reading of Okta's example, not something Okta states.

Okta Classic Engine does not have `phr` or `phrh`, so privileged roles are refused there.

### Entra ID

1. **App registrations > LendTrace > Token configuration > Add optional claim > ID.** Add `amr` and `auth_time`. If `amr` is not offered, add it to the manifest: `"optionalClaims": { "idToken": [ { "name": "amr", "essential": false } ] }`.
2. Have each person register a passkey, security key or Windows Hello for Business.
3. **Entra ID > Conditional Access > Policies > New policy:**
   - Users: include your privileged LendTrace groups; exclude your emergency-access accounts
   - Target resources: the LendTrace app
   - Grant: **Require authentication strength > Phishing-resistant MFA strength**
   - Start with **Report-only**, review, then switch it **On**. Conditional Access needs Entra ID P1.
4. In LendTrace set `LT_OIDC_STRONG_AMR=fido+mfa,hwk+ngcmfa+mfa`. For smart cards (multifactor certificate sign-in) add `,hwk+rsa+mfa`. Leave `LT_OIDC_STRONG_ACR` empty.

Keep the Conditional Access policy even though LendTrace checks the claims. Entra ID passes on `amr` values from an external MFA provider, so without the policy LendTrace would be trusting that provider's word. Microsoft does not document `max_age` for this endpoint; LendTrace also sends `prompt=login`, which it does document.

### Auth0

Auth0 cannot be used for privileged roles as it stands. Its ID token says that MFA happened but not which kind, and nothing in it shows that a PIN or fingerprint was checked. LendTrace rejects `LT_OIDC_STRONG_AMR=mfa` on its own for this reason. Other roles can sign in with Auth0. For privileged people, either:

- connect LendTrace straight to the Okta or Entra ID behind Auth0, if there is one, or
- give them LendTrace passkeys: list the institution in `LT_PASSKEY_TENANTS`, and read the warning about leavers above.

Do not write an Auth0 Action that adds a claim of your own unless you have confirmed that it can tell a verified passkey from everything else.

## Part 2: LendTrace passkeys

Set `LT_WEBAUTHN_ORIGIN` to the exact address of the site (`https://lendtrace.example.com`) and `LT_WEBAUTHN_RP_ID` to its host name (`lendtrace.example.com`). They never come from a request. **Choose the address before you invite anybody:** passkeys belong to the RP ID, so changing it later makes every passkey useless.

### Inviting people

The first administrator has nobody to invite them, so the operator does it once, with the site's own `DATABASE_URL` and `LT_MASTER_KEY`:

```
node scripts/passkey-invite.mjs --tenant hcb --name "Full Name" --role system_admin
```

**Do it twice: once for a system administrator and once for a compliance officer** (or a second administrator). Everything after that needs both of them.

After that, an administrator uses **Administration & Settings > Passkey sign-in**. They need administrator access (a written reason, 60 minutes) and can invite only into their own institution, with one role per person.

**Privileged roles need a second person.** An invitation into any role in the table above does nothing until another person who reviews access (a compliance officer or a system administrator) opens the same page and confirms it, within 24 hours. That person cannot be the one who made it or the one it is for, and can decline instead. The same goes for replacing a privileged person's lost passkeys. The database enforces this too. LendTrace sends no notice, so tell the second person yourself.

The link works once, for 60 minutes, counted from the confirmation if one is needed. LendTrace sends no email; the administrator passes the link on. **Whoever opens the link first gets the account**, so hand it over in person or on a call where you recognize the person.

### Losing a device

- People should add a second passkey right away under **My passkeys**, for example a security key kept in a drawer.
- A lost device with another passkey left: sign in, remove the lost one. This ends all your other sessions.
- No passkey left: an administrator chooses **Invite again**, and a second person confirms it if the role is privileged. The new passkey replaces all the old ones and ends every session. There is no other way back in.
- The only administrator lost everything: the operator runs the command above with `--tenant` and `--user PK-…`.

### Removing somebody

Use **Access reviews**, like for everyone else. It ends their sessions, stops their passkeys and cancels open invitations at once. See [ACCESS-REVIEWS.md](ACCESS-REVIEWS.md).

### Why there is no password

A password would add what this feature removes: something to phish, reuse, reset and leak. It would also need breached-password checks, a reset path and a second factor. The same goes for codes by text or email, which a fake site can ask for and pass on.

### What is checked

- **Device PIN, fingerprint or face** is required at every sign-in and enrolment, so a stolen security key alone is not enough.
- **Challenges** are random, stored as a hash, tied to the browser, valid for 5 minutes and used up by the first answer, right or wrong.
- **Origin and RP ID** must match the configured ones.
- **Signature counter:** must go up when the device uses one. If it goes back, the sign-in is refused and an entry appears in the administrator audit trail, because the key may have been copied. Many passkeys always send zero, and then this check says nothing.
- **Adding or removing** a passkey needs a sign-in in the last 10 minutes. The last passkey cannot be removed.
- **Monitoring:** every attempt is recorded, and repeated refusals, a new location or an unusual hour raise an alert, as for SSO.
- **Stored:** name, role, public key, device name you typed, and dates. No password, email, phone number or biometric data.

### Failed attempts

After five failures in a row there is a wait of 30 seconds, doubling to at most 15 minutes. It counts per network address, or per browser once that browser has signed in with a passkey. It never counts per person, so nobody can lock out somebody else by failing on purpose. Sign-in asks for no name, and every refusal reads the same, so it does not show who has an account.

What remains: while somebody on your office network is failing on purpose, a colleague using a **new** browser there may have to wait up to 15 minutes.

### Known limits

- Synced passkeys (iCloud Keychain, Google Password Manager and others) are accepted. They are as safe as the account that syncs them. LendTrace records whether a passkey is synced but does not verify the device's make or model.
- The person who makes an invitation sees the link and could open it themselves. The second person confirms that somebody should get the role, not who opens the link. Tell invited people to say so if their link was already used.
- The operator's command needs no second person, because whoever can run it already has the database. It is recorded as made by the operator. The database cannot tell the command from the website, which uses the same role, so the second person protects against a dishonest administrator, not against somebody who controls the application.
- **Invite again** for an underwriter or external examiner needs no second person. One administrator could use it to take over that person's account. It is in the audit trail, and the person's own passkeys and sessions stop working, so they notice.
- With only one person who reviews access, no privileged invitation can be confirmed. The operator has to create the second.
- A passkey person's role cannot be changed. Remove their access and invite them again as a new person.

## Test with your own phone, laptop or YubiKey

**On your laptop, no deployment needed.** With a local Postgres and the variables from the README:

```
export LT_WEBAUTHN_RP_ID=localhost LT_WEBAUTHN_ORIGIN=http://localhost:4173
npm run build && npm run serve
node scripts/passkey-invite.mjs --tenant hcb --name "Your Name" --role system_admin
node scripts/passkey-invite.mjs --tenant hcb --name "Second Person" --role compliance_officer
```

**With a phone** you need an https address, so use a deployment. Set the two variables to that deployment's exact address, redeploy, and run the invitation command against its database. The command needs the same `LT_MASTER_KEY` as the deployment.

Use the synthetic institution `hcb` and tick each line on every device you want to support:

- [ ] Open the link. Name, institution and role are right, and the address bar no longer shows the token.
- [ ] Create a passkey. The device asks for a PIN, fingerprint or face. Expect to be asked to set a PIN if a YubiKey has none.
- [ ] Sign in with it. No name is asked for.
- [ ] Open the same link again. It is refused.
- [ ] On the laptop, choose to use a phone, scan the QR code and sign in with the phone's passkey.
- [ ] Add a second passkey under **My passkeys**, remove the first, and check that the first no longer works. The device may still offer it; delete it there too.
- [ ] Invite somebody as executive. The link says it is waiting. Confirm it as the second person; now it works.
- [ ] Remove somebody in **Access reviews**. Their passkey no longer gets them in.
- [ ] Cancel the prompt. The page explains and lets you try again.
- [ ] For SSO: sign in as a privileged person with a password and a code. You are refused and told what to do. Then use a passkey or security key, and you get in.
- [ ] For SSO: sign in with an account that is only an underwriter. It works without a passkey.

## Automated tests

- `npm test` runs `tests/mfa.test.mjs`: claims, settings and, with a database, the passkey flows over HTTP, including monitoring, access reviews and the second person.
- `python3 tests/browser/mfa_browser.py` runs the passkey flows in Chrome with its virtual authenticator. It is not part of `npm test`.
- `server/selftest/mfa.js` checks the database rules.
