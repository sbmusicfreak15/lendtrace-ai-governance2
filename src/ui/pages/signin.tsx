// Sign-in page: the organization's account when single sign-on is set up, and one-click demo personas.
import { useState } from "react";
import { DEMO_USER_FOR_ROLE, INSTITUTIONS, ROLES, empById } from "../../data/reference";
import type { RoleId } from "../../data/types";
import { demoSignIn, refreshAuth, ssoSignIn, useAuth } from "../auth";
import { Btn, Callout, Logo, Mono, Select } from "../components";
import { PasskeySignIn, StrongMfaHelp } from "./passkeys";

const MESSAGES: Record<string, string> = {
  not_assigned: "Your account signed in, but it is not in a group that has access to LendTrace. Ask your administrator to add you to one.",
  groups_missing: "Your account signed in, but your organization's sign-in did not send your groups, so LendTrace cannot tell which role you have. Ask your administrator to check the groups claim.",
  ambiguous_groups: "Your account is in more than one LendTrace group with different roles. Ask your administrator to leave you in one.",
  unknown_institution: "Your group points to an institution that is not set up in LendTrace. Ask your administrator to check the group map.",
  sign_in_expired: "That sign-in link was already used, took longer than 10 minutes or was opened in another browser. Start again.",
  verification_failed: "LendTrace could not verify the answer from your organization's sign-in, so you were not signed in. Try again; if it keeps happening, tell your administrator.",
  provider_denied: "The sign-in was cancelled.",
  provider_error: "Your organization's sign-in reported an error. Try again or contact your administrator.",
  provider_unreachable: "Your organization's sign-in could not be reached. Try again in a minute.",
  access_removed: "Your access to LendTrace was removed by your institution. If that is a mistake, ask someone who reviews access to restore it.",
  strong_mfa_required: "Your role in LendTrace needs a phishing-resistant sign-in (a passkey or security key), and your organization's sign-in did not show that you used one.",
  strong_mfa_unmet: "Your organization's sign-in could not complete the passkey or security key step that your role in LendTrace needs.",
  strong_mfa_stale: "Your role in LendTrace needs a recent sign-in, and your organization's sign-in still used an older one.",
  strong_mfa_no_time: "Your role in LendTrace needs a recent sign-in, and your organization's sign-in did not say when you last signed in.",
  strong_mfa_not_configured: "Your role in LendTrace needs a phishing-resistant sign-in, and this site is not set up to check for one yet. Your administrator needs to finish the setup.",
  rate_limited: "Too many sign-in attempts. Wait a minute and try again.",
  sso_not_configured: "Single sign-on is not set up on this site.",
};

export function SignInPage({ next = "/app", error, reference }: { next?: string; error?: string; reference?: string }) {
  const auth = useAuth();
  const [inst, setInst] = useState("crfcu"); const [busy, setBusy] = useState(""); const [err, setErr] = useState("");
  const enter = async (role: RoleId) => {
    setBusy(role); setErr("");
    try { await demoSignIn({ tenant: inst, role }); location.hash = "#" + (role === "external_examiner" ? "/app/reports?tab=exam-room" : next); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(""); }
  };
  return <div className="signin"><main className="signin-card">
    <a className="signin-brand" href="#/"><Logo size={32} /><strong>LendTrace</strong></a>
    <h1>Sign in</h1>
    {error && <Callout tone="danger" title="You are not signed in">{MESSAGES[error] ?? "The sign-in did not complete. Try again."}{reference && <div className="xs muted">Reference <Mono>{reference.slice(0, 60)}</Mono></div>}</Callout>}
    {error && <StrongMfaHelp code={error} next={next} />}
    {!error && auth.ended && <Callout tone="info" title="Your session ended">Sessions end after 15 minutes without activity and after 8 hours in total. Sign in to pick up where you left off.</Callout>}
    {err && <Callout tone="danger">{err}</Callout>}
    {auth.status === "error" && <Callout tone="danger" title="Sign-in is unavailable">{auth.error} <Btn size="sm" onClick={() => void refreshAuth()}>Retry</Btn></Callout>}
    {auth.sso.configured && <section><Btn kind="primary" onClick={() => ssoSignIn("/#" + next)}>Sign in with your organization's account</Btn></section>}
    {auth.passkeys.configured && <PasskeySignIn next={next} />}
    {auth.demo && <section>
      <h2>Try the demo</h2>
      <p className="muted sm">Pick a person to explore as. Everyone and everything here is synthetic. No account or password. Demo people sign in without MFA, so they can only reach the two synthetic institutions and never manage real people.</p>
      <label className="field"><span className="field-l">Institution</span><Select value={inst} onChange={setInst} options={INSTITUTIONS.map((i) => ({ value: i.id, label: i.name + " (synthetic)" }))} /></label>
      <div className="personas">{ROLES.map((r) => <button key={r.id} className="role-i" disabled={!!busy} onClick={() => void enter(r.id)}><strong>{r.label}{busy === r.id ? ", signing in…" : ""}</strong><span>{empById(DEMO_USER_FOR_ROLE[r.id])?.name}. {r.blurb}</span></button>)}</div>
    </section>}
    {auth.status === "ready" && !auth.sso.configured && <p className="muted xs">Single sign-on is not set up on this site.{auth.sso.problems.length > 0 && <> To fix: {auth.sso.problems.join("; ")}.</>}{auth.passkeys.problems.length > 0 && <> Passkeys need fixing: {auth.passkeys.problems.join("; ")}.</>}{!auth.demo && !auth.passkeys.configured && " Demo sign-in is off too, so nobody can sign in yet."}</p>}
    <p className="xs muted"><a href="#/">About LendTrace</a></p>
  </main></div>;
}
