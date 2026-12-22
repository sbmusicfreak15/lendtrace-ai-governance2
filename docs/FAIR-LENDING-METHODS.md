# Fair-lending regression: method notes for counsel and statisticians

Method version `fl-regression-1.0.0`. Applies to Fair Lending > Regression analysis.

**Status.** LendTrace is a portfolio prototype and every record in it is synthetic. These notes describe what the software computes. They are not legal advice. A second AI agent re-implemented the models and reviewed these notes in December 2026; no human statistician or lawyer has, and a result is never a finding about any person or institution. A result is reported as a *statistical difference after controls, for review by counsel*.

## 1. What to know first

1. **What it can show.** Whether outcomes differ between groups among applicants with the same *recorded* credit factors, by how much, and how uncertain that is.
2. **What it cannot show.** Why a difference exists, whether it was intended, or whether it is lawful. A factor the lender used but did not record can create a difference or hide one.
3. **"No statistical difference" is not a clean bill of health.** It often means too little data. Each such result states roughly how large a true difference would need to be to be noticed.
4. **Runs are permanent.** A saved run cannot be edited or deleted. Decide with counsel who directs the work and how it is kept *before* using real records. The official commentary to Regulation B says the self-test privilege does not cover [a statistical analysis of data derived from existing loan files](https://www.consumerfinance.gov/rules-policy/regulations/1002/interp-15) (comment 15(b)(1)(ii)-2). Whether another privilege applies is a question for counsel.
5. **The law on disparate impact changed in 2026 and is still moving.** Position found in December 2026, for counsel to confirm:
   - **Regulation B (ECOA).** Since July 21, 2026, [12 CFR 1002.6(a)](https://www.consumerfinance.gov/rules-policy/regulations/1002/6/) says the Act "does not provide that the 'effects test' applies". The [final rule](https://public-inspection.federalregister.gov/2026-07804.pdf) keeps the ban on disparate treatment, including neutral criteria that act as proxies and are designed or applied with the intention of advantaging or disadvantaging people on a prohibited basis. The rule is [being challenged in court](https://www.consumerfinancemonitor.com/2026/08/10/lawsuit-challenging-cfpbs-revised-ecoa-rule-moves-forward-under-lengthy-summary-judgment-schedule/) (D.D.C. No. 1:26-cv-01820) and stayed in effect while that case was briefed. In that case, briefing was scheduled to run to January 12, 2027. A [second challenge](https://www.goodwinlaw.com/en/insights/blogs/2026/11/fair-lending-groups-challenge-cfpbs-regulation-b-amendments) was filed in Massachusetts in October 2026.
   - **Fair Housing Act (home loans).** The Supreme Court's 2015 *Inclusive Communities* decision recognized disparate-impact claims under the statute. HUD [proposed in January 2026 to remove its own disparate-impact regulation](https://www.nixonpeabody.com/insights/alerts/2026/01/21/hud-rescinds-disparate-impact-regulations) and leave the question to the courts. In August 2026 it [reopened comments and proposed a related change to its Title VI rules](https://www.federalregister.gov/documents/2026/08/10/2026-16228/huds-implementation-of-the-fair-housing-acts-disparate-impact-standard-amendments-to-huds-title-vi). A search on December 22, 2026 found no final rule, which does not prove that none exists.
   - **State law** is separate, and [some states recognize disparate impact in lending](https://www.gtlaw.com/en/insights/2026/5/cfpb-final-rule-revises-ecoa-framework-narrows-disparate-impact-and-discouragement-standards).

   Monitoring outcomes stays useful whichever theory applies: an unexplained difference is a reason to look for inconsistent treatment, a proxy or a data error. On its own it does not establish any of them. The software takes no view on which law applies.

## 2. The question each model answers

One model is fitted for each outcome and characteristic chosen. The reference group's figure is always shown beside the comparison.

| Outcome | Question | Model | Reported as |
|---|---|---|---|
| Final decision | Among applications finally approved or denied, do the odds of denial differ between groups with the same recorded factors? | Logistic regression (denied = 1) | Odds ratio; average difference in the probability of denial, in percentage points |
| AI recommendation | Among applications the AI recommended to approve or decline, do the odds of a decline recommendation differ? | Logistic regression (decline = 1) | Same |
| Note APR | Among approved loans, does the note APR differ? | Linear regression | Difference in basis points |

Running the first two together shows whether a difference is present in the model's recommendation, in the final decision, or both. **The two samples differ:** the AI model leaves out applications the AI referred to a person, and the final-decision model includes them. A change between the two is therefore not a measure of what human review did (section 8, S3).

**Characteristics and reference groups.** Cohort (A, B, C), age band (under 40, 40–61, 62 and over) and sex, as recorded in the restricted monitoring data. Default references are Cohort A, 40–61 and Male. These are software defaults, not legal choices: change them where counsel prefers another comparison (for age, Regulation B's elderly threshold is 62). The choice changes which differences are shown, not the fit. All groups of one characteristic are estimated in one model; different characteristics are modeled separately, so combinations such as sex within cohort are not examined.

**No proxies.** Groups come only from recorded monitoring information. Nothing is inferred from names, addresses or geography. BISG and similar methods are not used.

## 3. Which applications are included

Rows are selected by product, branch and application date (UTC, both ends included). Every exclusion is counted and shown.

| Excluded | Why |
|---|---|
| Pending | No decision yet. Also left out of the AI model, although a recommendation exists |
| Withdrawn | The lender made no final decision. Still used in the AI model when a recommendation exists |
| Counteroffers | Neither the approval nor the denial that was asked for. Excluded by default; can be treated as approved or as denied to test sensitivity. Not applicable to the AI model |
| AI referrals (AI model only) | Neither approve nor decline. If referral rates differ by group, this model does not show it; the run says so |
| Denied applications (APR model only) | No note rate exists. The APR model therefore describes approved loans only and inherits any selection in the approval step |
| Monitoring information not provided | Group unknown. The count and outcome rate are shown; above 10% the run carries a warning |
| Missing control value | The complete row is needed. No value is imputed |
| A category (or the yes or no side of a control such as thin file) in which every application had the same outcome. Checked again after each removal | It carries no information about group differences in a logistic model, and leaving it in prevents a solution. For APR, a category with a single row |

## 4. Controls

A control should be something the lender may lawfully consider, known *before* the decision. Including the wrong variable can be as misleading as leaving out the right one.

**Credit and loan factors (on by default).** Credit score, debt-to-income, loan-to-value (mortgage and HELOC only), delinquencies in 24 months, revolving utilization, thin credit file, income, years employed, product, amount requested, term, channel and application quarter. LTV does not exist for the other products; it is set to zero there and the product control absorbs the level. Quarter covers changes in policy, model version and base rates.

**Use with care (off by default; the run is marked).**
- *Branch* follows geography, which can stand in for a protected characteristic.
- *Years at residence* is an input to UnderwriteIQ v2.5. Holding it equal removes any difference that works through it, which may be the very question.
- *Outside written policy* treats the policy itself as not in question.

**Produced by the decision process (off; requires an explicit flag; the run is marked "Sensitivity only").** AI score, AI recommendation, recommended APR, override, exception, sent to human review. If a biased score causes denials, controlling for the score makes the difference disappear without making it any less real. Section 8 shows this happening.

Continuous factors enter as straight lines (amount and income as logarithms). The credit score can enter as five bands instead (below 620, 620-659, 660-699, 700-739, 740 and above), to check that the result does not depend on the straight line.

## 5. Estimation

- **Logistic regression:** maximum likelihood by iteratively reweighted least squares, model-based standard errors, Wald tests and 95% intervals. Convergence is judged on the coefficients (a change below 1e-10 on the standardized scale), not on the likelihood.
- **Average marginal effect:** every applicant in the sample is scored twice, once as the reference group and once as the comparison group, everything else unchanged; the mean difference is reported. Rows removed because their category had only one outcome are not in that mean, so removing many of them makes the figure larger. Standard errors use the delta method and treat the applicants in the sample as fixed: they do not describe a wider population. The p-value belongs to the odds ratio, so near the 0.05 line the interval for the marginal effect can disagree slightly.
- **APR:** ordinary least squares with HC3 standard errors, which do not assume equal variance, and the t distribution with n − k degrees of freedom.
- **Multiple comparisons:** all group comparisons in a run, across outcomes and characteristics, form one family. Benjamini-Hochberg adjusted p-values are shown next to the raw ones and a comparison is marked when the *adjusted* value is below 0.05. This controls the expected share of false signals among the marked ones. It holds for independent or positively dependent tests; comparisons sharing a reference group are of that broad type but this is an assumption. Comparisons that cannot be estimated are left out of the family. **It does not adjust across runs, and the family is whatever was ticked in that run.** The same comparison, with the same estimate and p-value, can be marked in a small run and unmarked in a large one. Under-40 note APR (+1.9 basis points, p = 0.015, nothing planted) is marked when APR by age is run alone (adjusted 0.029) and not in the full run of 15 (0.15). With shuffled labels, one run of all 15 comparisons marked something in 6% of 200 trials; the same nine models saved as nine separate runs did in 33%. Fix the outcomes and characteristics in writing before the first run; the standard set below is one such choice. The list of all saved runs shows how many specifications were tried.
- **Standard set (`standard-1`).** The page opens with, and an empty request means, one written specification: all three outcomes, all three characteristics, the credit and loan factors listed in section 4 as controls, a straight-line score, counteroffers excluded, the default reference groups, every product and branch and the full period. That is one family of 15 comparisons. A run is labeled *Standard set* only if every setting matches. **Any other run is labeled *Exploratory***, in the list, on the result and in the stored record: its adjusted p-values do not account for the settings that were tried before it, so a marked difference there is a lead to check, not a result to rely on. The set is a software default written before use on any real data. An institution should replace it with its own written choice; changing it in the code requires a new id, so older runs keep their label.
- **Detectable difference:** 2.80 standard errors, the size a 5% test would detect about four times in five.

### When no number is given

A comparison is "not estimable" instead of a number when:

| Condition | Rule |
|---|---|
| Group or reference group too small | Fewer than 10 usable rows (the count is not shown) |
| Too few outcomes in a group | Fewer than 5 denials or 5 approvals |
| Sample too small | Fewer than 50 rows |
| Too many variables | Fewer than 5 denials or approvals (whichever is rarer) per variable; for APR, 5 rows per variable |
| Perfect prediction (separation) | The estimate keeps growing without settling, so no finite solution exists |
| Group tied to controls | The controls determine membership exactly |
| Collinearity | No stable solution, or condition number above 1,000,000 |
| Exactly fitted row (APR) | HC3 is undefined |

VIF is computed for each column against all others; the condition number is that of the design with every column, intercept included, scaled to unit length (Belsley, Kuh and Welsch).

Warnings, with the number still shown: fewer than 30 rows or 10 denials or approvals in a group, fewer than 10 per variable, condition number above 30, or a variance inflation factor above 10 for a group. Constant and redundant controls are removed and listed; that does not change group estimates. These cut-offs follow common practice, not a legal or regulatory standard.

## 6. Reproducing a run

A run stores its parameters, whether it was the standard set, method version, dataset digest, data snapshot, results, a SHA-256 hash of the results, the software runtime, who saved it (taken from the session), in which role, and when.

**Which records it used.** Actions recorded in the app change decisions, so a run also stores where the workspace stood: its epoch (the count of nightly resets), the number and id of the last recorded action, and how many applications actions had changed since the dataset was loaded. The database refuses a position that does not exist.

- **Determinism:** rows are sorted by application id, columns are built in a fixed order, and results are rounded to 6 significant digits before hashing. The fit is iterated far beyond that precision. Any change that can alter a result requires a new method version.
- **Data snapshot:** a keyed fingerprint (HMAC-SHA-256) of the dataset digest and every selected row, group included. It is keyed because, for a small selection, a plain hash would let someone who knows the loan facts test guesses about an applicant's group.
- **Reproduce** reads the applications, monitoring data and actions from the database again, never from a cache, and rebuilds the records as they stood at the stored position. Later actions and nightly resets therefore do not matter; the page says how many there were. "Reproduced" means the same rows gave the same results hash and the stored record matches its own hash. "Differs" gives the reason:

| Reason | Meaning |
|---|---|
| Dataset replaced | The synthetic dataset was reseeded. The run can be read but not recomputed |
| Actions missing | Not every action up to the stored position is still there |
| Actions altered | The rows differ, and the check of stored actions against the ledger fails |
| Records altered | The rows differ although the stored actions verify: an application or monitoring record was changed in the database |
| Saved record altered | The stored results or parameters no longer match their hash |
| Method version | The calculation has changed since |
| Fingerprint key | Same results, different fingerprint: `LT_MASTER_KEY` was changed |
| Calculation | Same rows and method, different result; the number of values and the largest difference are shown |

  Roles limited to aggregates see the outcome and the reason but not which figures moved: that could point to one applicant.
- **Limits:** changing `LT_MASTER_KEY` changes the fingerprint, so older runs then read "differs" on the snapshot even if the results match. A different processor or JavaScript engine could in principle flip a last rounded digit; the size of the difference is reported. Earlier datasets are not kept: once reseeded, an old run can be read but not reproduced. In a demo session the saved name is the persona, not an authenticated person, and the record says so. An address can save 40 runs a day, because saved runs are never deleted.

## 7. How the calculations were checked

All in `tests/fixtures/stats`, and repeatable.

| Check | Result |
|---|---|
| Fixed synthetic dataset (420 rows) against statsmodels 0.14.5 and SciPy 1.18.1: coefficients, standard errors, p-values, intervals, marginal effects, VIF, condition number, adjusted p-values | Tests require agreement within a relative 1e-9 (covariances 1e-8, distributions 1e-10, Benjamini-Hochberg 1e-12) |
| Published references: Spector-Mazzeo logit; NIST certified Longley coefficients | Logit to the published digits; Longley within 1e-9 (its HC3 errors within 1e-6 of statsmodels, because the data are extremely collinear) |
| `crosscheck.py`: seven runs on the synthetic loans, rebuilt from the raw loan facts in Python without sharing code | 347 values agree, largest relative difference 4e-6, which is the rounding |
| `calibration.mjs`, group labels shuffled so that no difference exists, 500 runs of 10 tests | Raw p below 0.05 in 5.6% (denial) and 4.5% (APR) of tests; a difference marked in 5.2% of runs. Expected: 5% |
| Independent re-implementation from these notes and the database rows (statsmodels), written before reading the code: 84 runs, both institutions, all controls, 963 comparisons | 8,234 values agree within 5e-6, which is the rounding. It first differed in two places that the notes did not state, now added in section 3. Kept in `independent/` and rerun on the merged product: same result |
| Shuffled labels in a small sample with nearly perfect prediction (Harborline, AI recommendation from April 2026, 400 runs) | Raw p below 0.05 in **9.0%** of tests, not 5%: Wald tests are unreliable there. Such results have very wide intervals, and the page now says so |
| `calibration.mjs`, simulated decisions with a known effect, 500 simulations | 95% intervals contained the true value 96.4% (logistic) and 94.4% (HC3, unequal variance) of the time |

```bash
pip install -r tests/fixtures/stats/requirements.txt
python tests/fixtures/stats/generate_fixtures.py            # rewrites reference.json
node scripts/build-server.mjs
node tests/fixtures/stats/export_rows.mjs /tmp/lt-stats     # synthetic rows from the generator, never a database
python tests/fixtures/stats/crosscheck.py /tmp/lt-stats
node tests/fixtures/stats/calibration.mjs 500
# The independent version; needs a local, seeded DATABASE_URL
node tests/fixtures/stats/independent/export_runs.mjs /tmp/lt-independent.json
python tests/fixtures/stats/independent/compare.py /tmp/lt-independent.json
```

## 8. What the models find in the synthetic data

The generator (`src/data/generate.ts`) assigns groups independently of credit factors within each branch and plants a few process patterns. That gives known answers to test against. Cascade Ridge, comparison with Cohort A unless stated:

| Planted pattern | Model result | Agrees? |
|---|---|---|
| **S1.** From April 2026, model v2.5 penalizes short residence, common at Riverside, where Cohort B is concentrated | AI recommendation: odds of decline 2.75 times (1.59 to 4.77), +6.5 points, adjusted p = 0.001. Before April 2026: 0.92 (0.43 to 1.94), no difference | Yes |
| ...and works through residence | With years at residence held equal: 1.45 (0.74 to 2.84), no longer marked. With branch: 0.94 (0.49 to 1.82). Some remains under residence because the planted penalty is a step at 2 and 4 years, not a straight line | Yes |
| **S3.** Riverside reviewers reverse many of those declines | Final decision: +4.3 points (−0.6 to +9.1), adjusted p = 0.17; smaller than at the AI stage. Riverside alone cannot be tested: it has too few Cohort A applicants | Not shown by these two figures, because the samples differ. On the 1,213 applications that had both an AI approve or decline and a final approval or denial: AI stage 2.86 times (1.62 to 5.05), final decision 1.08 (0.71 to 1.63). That fits the planted pattern, but the reduction itself is still not tested |
| **S2.** One Northgate underwriter overrides auto approvals for Cohort C more often (from September 2025) | With four controls: odds of denial 2.48 times (1.06 to 5.80), +17 points, raw p = 0.036, **adjusted p = 0.072: not marked**. With all controls: refused, too little data | Right direction, **missed at this sample size** (71 Cohort C applications) |
| **S4.** Cohort A's higher raw denial rate comes from applying for more credit cards | No controls: Cohort B 4.9 points lower. Product held equal: 0.8 points lower | Yes |
| **S5.** Too few HELOC applicants aged 62 and over | Not estimable (10 usable applications, fewer than 5 denials) | Yes |
| Nothing planted for sex, age or note APR | None marked in the 15 comparisons across all three outcomes. Largest: under-40 APR +1.9 basis points, raw p = 0.015, adjusted 0.15 | Yes |

Two lessons for real use:
- **A planted problem was missed.** S2 is real by construction, concentrated in one reviewer, and the regression does not mark it. The Human Oversight page, which looks at reviewers directly, is the better instrument for that. Regression should not be the only monitoring.
- **A bad control hides a planted pattern.** Take the final-decision model from April 2026 for the products that have an AI score (1,250 applications). Adding the score as a control moves Cohort B's odds ratio from 1.35 (0.94 to 1.94) to 1.00 (0.68 to 1.46). Neither is marked, but the estimate disappears although nothing about the decisions changed.

These patterns were known in advance, so this shows that the method can recover them, not that it would find unknown ones.

## 9. Limits

- **Omitted variables.** Reserves, collateral condition, co-applicants, stated exceptions, relationship pricing and anything in free text are not in the data.
- **Independence.** Each application is treated as independent. Repeat applicants and shared reviewers would make true uncertainty larger than shown; standard errors are not clustered.
- **One average effect.** A pattern limited to one branch, product or reviewer can be diluted. Narrower selections find such patterns but cost sample size and add runs.
- **Shape.** Effects are linear (or by score band) without interactions. Written policy limits act as cliffs, which this only approximates.
- **Scope.** Only approval and price are modeled. Discouragement, steering, processing time, assistance, terms other than APR, fees and marketing are not.
- **Missing monitoring information** may not be random.
- **Synthetic data.** Real portfolios have messier data, stronger correlation between factors and groups, and rarer outcomes.

## 10. The cohort analysis tab

The older tab uses simpler methods. Its *controlled comparison* takes the difference in each stratum of product, score band and DTI band with at least three applications per group, and averages them with weights n₁n₂/(n₁+n₂). That is exactly the group coefficient of a least-squares fit with one intercept per stratum, so its interval and p-value come from the same HC3 code. It reads "for review" only when p is below the significance threshold *and* the difference is adverse and as large as the review threshold used in the main table. It gives no verdict when either side has fewer applications than the minimum sample. Its p-values are not adjusted for multiple comparisons.

## 11. Who can see what

Executives and risk managers see aggregates but not applicants' monitoring data. A minimum group size alone does not protect that: two allowed selections that differ by one application give away that applicant's group by subtraction. `node tests/fixtures/privacy/overlap_demo.mjs` demonstrates it on the synthetic data. These roles therefore choose from fixed tables: by product *or* branch, in whole quarters or the full period, and a table is offered only if every cell in it is safe (each count by group and outcome is zero or at least 5, and no outcome falls entirely in one group). Any subtraction then leaves safe cells. Cohort results in the model sandbox are limited to the production thresholds for the same reason.

The table of decline reasons by group is offered to these roles for the whole portfolio only, and fair-lending alerts, which name a group, reach them without the list of example applications. Saved runs reach them without counts or raw rates by group and with rounded estimates.

**The same subtraction works across time.** Recorded actions add decisions one at a time, and the ledger shows which application each one was about. A group rate read before and after one of them gives away that applicant's group. These roles therefore see group figures, reports and the sandbox's group table *as of the last data load*, and the page says so. Compliance officers and internal auditors see current figures.

**Rounding does not protect saved runs.** In two standard runs one decision apart, the rounded estimate that moved still named the applicant's group in every case where a simple rule gave an answer (`node tests/fixtures/privacy/saved_run_demo.mjs`). These roles therefore get results only for runs that include no later decision and that cover the whole portfolio or one of the safe tables above. Other runs stay in their list, marked *Not shown*, and can still be reproduced.

What remains: many different statistics on the same people can still leak a little about individuals; attributes are protected one at a time; and runs on the same selection with different settings, such as the treatment of counteroffers, differ by a small set of applications. Avoid saving many near-identical runs. Formal protection such as differential privacy, or query auditing, is not implemented.

## 12. What a statistician should check

1. Whether the controls match the institution's written policy and what its underwriters actually see.
2. Functional form: score bands, policy cliffs, interactions with product; separate models by product.
3. Whether standard errors should be clustered by reviewer or branch.
4. The choice of family for the multiple-comparison adjustment, and fixing the specification in advance (section 5 shows how much both matter).
5. The treatment of counteroffers, withdrawals and AI referrals (including a model of referral itself, which is not offered), using the alternatives in the software or a multinomial model.
6. Selection of approved loans in the APR model.
7. Missing monitoring information: compare the outcome rate of those who did not provide it.
8. The cut-offs in section 5, and whether exact or penalized (Firth) methods suit small groups better than declining to estimate.
9. That `crosscheck.py` reproduces the results on their own machine.

## References

Bibliographic details were checked against publisher indexes, author copies or reference databases in December 2026. The books and papers themselves were not re-read, except where noted.

- Benjamini and Hochberg (1995), Controlling the false discovery rate, *J. R. Stat. Soc. B* 57(1):289-300. Proved for independent tests.
- Benjamini and Yekutieli (2001), The control of the false discovery rate in multiple testing under dependency, *Annals of Statistics* 29(4):1165-1188. Extends it to positive dependence.
- Albert and Anderson (1984), On the existence of maximum likelihood estimates in logistic regression models, *Biometrika* 71(1):1-10.
- MacKinnon and White (1985), Some heteroskedasticity-consistent covariance matrix estimators with improved finite sample properties, *J. Econometrics* 29(3):305-325.
- Long and Ervin (2000), Using heteroscedasticity consistent standard errors in the linear regression model, *The American Statistician* 54(3):217-224. Its [author copy](https://jslsoc.sitehost.iu.edu/files_research/testing_tests/hccm/99TAS.pdf) recommends HC3 for samples of 250 or fewer.
- Peduzzi et al. (1996), A simulation study of the number of events per variable in logistic regression analysis, *J. Clin. Epidemiol.* 49(12):1373-1379.
- Vittinghoff and McCulloch (2007), Relaxing the rule of ten events per variable in logistic and Cox regression, *Am. J. Epidemiol.* 165(6):710-718.
- Belsley, Kuh and Welsch (1980), *Regression Diagnostics*, Wiley.

The ten-per-variable guideline is contested. A later [review of the evidence](https://pmc.ncbi.nlm.nih.gov/articles/PMC5122171) (van Smeden et al., 2016, *BMC Medical Research Methodology* 16:163) calls the support for such rules weak, which is why the software warns below 10 and refuses only below 5. Both numbers are judgment calls.
