"""Refits every exported model from the raw loan facts with statsmodels formulas and compares with LendTrace's results.

Deliberately shares no code with src/data/stats: the sample rules and design are written again from
docs/FAIR-LENDING-METHODS.md. Usage: python crosscheck.py <folder written by export_rows.mjs>
"""
import json, pathlib, sys
import numpy as np, pandas as pd, statsmodels.formula.api as smf
from scipy.special import expit
from statsmodels.stats.multitest import multipletests

folder = pathlib.Path(sys.argv[1]); TOL = 2e-5  # stored values carry 6 significant digits
GROUPS = dict(cohort=["Cohort A", "Cohort B", "Cohort C"], ageBand=["Under 40", "40–61", "62+"], sex=["Female", "Male"])
TERMS = dict(score="score", dti="dti", ltv="ltv0", delinq24="delinq24", utilization="utilization", thin_file="thin", income="lincome", employment="employmentYears",
             product="C(product)", amount="lamount", term="termMonths", channel="C(channel)", period="C(quarter)", branch="C(branch)", residence="residenceYears")
worst, checked = 0.0, 0


def compare(label, ours, ref):
    global worst, checked
    err = abs(ours - ref) / max(abs(ref), 1e-9); worst = max(worst, err); checked += 1
    if err > TOL: print("MISMATCH", label, ours, ref, err)


for run in json.loads((folder / "runs.json").read_text()):
    p, f = run["params"], run["params"]["filters"]; d = pd.DataFrame(json.loads((folder / f"{run['tenant']}.json").read_text()))
    at = pd.to_datetime(d.appAt, unit="ms")
    d["quarter"] = at.dt.year.astype(str) + "Q" + at.dt.quarter.astype(str); d["thin"] = d.thinFile.astype(float)
    d["ltv0"] = np.where(d["product"].isin(["mortgage", "heloc"]), d.ltv.astype(float), 0.0) - 75 * d["product"].isin(["mortgage", "heloc"])
    d["lincome"], d["lamount"] = np.log(d.income), np.log(d.amount); d["band"] = pd.cut(d.score, [0, 620, 660, 700, 740, 999], right=False).astype(str)
    if f["product"]: d = d[d["product"] == f["product"]]
    if f["branch"]: d = d[d.branch == f["branch"]]
    if f["from"]: d = d[pd.to_datetime(d.appAt, unit="ms") >= f["from"]]
    if f["to"]: d = d[pd.to_datetime(d.appAt, unit="ms") < pd.Timestamp(f["to"]) + pd.Timedelta(days=1)]
    ps, ours = [], []
    for m in run["results"]["models"]:
        attr, ref = m["attribute"], m["reference"]
        if m["status"] != "estimated": print("  skipped (not estimable):", run["tenant"], m["key"], m["reason"]["code"]); continue
        if m["outcome"] == "denial": s = d[d.final.isin(["approved", "declined"])].assign(y=lambda x: (x.final == "declined") * 1.0)
        elif m["outcome"] == "ai_denial": s = d[(d.final != "pending") & d.aiRec.isin(["approve", "decline"])].assign(y=lambda x: (x.aiRec == "decline") * 1.0)
        else: s = d[d.final.isin(["approved"] + (["counteroffer"] if p["counteroffers"] == "approved" else [])) & d.apr.notna()].assign(y=lambda x: x.apr.astype(float))
        gone = [c["group"] for c in m["comparisons"] if c["status"] != "estimated"]; keep = [g for g in GROUPS[attr] if g not in gone]
        s = s[s[attr].isin(keep)]
        for x in m["dropped"]:  # categories in which every application had the same outcome
            if x["reason"] in ("level_same_outcome", "level_single_row"): raise SystemExit("spec drops a category; extend the cross-check: " + str(x))
        terms = [("C(band)" if c == "score" and p["scoreForm"] == "bands" else TERMS[c]) for c in p["controls"]]
        cols = {"C(product)": "product", "C(channel)": "channel", "C(quarter)": "quarter", "C(branch)": "branch", "C(band)": "band"}
        terms = [t for t in terms if s[cols.get(t, t)].nunique() > 1]; g = f"C({attr}, Treatment('{ref}'))"
        model = (smf.logit if m["kind"] == "logit" else smf.ols)("y ~ " + " + ".join(terms + [g]), s)
        r = model.fit(method="newton", maxiter=200, tol=1e-14, disp=0) if m["kind"] == "logit" else model.fit(cov_type="HC3", use_t=True)
        assert int(r.nobs) == m["n"], (m["key"], r.nobs, m["n"])
        compare(m["key"] + " fit", m["pseudoR2"] if m["kind"] == "logit" else m["r2"], r.prsquared if m["kind"] == "logit" else r.rsquared)
        X, names, V = model.exog, model.exog_names, r.cov_params().to_numpy(); b = r.params.to_numpy(); gi = [i for i, n in enumerate(names) if n.startswith(g)]
        for c in m["comparisons"]:
            if c["status"] != "estimated": continue
            i = names.index(f"{g}[T.{c['group']}]"); k = f"{run['tenant']} {m['key']} {c['group']}"; ci = r.conf_int().to_numpy()[i]
            compare(k + " coef", c["coef"], b[i]); compare(k + " se", c["se"], r.bse.iloc[i]); compare(k + " p", c["p"], r.pvalues.iloc[i])
            if m["kind"] == "logit":
                compare(k + " OR lo", c["orLo"], np.exp(ci[0])); compare(k + " OR hi", c["orHi"], np.exp(ci[1]))
                X0 = X.copy(); X0[:, gi] = 0; X1 = X0.copy(); X1[:, i] = 1; q1, q0 = expit(X1 @ b), expit(X0 @ b)
                J = ((q1 * (1 - q1))[:, None] * X1 - (q0 * (1 - q0))[:, None] * X0).mean(0)
                compare(k + " effect", c["effect"], 100 * (q1 - q0).mean()); compare(k + " effect se", c["effectSe"], 100 * np.sqrt(J @ V @ J))
            else:
                compare(k + " bp lo", c["effectLo"], 100 * ci[0]); compare(k + " bp hi", c["effectHi"], 100 * ci[1])
            ps.append(r.pvalues.iloc[i]); ours.append((k, c["pAdj"]))
    for (k, a), q in zip(ours, multipletests(ps, method="fdr_bh")[1]): compare(k + " adjusted p", a, q)
print(f"{checked} values compared; largest relative difference {worst:.2e} (tolerance {TOL:.0e})")
sys.exit(int(worst > TOL))
