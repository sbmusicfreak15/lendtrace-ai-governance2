"""Writes reference.json: known answers for src/data/stats, computed with statsmodels and SciPy.

    pip install -r tests/fixtures/stats/requirements.txt
    python tests/fixtures/stats/generate_fixtures.py

Everything is synthetic (fixed NumPy seed) except two public teaching datasets that ship with statsmodels:
Spector and Mazzeo (logit example in Greene, Econometric Analysis) and Longley (NIST StRD linear regression reference).
"""
import json, pathlib, platform
import numpy as np, scipy, statsmodels, statsmodels.api as sm
from scipy import stats
from scipy.special import expit
from statsmodels.stats.multitest import multipletests
from statsmodels.stats.outliers_influence import variance_inflation_factor

L = lambda a: np.asarray(a, dtype=float).tolist()
rng = np.random.default_rng(20261222)
n = 420

# ---- fixed synthetic design: intercept, two continuous, one binary, one 3-level factor, one 3-level group (last two columns)
x1 = np.round(rng.normal(0, 1, n), 4); x2 = np.round(rng.normal(0, 1, n) + 0.4 * x1, 4)
b = (rng.random(n) < 0.3).astype(float); f = rng.integers(0, 3, n); g = rng.choice(3, n, p=[0.5, 0.3, 0.2])
X = np.column_stack([np.ones(n), x1, x2, b, f == 1, f == 2, g == 1, g == 2]).astype(float)
y = (rng.random(n) < expit(X @ np.array([-0.4, -0.9, 0.5, 0.6, 0.3, -0.5, 0.7, 0.1]))).astype(float)
z = np.round(8 + X[:, 1:] @ np.array([-0.5, 0.2, 0.1, 0.4, 0.9, 0.12, 0.0]) + rng.normal(0, 1, n) * (0.3 + 0.4 * np.abs(x1)), 4)


def logit(X, y):
    return sm.Logit(y, X).fit(method="newton", maxiter=200, tol=1e-14, disp=0)


def logit_ref(X, y):
    r = logit(X, y)
    # statsmodels fits the intercept-only model iteratively (good to about 1e-9); its likelihood has an exact closed form
    m = float(np.mean(y)); llnull = len(y) * (m * np.log(m) + (1 - m) * np.log(1 - m)); assert abs(llnull / r.llnull - 1) < 1e-7
    return dict(X=L(X), y=L(y), params=L(r.params), bse=L(r.bse), pvalues=L(r.pvalues), cov=L(r.cov_params()), llf=r.llf, llnull=float(llnull), prsquared=float(1 - r.llf / llnull))


def ols_ref(X, y):
    r = sm.OLS(y, X).fit(cov_type="HC3", use_t=True)
    return dict(X=L(X), y=L(y), params=L(r.params), bse=L(r.bse), pvalues=L(r.pvalues), conf_int=L(r.conf_int(0.05)), rsquared=r.rsquared, rsquared_adj=r.rsquared_adj,
                sigma=float(np.sqrt(np.sum((y - X @ np.asarray(r.params)) ** 2) / r.df_resid)))


# ---- marginal effects. statsmodels' dummy=True effect equals ours when the factor has two levels.
two = g != 2; X2 = X[two][:, :7]; r2 = logit(X2, y[two]); me = r2.get_margeff(at="overall", dummy=True)
# With three levels, statsmodels leaves the other dummy at its observed value. The reference below resets the whole factor
# to the reference level first (as R's marginaleffects and Stata's margins do), using statsmodels' estimates and covariance.
r = logit(X, y); beta, V = np.asarray(r.params), np.asarray(r.cov_params())


def ame(target, factor):
    X0 = X.copy(); X0[:, factor] = 0; X1 = X0.copy(); X1[:, target] = 1
    p1, p0 = expit(X1 @ beta), expit(X0 @ beta)
    J = ((p1 * (1 - p1))[:, None] * X1 - (p0 * (1 - p0))[:, None] * X0).mean(0)
    return dict(target=target, set=factor, est=float((p1 - p0).mean()), se=float(np.sqrt(J @ V @ J)))


