// Runs 84 analyses (both institutions, every control, filters, references) on the seeded synthetic records, without any
// recorded actions, for the independent Python version to refit. Needs a local DATABASE_URL and scripts/build-server.mjs.
//   node tests/fixtures/stats/independent/export_runs.mjs <output file>
import { writeFileSync } from "node:fs";
import { makeDataset } from "../../../../server/dataset.js";
import { compute } from "../../../../server/analysis.js";
import * as d from "../../../../server/generated/domain.mjs";
const file = process.argv[2]; if (!file) throw new Error("output file required");
if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(process.env.DATABASE_URL ?? "http://none").hostname)) throw new Error("DATABASE_URL must point to a local database");
const live=makeDataset({domain:d}); const ds={...live, state:async(t)=>{ const e=await live.state(t); return {...e,state:e.base??e.state,seq:0}; }};
const D=d.DEFAULT_CONTROLS, O=["denial","ai_denial","apr"], A=["cohort","ageBand","sex"]; const S=[];
const add=(tenant,p)=>S.push({tenant,p:{outcomes:O,attributes:A,...p}});
for (const t of ["crfcu","hcb"]) {
  add(t,{}); add(t,{controls:[]}); add(t,{scoreForm:"bands"}); add(t,{counteroffers:"approved"}); add(t,{counteroffers:"denied"}); add(t,{references:{cohort:"Cohort B",ageBand:"62+",sex:"Female"}});
  add(t,{controls:[...D,"branch"]}); add(t,{controls:[...D,"residence"]}); add(t,{controls:[...D,"policy_fail"]}); add(t,{controls:[...D,"branch","residence","policy_fail"]});
  for (const c of ["ai_score","ai_rec","rec_apr","override","exception","reviewed"]) add(t,{controls:[...D,c],allowDownstream:true});
  for (const p of ["auto","personal","card","heloc","mortgage"]) { add(t,{filters:{product:p}}); add(t,{filters:{product:p},controls:["score","dti"]}); }
  for (const b of ["downtown","northgate","riverside","lakeview","digital"]) { add(t,{filters:{branch:b}}); add(t,{filters:{branch:b},controls:["score","dti","product"]}); }
  add(t,{filters:{from:"2026-04-01"}}); add(t,{filters:{to:"2026-03-31"}}); add(t,{filters:{to:"2026-03-31"},controls:["product"]}); add(t,{filters:{product:"auto",branch:"northgate",from:"2025-09-01"},controls:["score","dti","delinq24","utilization"]});
  add(t,{filters:{product:"heloc",from:"2026-01-01"},controls:["score"]}); add(t,{filters:{from:"2026-10-01",to:"2026-10-31"},controls:["score","dti"]});
}
const out=[]; for (const s of S){ const v=d.normalizeParams(s.p); if(v.error) throw new Error(v.error); const r=await compute(ds,s.tenant,v.params); out.push({tenant:s.tenant,params:v.params,rows:r.rowsSelected,results:JSON.parse(r.results)}); }
writeFileSync(file,JSON.stringify(out)); console.log(out.length,"runs"); process.exit(0);
