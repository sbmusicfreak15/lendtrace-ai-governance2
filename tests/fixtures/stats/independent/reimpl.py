"""Independent re-implementation from docs/FAIR-LENDING-METHODS.md and the database rows, by the review agent, written before
reading the TypeScript. Kept as it was written, apart from the database connection: it shares no code with the product, so
do not "fix" it to match. Decisions the notes left open are marked OPEN (both are now stated in section 3 of the notes).
Reads the synthetic rows from DATABASE_URL, which must be a local database."""
import json, os, sys, warnings
import numpy as np, pandas as pd, psycopg2, statsmodels.api as sm
from scipy import stats
from urllib.parse import urlsplit
warnings.filterwarnings("ignore")
REFS = {"cohort": "Cohort A", "ageBand": "40–61", "sex": "Male"}
COL = {"cohort": "cohort", "ageBand": "age_band", "sex": "sex"}
DEFAULT = ["score", "dti", "ltv", "delinq24", "utilization", "thinFile", "income", "employmentYears", "product", "amount", "term", "channel", "quarter"]

def load(tenant):
    url = os.environ.get("DATABASE_URL", "")
    if urlsplit(url).hostname not in ("localhost", "127.0.0.1", "::1"): sys.exit("DATABASE_URL must point to a local database")
    c = psycopg2.connect(url)
    q = """select a.loan_id, a.doc ad, d.doc dd, d.ai_recommendation ai, d.final_outcome fin, m.cohort, m.age_band, m.sex
           from lt.ds_applications a join lt.ds_decisions d using (tenant_id, loan_id) join lt.ds_monitoring m using (tenant_id, loan_id) where tenant_id = %s order by loan_id"""
    cur = c.cursor(); cur.execute(q, (tenant,)); rows = cur.fetchall(); out = []
    for lid, a, d, ai, fin, co, ag, sx in rows:
        t = pd.Timestamp(a["appAt"], unit="ms")
        out.append(dict(id=lid, t=a["appAt"], product=a["product"], branch=a["branch"], channel=a["channel"], quarter=f"{t.year}Q{t.quarter}",
            score=a["score"], dti=a["dti"], ltv=a.get("ltv") if a["product"] in ("mortgage", "heloc") else 0.0, delinq24=a["delinq24"], utilization=a["utilization"], thinFile=float(a["thinFile"]),
            income=np.log(a["income"]), employmentYears=a["employmentYears"], amount=np.log(a["amount"]), term=a["termMonths"], residenceYears=a["residenceYears"],
            policy=float(not d["policyPass"]), aiScore=d.get("aiScore"), aiRec=ai, final=fin, apr=d.get("apr"), recApr=d.get("recApr"),
            override=float("overrideId" in d and d["overrideId"] is not None), exception=float(d["exceptionRequested"]), reviewed=float(d["reviewRequired"]),
            cohort=co, age_band=ag, sex=sx))
    return pd.DataFrame(out)

