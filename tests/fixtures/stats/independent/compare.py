"""Refits every run of export_runs.mjs with reimpl.py and compares each value. Exits 1 on a disagreement beyond rounding.
Usage: python compare.py <file written by export_runs.mjs>"""
import json, sys, collections, numpy as np
import reimpl as R, pandas as pd
MAP=dict(score="score",dti="dti",ltv="ltv",delinq24="delinq24",utilization="utilization",thin_file="thinFile",income="income",employment="employmentYears",product="product",amount="amount",term="term",channel="channel",period="quarter",branch="branch",residence="residenceYears",policy_fail="policy",ai_score="aiScore",ai_rec="aiRec",rec_apr="recApr",override="override",exception="exception",reviewed="reviewed",band="band")
OUT={"denial":"final","ai_denial":"ai","apr":"apr"}; runs=json.load(open(sys.argv[1])); D={t:R.load(t) for t in("crfcu","hcb")}
for d in D.values(): d["band"]=pd.cut(d.score,[0,620,660,700,740,999],right=False).astype(str)
stats=collections.defaultdict(list); nm=[]; refused=collections.Counter(); surprise=[]; vals=0
for i,r in enumerate(runs):
  p=r["params"]; f=p["filters"]; fam=[]
  for m in r["results"]["models"]:
    if m["status"]!="estimated" : refused[m["reason"]["code"]]+=1
    gone=[c["group"] for c in m["comparisons"] if c["status"]!="estimated"]
    if m["status"]!="estimated": continue
    c=[MAP[x] for x in p["controls"]]; c=["band" if x=="score" and p["scoreForm"]=="bands" else x for x in c]
    d=D[r["tenant"]]
    # group gates from the notes, applied by me and checked against theirs below
    try: mine,info=R.fit(d,OUT[m["outcome"]],m["attribute"],controls=c,co=p["counteroffers"],ref=m["reference"],product=f["product"],branch=f["branch"],frm=f["from"],to=f["to"],drop=gone)
    except Exception as e: surprise.append((i,m["key"],repr(e)[:100])); continue
    if info["n"]!=m["n"]: nm.append((i,r["tenant"],m["key"],info["n"],m["n"])); 
    for x in mine:
      t=[c for c in m["comparisons"] if c["group"]==x["level"]][0]
      pairs=[("p",x["p"],t["p"]),("se",x["se"]/ (1),t["se"]*(100 if m["kind"]=="ols" else 1))]
      if m["kind"]=="logit": pairs+=[("or",x["est"],t["oddsRatio"]),("orLo",x["lo"],t["orLo"]),("orHi",x["hi"],t["orHi"]),("ame",x["ame"],t["effect"]),("ameSe",x["ame_se"],t["effectSe"]),("ameLo",x["ame_lo"],t["effectLo"]),("ameHi",x["ame_hi"],t["effectHi"])]
      else: pairs+=[("bp",x["est"],t["effect"]),("bpLo",x["lo"],t["effectLo"]),("bpHi",x["hi"],t["effectHi"])]
      for k,a,b in pairs:
        vals+=1; same = info["n"]==m["n"]; stats[(k,same)].append((abs(a-b)/max(abs(a),abs(b),1e-9),i,m["key"],x["level"],a,b))
      fam.append((x["p"],t["pAdj"]))
  if fam and all(info_n is not None for info_n in [1]):
    q=R.bh([a for a,_ in fam]); [stats[("pAdj","all")].append((abs(a-b)/max(a,b,1e-9),i,"","",a,b)) for a,(_,b) in zip(q,fam)]
print("runs",len(runs),"values",vals,"refused models",dict(refused),"python failures",surprise[:10])
print("sample sizes that differ:",len(nm),nm[:12])
for k in sorted(stats,key=str): w=max(stats[k]); print(k,len(stats[k]),"worst rel %.1e"%w[0],w[1:])
worst=max(max(v)[0] for v in stats.values()); ok=not nm and not surprise and worst<1e-5
print("AGREES" if ok else "DISAGREES","worst relative difference %.1e"%worst); sys.exit(0 if ok else 1)