spector = sm.datasets.spector.load_pandas(); longley = sm.datasets.longley.load_pandas()
cs = X / np.linalg.norm(X, axis=0)
ps = [0.001, 0.008, 0.039, 0.041, 0.042, 0.06, 0.074, 0.205, 0.212, 0.216, 0.222, 0.251, 0.269, 0.275, 0.34, 0.341, 0.384, 0.569, 0.594, 0.696, 0.762, 0.94, 0.942, 0.975, 0.986]
ties = [0.03, 0.01, 0.03, 0.5, 0.01, 1.0, 0.0, 0.03]
for p in (ps, ties):
    assert np.allclose(multipletests(p, method="fdr_bh")[1], stats.false_discovery_control(p, method="bh"), atol=1e-15)

out = dict(
    generated_with=dict(statsmodels=statsmodels.__version__, scipy=scipy.__version__, numpy=np.__version__, python=platform.python_version()),
    logit=logit_ref(X, y),
    logit_spector=dict(logit_ref(np.column_stack([np.ones(32), spector.exog.to_numpy()]), spector.endog.to_numpy()), published=[-13.02135, 2.82611, 0.09516, 2.37869]),
    ols_hc3=ols_ref(X, z),
    ols_longley=dict(ols_ref(np.column_stack([np.ones(16), longley.exog.to_numpy()]), longley.endog.to_numpy()),
                     nist=[-3482258.63459582, 15.0618722713733, -0.358191792925910e-01, -2.02022980381683, -1.03322686717359, -0.511041056535807e-01, 1829.15146461355]),
    ame_two_group=dict(X=L(X2), y=L(y[two]), target=6, set=[6], est=float(me.margeff[5]), se=float(me.margeff_se[5]), lo=float(me.conf_int()[5][0]), hi=float(me.conf_int()[5][1])),
    ame_three_group=[ame(6, [6, 7]), ame(7, [6, 7])],
    vif=[float(variance_inflation_factor(X, j)) for j in range(1, X.shape[1])],
    condition=float(np.linalg.cond(cs)),
    bh=[dict(p=ps, adj=L(multipletests(ps, method="fdr_bh")[1])), dict(p=ties, adj=L(multipletests(ties, method="fdr_bh")[1])), dict(p=[0.02], adj=[0.02])],
    normal=[dict(z=v, p=float(2 * stats.norm.sf(v))) for v in [0, 1e-6, 0.1, 0.5, 1, 1.5, 1.7, 1.96, 2.5758, 3, 4, 5, 8, 12, 20, 35]],
    t=[dict(t=v, df=d, p=float(2 * stats.t.sf(v, d))) for d in [1, 2, 5, 30, 412, 4500] for v in [0.01, 0.5, 1, 1.96, 3, 6, 15]],
    t_crit=[dict(df=d, t=float(stats.t.ppf(0.975, d))) for d in [1, 2, 5, 30, 412, 4500]],
)
# ---- stratified difference: groups 0 and 2 within the 3-level factor crossed with the binary (one intercept per stratum)
sel = g != 1; stratum = f * 2 + b.astype(int); groups = [[z[sel & (stratum == h) & (g == k)] for k in (2, 0)] for h in range(6)]
groups.append([z[:2], z[2:12]])  # too small on one side: must be ignored
used = [(p, q) for p, q in groups if len(p) >= 3 and len(q) >= 3]
yy = np.concatenate([np.concatenate(s) for s in used]); D = np.zeros((len(yy), len(used) + 1)); i = 0
for h, (p, q) in enumerate(used): D[i:i + len(p) + len(q), h] = 1; D[i:i + len(p), -1] = 1; i += len(p) + len(q)
fe = sm.OLS(yy, D).fit(cov_type="HC3", use_t=True); wt = [len(p) * len(q) / (len(p) + len(q)) for p, q in used]
direct = sum(w * (p.mean() - q.mean()) for w, (p, q) in zip(wt, used)) / sum(wt); assert abs(direct - fe.params[-1]) < 1e-12
out["stratified"] = dict(strata=[[L(p), L(q)] for p, q in groups], used=len(used), diff=float(direct), lo=float(fe.conf_int()[-1][0]), hi=float(fe.conf_int()[-1][1]), p=float(fe.pvalues[-1]))
path = pathlib.Path(__file__).with_name("reference.json")
path.write_text(json.dumps(out, separators=(",", ":")) + "\n")
print("wrote", path, path.stat().st_size, "bytes")