CAT = {"product", "channel", "quarter", "branch", "aiRec", "band"}; BIN = {"thinFile", "policy", "override", "exception", "reviewed"}
def fit(df, outcome, attr, controls=DEFAULT, co="exclude", ref=None, product=None, branch=None, frm=None, to=None, drop=()):
    d = df
    if product: d = d[d["product"] == product]
    if branch: d = d[d["branch"] == branch]
    if frm: d = d[d.t >= pd.Timestamp(frm).value // 10**6]
    if to: d = d[d.t < (pd.Timestamp(to) + pd.Timedelta(days=1)).value // 10**6]
    g = COL[attr]; ref = ref or REFS[attr]; info = {"selected": len(d)}
    if outcome == "ai": d = d[(d["final"] != "pending") & d.aiRec.isin(["approve", "decline"])].copy(); d["y"] = (d.aiRec == "decline").astype(float)
    else:
        app = ["approved"] + (["counteroffer"] if co == "approved" else []); den = ["declined"] + (["counteroffer"] if co == "denied" else [])
        if outcome == "apr": d = d[d["final"].isin(app)].copy(); d = d[d.apr.notna()]; d["y"] = d.apr.astype(float)
        else: d = d[d["final"].isin(app + den)].copy(); d["y"] = d["final"].isin(den).astype(float)
    np_ = d[d[g] == "Not provided"]; info["not_provided"] = (len(np_), float(np_.y.mean()) if len(np_) else None)
    d = d[(d[g] != "Not provided") & ~d[g].isin(list(drop))]; use = [c for c in controls if c in d.columns]
    d = d.dropna(subset=use)
    # a category with one outcome only (logit), or a single row (APR); repeat until stable (OPEN: order and repetition)
    while True:
        n0 = len(d)
        for c in [c for c in use if (c in CAT or c in BIN) and d[c].nunique() > 1]:
            a = d.groupby(c).y.agg(["mean", "size"]); bad = a.index[(a["size"] == 1)] if outcome == "apr" else a.index[(a["mean"] == 0) | (a["mean"] == 1)]
            d = d[~d[c].isin(bad)]
        if len(d) == n0: break
    levels = [ref] + sorted(x for x in d[g].unique() if x != ref)
    X = {f"g:{l}": (d[g] == l).astype(float) for l in levels[1:]}
    for c in use:
        if c in CAT:
            for l in sorted(d[c].unique())[1:]: X[f"{c}:{l}"] = (d[c] == l).astype(float)
        else: X[c] = d[c].astype(float)
    X = pd.DataFrame(X, index=d.index); X = X[[c for c in X if X[c].nunique() > 1 or c.startswith("g:")]]
    # drop redundant controls, last first
    M = sm.add_constant(X)
    while np.linalg.matrix_rank((M / np.sqrt((M ** 2).sum())).values) < M.shape[1]:
        for c in reversed([c for c in M.columns if c != "const" and not c.startswith("g:")]):
            if np.linalg.matrix_rank((M.drop(columns=c) / np.sqrt((M.drop(columns=c) ** 2).sum())).values) == np.linalg.matrix_rank((M / np.sqrt((M ** 2).sum())).values): M = M.drop(columns=c); break
    cont = [c for c in M if c != "const" and M[c].nunique() > 2]; Z = M.copy(); Z[cont] = (Z[cont] - Z[cont].mean()) / Z[cont].std()  # conditioning only; group terms are invariant
    info.update(n=len(d), k=M.shape[1], levels={l: (int((d[g] == l).sum()), float(d.y[d[g] == l].mean())) for l in levels}); out = []
    if outcome == "apr":
        r = sm.OLS(d.y, Z).fit(cov_type="HC3", use_t=True); info["params"] = r.params; info["Z"] = Z
        for l in levels[1:]:
            b, se = r.params[f"g:{l}"] * 100, r.bse[f"g:{l}"] * 100; t = stats.t.ppf(.975, r.df_resid)
            out.append(dict(outcome=outcome, attr=attr, level=l, est=b, se=se, lo=b - t * se, hi=b + t * se, p=r.pvalues[f"g:{l}"]))
    else:
        r = sm.Logit(d.y, Z).fit(disp=0, method="newton", tol=1e-13, maxiter=200); V = r.cov_params().values; B = r.params.values; cols = list(Z.columns)
        info["events"] = int(d.y.sum())
        for l in levels[1:]:
            j = cols.index(f"g:{l}"); b, se = B[j], np.sqrt(V[j, j]); G = [cols.index(f"g:{x}") for x in levels[1:]]
            X0 = Z.values.copy(); X0[:, G] = 0; X1 = X0.copy(); X1[:, j] = 1; p0, p1 = (1 / (1 + np.exp(-x @ B)) for x in (X0, X1))
            grad = ((p1 * (1 - p1))[:, None] * X1 - (p0 * (1 - p0))[:, None] * X0).mean(0); ame = (p1 - p0).mean(); ase = np.sqrt(grad @ V @ grad)
            out.append(dict(outcome=outcome, attr=attr, level=l, est=np.exp(b), b=b, se=se, lo=np.exp(b - 1.959963984540054 * se), hi=np.exp(b + 1.959963984540054 * se), p=2 * stats.norm.sf(abs(b / se)), ame=ame * 100, ame_se=ase * 100, ame_lo=(ame - 1.959963984540054 * ase) * 100, ame_hi=(ame + 1.959963984540054 * ase) * 100))
    return out, info

def bh(p):
    p = np.asarray(p); m = len(p); o = np.argsort(p); q = np.minimum.accumulate((p[o] * m / np.arange(1, m + 1))[::-1])[::-1]; r = np.empty(m); r[o] = np.minimum(q, 1); return r
def run(df, outcomes, attrs, **kw):
    out, infos = [], {}
    for o in outcomes:
        for a in attrs:
            r, i = fit(df, o, a, **kw); out += r; infos[(o, a)] = i
    for r, q in zip(out, bh([r["p"] for r in out])): r["q"] = q
    return out, infos
if __name__ == "__main__":
    df = load("crfcu"); out, infos = run(df, ["ai", "final", "apr"], ["cohort", "ageBand", "sex"])
    for k, i in infos.items(): print(k, {x: i[x] for x in ("selected", "n", "k", "not_provided", "levels")}, i.get("events"))
    print(pd.DataFrame(out)[["outcome", "attr", "level", "est", "lo", "hi", "ame", "ame_se", "p", "q"]].round(4).to_string())
