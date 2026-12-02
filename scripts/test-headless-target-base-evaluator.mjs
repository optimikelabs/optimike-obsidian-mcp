import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { stringify } from "yaml";
import { compileTargetBase } from "../dist/services/headlessTargetBaseCompiler.js";
import { createTargetLinkResolver, evaluateTargetRow } from "../dist/services/headlessTargetBaseEvaluator.js";

const view = { type:"table",name:"Rows",order:["file.name"] };
const compile = (spec, extra = {}) => compileTargetBase(stringify({ views:[{...view,...extra}],...spec }),{evaluate:true});
const run = (spec, properties = {}, files = ["Data/Alpha.md","Data/Beta.md"]) => {
  const result = compile(spec);
  assert.ok(result.program, JSON.stringify(result.refusal));
  return evaluateTargetRow(result.program,{file:"Data/Alpha.md",properties},createTargetLinkResolver(files));
};

for (const name of ["expression","date"]) test("separate native Bridge capture: " + name, async () => {
  const fixture = JSON.parse(await readFile(new URL("./fixtures/target-bases-" + name + "-bridge.json",import.meta.url),"utf8"));
  const plan=compileTargetBase(fixture.base,{evaluate:true});
  assert.ok(plan.program);
  const result=evaluateTargetRow(plan.program,fixture.input,createTargetLinkResolver(fixture.files));
  assert.deepEqual(result,{status:"matched",computed:fixture.computed});
});

test("global and selected view filters short circuit and exclude the row", () => {
  const spec = {filters:{and:['file.inFolder("Data")','score >= 3']},formulas:{value:'if(true, score, missing.toString())'}};
  assert.deepEqual(run(spec,{score:4}),{status:"matched",computed:{value:"4"}});
  assert.deepEqual(run(spec,{score:2}),{status:"excluded"});
  const plan = compile(spec,{filters:{or:["false","score == 9"]}});
  assert.deepEqual(evaluateTargetRow(plan.program,{file:"Data/Alpha.md",properties:{score:4}},createTargetLinkResolver(["Data/Alpha.md"])),{status:"excluded"});
});

test("links are refused when missing, ambiguous or supported only by an alias", () => {
  const spec = {formulas:{value:'link("Beta")'}};
  assert.deepEqual(run(spec),{status:"matched",computed:{value:"[[Beta]]"}});
  for (const files of [["Data/Alpha.md"],["Data/Alpha.md","Data/Beta.md","Other/Beta.md"],
    ["Data/Alpha.md","Data/Beta.md","Other/beta.md"]]) {
    assert.deepEqual(run(spec,{},files),{status:"refused",feature:"link_unproven"});
  }
  assert.deepEqual(run({formulas:{value:'links.contains(link("Beta"))'}},{links:["[[OtherAlias]]"]}),
    {status:"refused",feature:"link_unproven"});
  assert.deepEqual(run({formulas:{value:'links.contains(link("Data/Beta"))'}},{links:["[[./Beta|Shown]]"]}),
    {status:"matched",computed:{value:"true"}});
  assert.deepEqual(run({formulas:{value:'link("./Beta")'}}),{status:"refused",feature:"link_context_unproven"});
});

test("a clock-dependent value or a later unproven formula never produces partial computed values", () => {
  assert.equal(compile({formulas:{value:'date("now")'}}).refusal.feature,"expression_date_literal");
  for (const value of ["today","now","2025-02-31"]) assert.deepEqual(
    run({formulas:{first:"1",last:"date(text)"}},{text:value}),{status:"refused",feature:"date_value_unproven"});
  assert.deepEqual(run({formulas:{value:"date(text)"}},{text:"2025-01-03"}),
    {status:"matched",computed:{value:"2025-01-03"}});
});

test("date dependencies continue to refuse across the independent review paths", () => {
  const cases=[
    [{}, {columns:["file.mtime"]},"views[0].columns[0]"],
    [{}, {groupBy:{property:"file.ctime",direction:"ASC"}},"views[0].groupBy.property"],
    [{properties:{"file.mtime":{displayName:"Example"}}}, {}, "properties[0]"],
    [{formulas:{a:"formula.b",b:"formula.c",c:"file.ctime"}}, {},"formulas[2]"],
    [{formulas:{a:"file.ctime"}}, {sort:[{property:"formula.a",direction:"ASC"}]}, "formulas[0]"],
  ];
  for (const [spec,extra,at] of cases) {
    const plan=compile(spec,extra);
    assert.deepEqual(plan.refusal,{feature:"file_date_provenance",at});
    assert.equal(plan.program,undefined);
  }
  assert.deepEqual(compile({}, {order:["this"]}).refusal,
    {feature:"expression_context",at:"views[0].order[0]",offset:undefined});
  const decoration=compile({}, {columnSize:{"file.mtime":100}});
  assert.equal(decoration.refusal,undefined);
  assert.deepEqual(decoration.dependencies.find(dep=>dep.key==="file.mtime"),
    {kind:"file",key:"file.mtime",at:"views[0].columnSize[0]",active:false});
});

test("native Bridge ignores a hidden mtime key across both pages", async () => {
  const fixture=JSON.parse(await readFile(new URL("./fixtures/target-bases-mtime-bridge.json",import.meta.url),"utf8"));
  const compileView=view=>compileTargetBase(fixture.base,{evaluate:true,view});
  assert.deepEqual(fixture.rows.Hidden,fixture.rows.Baseline);
  assert.notDeepEqual(fixture.rows.Visible,fixture.rows.Baseline);
  assert.ok(compileView("Hidden").program);
  assert.equal(compileView("Hidden").dependencies.find(dep=>dep.key==="file.mtime").active,false);
  assert.equal(compileView("Visible").refusal.feature,"file_date_provenance");
});
