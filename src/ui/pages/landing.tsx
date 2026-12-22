import { Logo, Icon } from "../components";
import { demoSignIn, getAuth, refreshAuth, useAuth } from "../auth";

/** One click into the demo. A visitor who is already signed in keeps their session; the tour starts from the compliance officer. */
async function go(tour: boolean) {
  try { localStorage.setItem("lendtrace.tour", JSON.stringify(tour)); localStorage.setItem("lendtrace.tourStep", "0"); } catch { /* ignore */ }
  await refreshAuth();
  const { session, demo } = getAuth();
  try { if (demo && (!session || (tour && session.isDemo))) await demoSignIn({ tenant: "crfcu", role: "compliance_officer" }); }
  catch { /* the app shows the sign-in page */ }
  location.hash = "#/app";
}

export function Landing() {
  const auth = useAuth();
  return (
    <div className="landing">
      <header className="l-nav"><a className="brand light" href="#/"><Logo size={30} /><div><strong>LendTrace</strong><span>AI governance for lenders</span></div></a><nav>{[["problem", "Problem"], ["product", "Product"], ["how", "How it works"], ["trust", "Trust"]].map(([id, label]) => <a key={id} href={"#" + id} onClick={(e) => { e.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>{label}</a>)}<a href="#/docs/api">API</a></nav>{!auth.session && <a className="l-signin" href="#/signin">Sign in</a>}<button className="btn btn-primary" onClick={() => go(false)}>{auth.session ? "Open LendTrace" : "Launch demo"}</button></header>
      <section className="hero">
        <div className="hero-in">
          <div className="eyebrow light">Independent AI governance, audit & fair lending oversight</div>
          <h1>A flight recorder for AI in lending.</h1>
          <p className="lead">LendTrace gives credit unions, community banks and consumer lenders an independent system of record for how AI influenced each decision, how people intervened, which policy applied — and what evidence exists when a decision is challenged.</p>
          <div className="row gap-s wrap"><button className="btn btn-primary btn-lg" onClick={() => go(true)}><Icon name="compass" /> Start the guided demo</button><button className="btn btn-light btn-lg" onClick={() => go(false)}>Explore the workspace</button></div>
          <p className="hero-note">Demo workspace with 5,000 synthetic applications and ~31,000 hash-chained events. No account needed. No real data.</p>
        </div>
        <div className="hero-card" aria-hidden="true">
          <div className="hc-h"><span>LN-DEMO-1001 • Auto loan</span><span className="hc-ok">Integrity verified</span></div>
          {[["9:00 AM", "Application received", "LOS"], ["9:01 AM", "AI recommended DECLINE", "UnderwriteIQ v2.4 • DTI 52%"], ["9:04 AM", "Policy evaluated", "Consumer Lending v3.2 • max DTI 45%"], ["10:15 AM", "Human review — upheld", "Underwriter, rationale recorded"], ["10:22 AM", "Final decision: DECLINED", "Reason: DTI too high"], ["10:30 AM", "Adverse action notice", "Reasons match decision ✓"]].map(([t, a, b]) => <div key={t} className="hc-row"><span className="hc-t">{t}</span><span className="hc-dot" /><div><strong>{a}</strong><em>{b}</em></div></div>)}
          <div className="hc-f"><span>SHA-256 a3f9…c21e</span><span>prev 77b0…9d04</span></div>
        </div>
      </section>
      <section id="problem" className="l-sec">
        <div className="l-2">
          <div><div className="eyebrow">The problem</div><h2>Years later, a borrower alleges the algorithm discriminated. Can you prove what happened?</h2><p>Evidence is scattered across the loan origination system, the model vendor, employee notes, policy binders and vendor files. Institutions struggle to show which model and version ran, what it recommended, whether a person reviewed or overrode it — and whether similar applicants were treated alike.</p><p className="muted">Existing lending and consumer protection laws — ECOA and Regulation B, FCRA, the Fair Housing Act, GLBA and supervisory expectations — apply whether or not AI is involved.</p></div>
          <ul className="qs">{["Was AI involved — which model and version?", "What did it receive and recommend, and why (where documented)?", "Did a human review or override it, with what justification and authority?", "Which lending policy version was in effect?", "Were similarly situated applicants treated comparably?", "Did the adverse action notice reflect the actual reasons?", "Is the record complete and unaltered?"].map((q) => <li key={q}><Icon name="check" size={16} />{q}</li>)}</ul>
        </div>
      </section>
      <section id="product" className="l-sec alt">
        <div className="eyebrow">The product</div><h2>One governance layer beside the systems you already run</h2>
        <div className="feat">{[["ledger", "AI activity ledger", "Append-only, hash-chained events with model version, inputs/outputs by secure reference, reason codes, policy version, provenance and coverage."], ["loans", "Decision reconstruction", "Chronological timelines that separate known facts, documented rationale, manual attestations and missing evidence. Never re-runs today's model."], ["oversight", "Human oversight", "Override direction, documentation, authority and reviewer patterns — with investigations, not accusations."], ["fairness", "Fair lending intelligence", "Cohort comparisons at AI and final stages, denominators, ratios, significance, small-sample warnings and controlled comparisons."], ["adverse", "Adverse action review", "Flags notices whose reasons, timing or delivery don't match the recorded decision."], ["complaints", "Investigation center", "Nine-stage complaint lifecycle, comparables, findings, corrective action and a downloadable evidence package."], ["model", "Model risk", "Version comparisons, stability indicators, simulated outcome performance and a synthetic testing sandbox."], ["inventory", "AI inventory & vendors", "Registry of AI systems, approved and prohibited uses, risk tiers, validation and vendor documentation."], ["policy", "Policy versioning", "Every decision stays linked to the policy version in effect when it was made."]].map(([i, t, d]) => <div key={t} className="feat-i"><div className="feat-ic"><Icon name={i} size={20} /></div><h3>{t}</h3><p>{d}</p></div>)}</div>
      </section>
      <section id="how" className="l-sec">
        <div className="eyebrow">How it works</div><h2>Collect what can be observed. Distinguish evidence from inference.</h2>
        <div className="flow">{["LOS / AUS events", "AI vendor outputs", "Staff reviews & attestations", "Validation & dedupe", "Hash-chained ledger", "Analytics, cases & reports"].map((x, i) => <div key={x} className="flow-i"><span>{i + 1}</span>{x}</div>)}</div>
        <p className="muted center">Authenticated APIs, webhooks, CSV/JSON imports and manual attestations. LendTrace never claims to observe systems that are not connected.</p>
      </section>
      <section id="trust" className="l-sec alt">
        <div className="l-2"><div><div className="eyebrow">Built for scrutiny</div><h2>Designed to find problems — not just defend decisions</h2><p>Disparities are labeled as review signals for qualified people. Drafted complaint responses never claim the institution acted lawfully when the evidence doesn't support it. Missing evidence is shown, not filled in.</p></div>
          <ul className="qs neutral">{["Synthetic data only — no real borrower information", "Simulated integrations, clearly labeled", "Tamper-evident hashing, not immutable storage", "Not legal advice, not a compliance certification", "A governance and evidence tool — not a replacement for compliance staff, counsel or independent model validation"].map((q) => <li key={q}><Icon name="lock" size={15} />{q}</li>)}</ul></div>
      </section>
      <section className="cta"><h2>See a challenged decision reconstructed in under five minutes.</h2><button className="btn btn-primary btn-lg" onClick={() => go(true)}><Icon name="compass" /> Start the guided demo</button></section>
      <footer className="l-foot"><Logo size={20} /><span>LendTrace — portfolio prototype. Working name; trademark and domain availability unverified. All institutions, people, vendors and applicants are fictional.</span><a href="#/status">Service status</a></footer>
    </div>
  );
}
