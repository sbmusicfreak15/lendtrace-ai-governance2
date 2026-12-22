# Sign-in monitoring and access reviews

Both are in Administration: **Sign-in activity** and **Access reviews**. Compliance, audit and system administrators can read them. Starting or deciding a review, removing or restoring access, and closing a sign-in alert need the permission "Review and remove people's access" (compliance officer, system administrator) and active administrator access: a written reason, good for 60 minutes. These actions, and refused attempts at them, go to the admin audit trail.

## What is recorded for each sign-in attempt

Time, result, a reason code, the method, the country and region Vercel derives from the address, and keyed hashes of the IP address, browser family and account. Not recorded: the IP address, the browser string, or the name of anyone who was refused. The hashes use keys derived from `LT_MASTER_KEY`, so equal values can be matched but not turned back without it.

Attempts are append-only and kept for 180 days (`lt.retention_policies`, an illustrative default). The daily job deletes older ones.

**Passkeys** are recorded the same way, with the reason a sign-in was refused, for example no PIN or fingerprint, or another website. A refusal counts for the person the passkey belongs to, but the record does not name them, because nothing was proved. Attempts with an unknown or removed passkey, or with a bad invitation link, cannot be tied to an institution: they count towards the service-wide alert and do not appear on this page.

**Not visible to LendTrace:** wrong passwords and failed MFA at an identity provider. They happen at the identity provider and never reach LendTrace, so watch the provider's own log for them. A sign-in that is started and abandoned is not recorded either. When one address goes over the rate limit, one record a minute is kept.

Recording happens after the response is sent. If it fails, the sign-in still works, and the failure is logged and counted as a server error.

## What raises an alert

| Alert | Rule | Closes |
|---|---|---|
| Repeated refused sign-ins for one account | 5 in 15 minutes | By itself after 15 quiet minutes, at the next check |
| Many refused sign-ins (whole service) | 20 in 10 minutes. One account's burst counts at most 5 | By itself |
| Sign-in from a new location | A country or region that person has not used in 90 days | When a reviewer marks it reviewed |
| Sign-in at an unusual hour | More than 2 hours from any time of day that person has used in 90 days | When a reviewer marks it reviewed |
| Access review is overdue | 92 days after the last completed review, or an open review past its 14 days | When a review is completed |

**The location and hour checks need history first.** Location starts after 3 earlier sign-ins with a known location. The hour check starts after 10 sign-ins over at least 14 days. Before that nothing is flagged, and the page shows how many people have enough history. Expect false alarms from travel, VPNs and mobile networks: these are prompts to ask the person, not evidence. Neither check blocks a sign-in.

They never run for demo people, who are shared by many visitors. Refused demo sign-ins are counted apart from real ones. A burst of them opens an alert of its own that is shown in the demo and never sent to the webhook, shown to the institution's own people or exported. The same goes for failed connector jobs from the demo's test notifications.

## Running a quarterly review

1. **Start a review.** It lists everyone with access at that moment. For people who sign in with a passkey it shows their passkeys and any open invitation, including people who were invited but have not signed in yet. One review can be open at a time.
2. **Decide on each person:** confirm the role or remove it, with a note. A decision is final for that entry.
3. **Get a second reviewer for your own entry.** Nobody can decide on themselves. An institution therefore needs two people with the permission; with only one, a review cannot be completed.
4. **Complete it** once everyone has a decision and the list matches the present (see below). The record then gets a SHA-256 fingerprint and cannot change.
5. **Export** CSV or PDF for examiners.

The rules in steps 1 to 4 are enforced by the database as well as by the application.

### When access changes while a review is open

Completion compares the list with who has access at that moment: people, roles, passkeys and invitations. The page shows any difference as soon as it is loaded, and **Update the list** adds it.

| What changed | What happens |
|---|---|
| Someone has another role | A new entry with the new role. It needs its own decision, even if the old one was confirmed |
| Someone signed in or was invited for the first time | A new entry that needs a decision |
| A passkey was added or removed, or an invitation was made, confirmed, used or ended | A new entry that needs a decision. Using a passkey does not count as a change |
| Access was restored after a removal | A new entry that needs a decision |
| Someone can no longer get in: removed outside the review, or their invitation ended unused | A new entry that needs no decision. The removal has its own record |

The earlier entry and its decision stay on record as replaced. Both exports show them, with the reason for each new entry and whether the review was compared at completion. Reviews completed before this check existed say that they were not.

If someone's access changes while a reviewer has the page open, a decision on the outdated entry is not saved. The page says so and shows the new entry. The database refuses completion while any difference is left, and holds back sign-ins and other access changes for the instant in which it compares.

### What removal does

The person's sessions end in the same step, and the database refuses them any new session, in any role, until a reviewer restores access. It can also be done outside a review, on the day someone leaves. For people who sign in with a passkey it also stops their passkeys and cancels every open invitation for them or made by them. Restoring access makes the same passkeys work again, so if a device was lost or taken, use **Invite again** afterwards instead: that replaces them.

**For people who use your organization's account, it works in LendTrace only.** The identity provider remains the source of truth for who belongs to which group. Take the person out of the group there too. If you do only that, they cannot sign in again, but a session that is already open lasts until it expires (15 minutes idle, 8 hours at most): remove them here as well to end it at once.

### What a review does not cover

- People in an access group who have never signed in. LendTrace does not read group membership; compare with the provider's own list. The review shows which groups grant a role.
- API keys. List them with `SELECT prefix, role, label, last_used_at, revoked_at FROM lt.api_keys`.
- Accounts at Vercel, Neon and GitHub.
- A role changed at the identity provider when the person has not signed in since. LendTrace learns the new role at their next sign-in. A session already open keeps its old role until it ends, 8 hours at most.
- Changes after completion. They are in the next review.

Names and roles are as of each person's latest sign-in.

## Demo

A demo visitor reviews the synthetic staff list. Reviews, removals and sign-in activity belong to that visit alone: other visitors neither see nor feel them, and a new visit starts clean.
