import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { compileTargetBase, requireTargetBaseExecution } from "../dist/services/headlessTargetBaseCompiler.js";

const view = { type:"table", name:"Rows", order:["file.name","formula.rank"] };
const yaml = spec => stringify({ views:[view], ...spec });
const request = { evaluate:true };

test("maps linked formulas, note properties and view decorations without evaluating anything", () => {
  const plan = compileTargetBase(yaml({
    filters:{and:['file.path.startsWith("test/")','note.priorité >= 3']},
    formulas:{ rank:'if(formula.ready, number(note.priorité), -1)', ready:'links.contains(link("Sample"))' },
    properties:{ "note.priorité":{displayName:"Score",kind:"note"} },
    views:[{...view, columns:["file.name"], groupBy:{property:"note.priorité",direction:"DESC"}}],
  }),request);
  assert.equal(plan.refusal,undefined);
  for (const [kind,key,at] of [
    ["file","file.path","filters.and[0]"],["note","priorité","filters.and[1]"],
    ["formula","ready","formulas[0]"],["function",".contains","formulas[1]"],
    ["note","priorité","views[0].groupBy.property"],
  ]) assert.ok(plan.dependencies.some(d=>d.kind===kind&&d.key===key&&d.at===at), at);
});

test("dates refuse in computations, selected view configuration and filters", () => {
  for (const [spec,at] of [
    [{ formulas:{rank:'if(stamped, stamped, file.ctime)'} },"formulas[0]"],
    [{ formulas:{rank:'1'}, views:[{...view,order:["file.mtime"],sort:[{property:"file.mtime",direction:"ASC"}]}] },"views[0].order[0]"],
    [{ formulas:{rank:'1'}, filters:'file.ctime != null' },"filters"],
  ]) {
    const plan = compileTargetBase(yaml(spec),request);
    assert.deepEqual(plan.refusal,{feature:"file_date_provenance",at});
    assert.ok(plan.dependencies.some(d=>d.at===at&&/^file\.[cm]time$/u.test(d.key)));
  }
  assert.equal(compileTargetBase(yaml({formulas:{rank:'"file.mtime"'}}),request).refusal,undefined);
  const inactive = compileTargetBase(yaml({formulas:{rank:"1"},
    views:[{...view,sort:[{property:"file.mtime",direction:"ASC"}]}]}),request);
  assert.equal(inactive.refusal,undefined);
  assert.equal(inactive.dependencies.find(dep=>dep.key==="file.mtime").active,false);

});

test("reports the rejected construction instead of exposing configuration text", () => {
  const cases=[
    [{formulas:{rank:'today()'}},"expression_function","formulas[0]"],
    [{formulas:{rank:'formula.rank'}},"formula_cycle","formulas[0]"],
    [{formulas:{rank:'formula.unknown'}},"formula_missing","formulas[0]"],
    [{formulas:{rank:'1 + 1'}},"expression_token","formulas[0]"],
    [{formulas:{rank:'1'},views:[{...view,unexpected:true}]},"unsupported_option","views[0].keys[3]"],
    [{formulas:{rank:'1'},filters:{or:[]}},"filter_group","filters"],
  ];
  for (const [spec, feature, at] of cases) {
    const { refusal }=compileTargetBase(yaml(spec),request);
    assert.equal(refusal.feature,feature);
    assert.equal(refusal.at,at);
  }
  assert.equal(compileTargetBase("filters: &f 1\nviews: *f",request).refusal.feature,"base_yaml_structure");
  assert.equal(compileTargetBase(yaml({formulas:{rank:'1'}}),{evaluate:false}).refusal.feature,"evaluate_required");
  assert.throws(()=>requireTargetBaseExecution(yaml({formulas:{rank:"file.mtime"}}),request),
    error=>error.details.feature==="file_date_provenance"&&error.details.construction==="formulas[0]");
});

test("the opt-in route never serves a partial page and strict selection stays available", async t => {
  process.env.OBSIDIAN_RUNTIME_MODE="headless-readonly";
  const root=await mkdtemp(path.join(os.tmpdir(),"target-base-test-"));
  process.env.OBSIDIAN_VAULT=root;
  const { HeadlessBaseSelectionService }=await import("../dist/services/headlessBaseSelectionService.js");
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,"Query.base"),yaml({views:[{type:"table",name:"Rows"}]}));
  await writeFile(path.join(root,"Input.md"),"Synthetic.");
  assert.equal((await new HeadlessBaseSelectionService(root).queryBase("Query.base",request)).total,1);
  await assert.rejects(new HeadlessBaseSelectionService(root,true).queryBase("Query.base",request),
    error=>error.details.feature==="target_execution_unavailable"&&error.details.reasonCode==="base_row_selection_requires_desktop");
});

test("the public MCP envelope preserves only bounded target diagnostics", async () => {
  const { publicMcpToolErrorPayload }=await import("../dist/utils/internal/errorHandler.js");
  try { requireTargetBaseExecution(yaml({formulas:{rank:"file.mtime"}}),request); }
  catch (error) {
    const payload=publicMcpToolErrorPayload(error, {operation:"BasesQuery",toolName:"bases_query",params:{}});
    assert.equal(payload.error.details.targetBaseFeature,"file_date_provenance");
    assert.equal(payload.error.details.targetBaseConstruction,"formulas[0]");
  }
});

test("the public target-only tool description does not advertise rows", async () => {
  const { registerBasesQueryTool } = await import("../dist/mcp-server/tools/basesQueryTool/registration.js");
  let description;
  const server = { registerTool(_name, config) { description = config.description; } };
  await registerBasesQueryTool(server, undefined, undefined, {targetCompiler:true});
  assert.match(description,/does not serve rows/u);
  await registerBasesQueryTool(server, undefined, undefined, {targetCompiler:false});
  assert.match(description,/Read Markdown rows/u);
});
