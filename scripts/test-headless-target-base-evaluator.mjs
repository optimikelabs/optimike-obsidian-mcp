import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { stringify } from "yaml";
import { compileTargetBase } from "../dist/services/headlessTargetBaseCompiler.js";
import { readMarkdownFrontmatter } from "../dist/services/readMarkdownFrontmatter.js";
import { createTargetLinkResolver, evaluateTargetRow } from "../dist/services/headlessTargetBaseEvaluator.js";

const view = { type:"table",name:"Rows",order:["file.name"] };
const compile = (spec, extra = {}) => compileTargetBase(stringify({ views:[{...view,...extra}],...spec }),{evaluate:true});
const run = (spec, properties = {}, files = ["Data/Alpha.md","Data/Beta.md"]) => {
  const result = compile(spec);
  assert.ok(result.program, JSON.stringify(result.refusal));
  return evaluateTargetRow(result.program,{file:"Data/Alpha.md",properties},createTargetLinkResolver(files));
};

for (const name of ["expression","date","cousins"]) test("separate native Bridge capture: " + name, async () => {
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

test("independent Bridge development corpus pins all 107 review witnesses", async t => {
  const fixture = JSON.parse(await readFile(new URL("./fixtures/target-bases-review-bridge.json",import.meta.url),"utf8"));
  let compared = 0, refused = 0, witnesses = 0;
  for (const { zone, files, cases } of fixture.corpus) {
    const resolve = createTargetLinkResolver(Object.keys(files));
    const input = Object.entries(files).filter(([file])=>file.startsWith(zone))
      .map(([file,text])=>({file,properties:readMarkdownFrontmatter(text).frontmatter}));
    for (const { id, kind, base, required, rows } of cases) {
      const plan = compileTargetBase(base,{evaluate:true,view:"V"});
      assert.ok(plan.program,id);
      for (const row of input) {
        const label = id+" "+row.file;
        const result = evaluateTargetRow(plan.program,row,resolve);
        const expected = rows[row.file];
        if (required.includes(row.file)) {
          witnesses++;
          if (typeof expected === "string" && expected.startsWith("Error: Unable to negate")) {
            assert.deepEqual(result,{status:"refused",feature:"value_negation_unproven"},label);
          } else {
            assert.notEqual(result.status,"refused",label);
          }
        }
        if (result.status === "refused") { refused++; continue; }
        compared++;
        assert.equal(result.status,Object.hasOwn(rows,row.file)?"matched":"excluded",label);
        if (kind === "formula" && result.status === "matched") assert.equal(result.computed.x,expected,label);
      }
    }
  }
  assert.equal(witnesses,107);
  assert.ok(compared >= 2768);
  t.diagnostic(compared+" matching comparisons, "+refused+" explicit refusals");
});

test("unqualified case mappings and empty affix searches are explicit refusals", () => {
  assert.deepEqual(run({formulas:{value:'v.contains("ss")'}},{v:"Straße"}),
    {status:"refused",feature:"case_fold_unproven"});
  assert.deepEqual(run({formulas:{value:'v.endsWith("")'}},{v:"example"}),
    {status:"refused",feature:"value_affix_unproven"});
});

test("coverage regressions replay native membership, type names, and flat list output", async () => {
  const fixture = JSON.parse(await readFile(new URL("./fixtures/target-bases-coverage-bridge.json",import.meta.url),"utf8"));
  const resolve = createTargetLinkResolver(Object.keys(fixture.files));
  const read = text => readMarkdownFrontmatter(text).frontmatter;
  for (const {zone,cases,datetime} of fixture.corpus) {
    for (const {id,kind,base,rows} of cases) {
      const plan = compileTargetBase(base,{evaluate:true,view:"V"});
      assert.ok(plan.program,id);
      for (const [file,text] of Object.entries(fixture.files).filter(([file])=>file.startsWith("Lot/"))) {
        const input = {file,properties:read(text)};
        const result = evaluateTargetRow(plan.program,input,resolve);
        const label = id+" "+file;
        if (id === "G072") assert.deepEqual(result,{status:"matched",computed:{x:"false"}},label);
        if (!Object.hasOwn(input.properties,"p") && (id === "H015" || id === "G058")) {
          assert.deepEqual(result,kind==="filter"?{status:"excluded"}:{status:"matched",computed:{x:null}},label);
        }
        if (id === "G001" && ["Lot/m024.md","Lot/m061.md","Lot/m021.md"].includes(file)) {
          assert.deepEqual(result,{status:"matched",computed:{x:rows[file]}},label);
        }
        if (result.status !== "refused") {
          assert.equal(result.status,Object.hasOwn(rows,file)?"matched":"excluded",label);
          if (kind === "formula" && result.status==="matched") assert.equal(result.computed.x,rows[file],label);
        }
      }
    }
    const dates = compileTargetBase(fixture.datetimeBase,{evaluate:true});
    assert.ok(dates.program);
    assert.ok(dates.dependencies.some(dep=>dep.key==="file.ctime"&&dep.conditional));
    const dateLinks = createTargetLinkResolver(Object.keys(fixture.datetimeFiles));
    for (const [file,computed] of Object.entries(datetime)) {
      const result=evaluateTargetRow(dates.program,{file,properties:read(fixture.datetimeFiles[file]),timeZone:zone},dateLinks);
      if (file.includes("Utc") || file.includes("Offset")) assert.equal(result.status,"refused",file);
      else assert.deepEqual(result,{status:"matched",computed},file);
    }
    assert.deepEqual(evaluateTargetRow(dates.program,{file:"Data/Bare.md",properties:{},timeZone:zone},dateLinks),
      {status:"refused",feature:"file_date_provenance"});
    assert.equal(evaluateTargetRow(dates.program,{file:"Data/Bare.md",properties:{recorded:"2025-01-03T10:20"}},dateLinks).status,"refused");
  }
});

test("conditional file dates are refused only when the branch is actually read", () => {
  for (const clock of ["file.ctime","file.mtime"]) {
    const spec={formulas:{value:"if(recorded, recorded, "+clock+")"}};
    assert.deepEqual(run(spec,{recorded:"2025-01-03"}),{status:"matched",computed:{value:"2025-01-03"}});
    assert.deepEqual(run(spec),{status:"refused",feature:"file_date_provenance"});
  }
});

test("native date-time review distinguishes list spelling, indexed values and transition hours", async () => {
  const fixture = JSON.parse(await readFile(new URL("./fixtures/target-bases-datetime-review-bridge.json",import.meta.url),"utf8"));
  for (const {zone,base,file,md,expected,refused} of fixture.cases) {
    const plan = compileTargetBase(base,{evaluate:true,view:"V"});
    assert.ok(plan.program);
    const input={file,properties:readMarkdownFrontmatter(md).frontmatter,timeZone:zone};
    const result=evaluateTargetRow(plan.program,input,createTargetLinkResolver([file]));
    if (refused) assert.deepEqual(result,{status:"refused",feature:"datetime_zone_unproven"},zone+" "+file);
    else assert.deepEqual(result,{status:"matched",computed:{x:expected}},zone+" "+file);
  }
});

test("native selection admits reserved path characters and only the proven missing-link domain", async () => {
  const fixtures=JSON.parse(await readFile(new URL("./fixtures/target-bases-bounded-links-bridge.json",import.meta.url),"utf8"));
  const rejected=new Set(["Accent","AliasTarget","BadRelative","Case","Fragment","Path","Twin"]);
  const resolve=createTargetLinkResolver(fixtures.files,["Alternate"]);
  for(const view of ["Values","Selected"]){
    const plan=compileTargetBase(fixtures.base,{evaluate:true,view});
    assert.ok(plan.program);
    for(const {file,md,computed} of fixtures.rows){
      const label=file.slice(5,-3);
      const result=evaluateTargetRow(plan.program,{file,properties:readMarkdownFrontmatter(md).frontmatter},resolve);
      if(rejected.has(label)) assert.equal(result.status,"refused",file);
      else if(view==="Selected"&&!fixtures.selected.includes(file)) assert.equal(result.status,"excluded",file);
      else assert.deepEqual(result,{status:"matched",computed},file);
    }
  }
});

test("native embedded links retain their text while membership uses the resolved target", async () => {
  const fixtures=JSON.parse(await readFile(new URL("./fixtures/target-bases-bounded-shapes-bridge.json",import.meta.url),"utf8"));
  const plan=compileTargetBase(fixtures.base,{evaluate:true});
  assert.ok(plan.program);
  const resolve=createTargetLinkResolver(fixtures.files,[]);
  for(const {file,md,computed} of fixtures.rows){
    const result=evaluateTargetRow(plan.program,{file,properties:readMarkdownFrontmatter(md).frontmatter},resolve);
    assert.deepEqual(result,{status:"matched",computed},file);
  }
});
