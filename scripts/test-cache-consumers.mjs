import "./test-support/isolated-state.mjs";
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, after} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {serve} from '@hono/node-server';
import {Hono} from 'hono';
import {files as oracleFiles} from './native-oracle/corpus.mjs';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'optimike-cache-consumers-'));
process.env.OBSIDIAN_RUNTIME_MODE='headless-readonly';process.env.OBSIDIAN_VAULT=root;
process.env.MCP_LOG_DIR=path.join(root,'logs');
const {config}=await import('../dist/config/index.js');
const {VaultCacheService}=await import('../dist/services/obsidianRestAPI/vaultCache/service.js');
const {LocalBasesService}=await import('../dist/services/localBasesService.js');
const { processObsidianReadNote } = await import(
  "../dist/mcp-server/tools/obsidianReadNoteTool/logic.js"
);
const {warmSharedTaskCache,processListAllTasks}=await import('../dist/mcp-server/tools/tasksShared/logic.js');
const {processObsidianNoteLinks}=await import('../dist/mcp-server/tools/obsidianNoteLinksTool/logic.js');
const {publicMcpToolErrorPayload}=await import('../dist/utils/internal/errorHandler.js');
const {createHttpObservability}=await import('../dist/mcp-server/transports/httpObservability.js');
const {extractMarkdownLinkReferences}=await import('../dist/services/obsidianRestAPI/vaultCache/markdownLinkReferences.js');
const {defaultLinkExtraction,extractBoundedLinkSource}=await import('../dist/services/obsidianRestAPI/vaultCache/boundedLinkReferences.js');
const {MarkdownLinkIndex}=await import('../dist/services/obsidianRestAPI/vaultCache/markdownLinkIndex.js');
const {readHeadlessNoteLinks}=await import('./test-support/headless-note-links.mjs');
const context={requestId:'cache-consumer-fixture',timestamp:new Date().toISOString(),operation:'test'};
config.obsidianVaultPath=root;config.obsidianCacheSource='rest';

const oracleCapture=JSON.parse(fs.readFileSync(new URL('./native-oracle/fixtures/obsidian-1.15.1.json',import.meta.url),'utf8'));
const fragmentLabels=JSON.parse(fs.readFileSync(new URL('./native-oracle/fixtures/fragment-labels.json',import.meta.url),'utf8'));
const renamedCapture=JSON.parse(fs.readFileSync(new URL('./native-oracle/fixtures/rename-links-1.15.1.json',import.meta.url),'utf8'));
const nativeFragments=[...renamedCapture.notes['Source.md'].frontmatterLinks,...renamedCapture.notes['Source.md'].links]
 .filter(({link})=>link.includes('#'));
const fragmentObservations=(references)=>references.map(({original,displayText,position})=>({original,displayText,position}));
test('section extraction preserves the native default heading and block labels',()=>{
 for (const {source,links} of fragmentLabels.cases) {
  const {complete,references}=extractBoundedLinkSource(source,{...defaultLinkExtraction,sectionBytes:32});
  assert.equal(complete,true);
  assert.deepEqual(fragmentObservations(references),fragmentObservations(links));
 }
});
const linkTexts=(markdown)=>extractMarkdownLinkReferences(markdown).map(({linkText})=>linkText);
test('nested and self fragments and property labels match the native capture',()=>{
 const source=renamedCapture.rename.before;
 const observations=(references)=>fragmentObservations(references.filter(({subpath})=>subpath));
 assert.deepEqual(observations(extractMarkdownLinkReferences(source)),fragmentObservations(nativeFragments));
 assert.deepEqual(observations(extractBoundedLinkSource(source,{...defaultLinkExtraction,sectionBytes:64}).references),
  fragmentObservations(nativeFragments));
});
test('whole YAML values follow the native index for repeated links and prose',()=>{
 const capture=JSON.parse(fs.readFileSync(new URL('./native-oracle/fixtures/rename-property-links-1.15.1.json',import.meta.url),'utf8'));
 for (const name of ['Multiple.md','Prose.md']) {
  const source=capture.rename.notes[name].before;
  const actual=extractMarkdownLinkReferences(source).map(({frontmatterKey,linkText,original})=>[frontmatterKey,linkText,original]);
  const native=capture.notes[name].frontmatterLinks.map(({key,link,original})=>[key,link,original]);
  assert.deepEqual(actual,native);
  assert.deepEqual(capture.notes[name].resolved,{});
 }
});
test('bounded sections preserve list continuations and wikilinks on oversized lines',()=>{
 const list='- list\r\n'+'    [[Continuation]] and text\r\n'.repeat(3000);
 const longLine='x'.repeat(70*1024)+' [[LongLine]]\n';
 const source='Start\n\n'+list+'\r\nBreak\n\n'+longLine+'\n[[After]]';
 const bounded=extractBoundedLinkSource(source);
 assert.deepEqual(bounded, {complete:true,references:extractMarkdownLinkReferences(source)});
 const overLimit='x'.repeat(300*1024)+' [[OverLimit]]\n\n[[After]]';
 assert.deepEqual(extractBoundedLinkSource(overLimit),
  {complete:false,limitReason:'region',references:extractMarkdownLinkReferences(overLimit)});
});
test('inline literals and an unmatched dollar pair do not hide later sections',()=>{
 const tail='\n\nParagraph [[Visible]].'.repeat(250);
 for (const prefix of ['Use `%%` to comment.','Use `code\n%%\ncode` here.',
  'Cost $$ in prose.', 'Use `$$` then $[[Hidden]]$.', '$$\n[[Hidden]]\n$$', '$$\n%%\n$$']){
  const markdown=prefix+tail;
  const options={...defaultLinkExtraction,sectionBytes:1024};
  assert.deepEqual(extractBoundedLinkSource(markdown,options),
   {complete:true,references:extractMarkdownLinkReferences(markdown)});
 }
});
test('multi-section notes retain all the links Desktop captures inside comments',()=>{
 const paths=oracleCapture.notes['Comments.md'].links.map(ref=>ref.link);
 const note=oracleFiles['Comments.md']+'\n';
 const copies=1200;
 const source=note.repeat(copies);
 assert.ok(Buffer.byteLength(source)>256*1024);
 const bounded=extractBoundedLinkSource(source,{...defaultLinkExtraction,maxReferences:copies*paths.length});
 assert.equal(bounded.complete,true);
 assert.deepEqual(bounded.references.map(ref=>ref.linkText),Array.from({length:copies},()=>paths).flat());
 assert.deepEqual(bounded.references,extractMarkdownLinkReferences(source));
});
test('a complete wikilink has priority over a trailing Markdown destination',()=>{
 const source='[[1]](https://example.invalid) [[Other]](Wrong.md) ![[image.png]](Other.png) [plain](Plain.md)';
 assert.deepEqual(extractMarkdownLinkReferences(source).map(({linkPath,kind,original})=>[linkPath,kind,original]),[
  ['1','link','[[1]]'],['Other','link','[[Other]]'],['image.png','embed','![[image.png]]'],['Plain.md','link','[plain](Plain.md)'],
 ]);
});
test('embeds in Markdown properties do not appear in the link index',()=>{
 const yaml='---\nbanner: "![[image.jpg]]"\nitems: ["![[other.png]]", "[[Note]]"]\n---\n\n![[Body.jpg]]';
 assert.deepEqual(extractMarkdownLinkReferences(yaml).map(({kind,linkPath})=>[kind,linkPath]),[
  ['frontmatter','Note'],['embed','Body.jpg'],
 ]);
});
test('the smoke reports the note path and context for non-JSON link responses',async()=>{
 await assert.rejects(readHeadlessNoteLinks({callTool:async()=>({content:[{text:'invalid'}]})},'Probe.md'),
  /obsidian_note_links returned non-JSON for Probe\.md \(last status: no response\)/);
});
test('Desktop indexes wikilinks inside inline HTML and skips block HTML and comments',()=>{
 const name='InlineHtml.md';
 const project=({original,position})=>({original,position});
 assert.deepEqual(extractMarkdownLinkReferences(oracleFiles[name]).map(project),
  oracleCapture.notes[name].links.map(project));
});
test('math hides links while adjacent Markdown remains visible',()=>{
 assert.deepEqual(linkTexts('$[[InlineMath]]$ [[Visible]]\n\n$$\n[[BlockMath]]\n$$'),['Visible']);
});
test('Desktop uses the complete property path for objects and lists of objects',()=>{
 const name='ObjectProperties.md';
 const actual=extractMarkdownLinkReferences(oracleFiles[name])
  .filter(({kind})=>kind==='frontmatter').map(({frontmatterKey})=>frontmatterKey);
 assert.deepEqual(actual,oracleCapture.notes[name].frontmatterLinks.map(({key})=>key));
});
test('currency and dollars in link destinations do not open or close math',()=>{
 assert.deepEqual(['Costs $5 and [[Money]] then $10','$5 [[V]] $6','[a](A$1.md) [[V]] [b](B$2.md)'].map(linkTexts),[['Money'],['V'],['A$1.md','V','B$2.md']]);
});
test('dollars in autolinks and wikilinks are literal, and formulas still hide links',()=>{
 const samples = [
  ['name+alias@example.com [[V]] [mail](mailto:name@example.com) [[After]]',['V','After']],
  ['https://e.com/$a [[V]] https://e.com/$b',['V']],
  ['<https://e.com/$a> [[V]] <https://e.com/$b>',['V']],
  ['[[Budget $5k]] then [[V]] and [[Tax$]]',['Budget $5k','V','Tax$']],
  ['$x$ $[[H]]$ [[V]]\n\n$$\n[[Hide me]]\n$$',['V']],
 ];
 for (const [source, expected] of samples) assert.deepEqual(linkTexts(source),expected);
});
test('external email autolinks leave adjacent vault references visible',()=>{
 assert.deepEqual(linkTexts('name+alias@example.com [[V]] <other@example.com> [mail](mailto:name@example.com) [[After]]'),['V','After']);
});
test('wikilink aliases keep square brackets and triples resolve the inner target',()=>{
 const links=extractMarkdownLinkReferences('[[V|a[b]] [[[V]]] [[Other|a]b]]\n[[Broken|a[b\n[[After]]');
 assert.deepEqual(links.map(({linkPath,displayText})=>[linkPath,displayText]),[
  ['V','a[b'],['V',undefined],['Other','a]b'],['After',undefined],
 ]);
 assert.deepEqual(linkTexts('<span>[[Hidden|</span> [[Visible]]'),['Visible']);
});
test('a rejected alias spanning code or HTML does not consume the next wikilink',()=>{
 for (const source of ['[[A|b `x` [[C]]','[[A|b <i>x</i> [[C]]']) {
  assert.deepEqual(linkTexts(source),['C']);
 }
});
test('a double bracket opens a new wikilink inside an unfinished alias',()=>{
 assert.deepEqual(linkTexts('[[A|b [[C]]'),['C']);
});
test('the wikilink shortcut agrees with the Markdown tree on a fixed and generated corpus',()=>{
 const corpus=[
  '---\r\nrelated: "[[One|a[b]]"\r\n---\r\n[[One]] and ![[Two#Heading]]',
  '[[Visible]] (ordinary parentheses) [spaced] : [[Also visible]]',
  '[ref][id]\n\n[id]: Target.md\n\n[id] : [[Visible]]',
  '[[A|b `x` [[C]] and [[Open|alias [[Next]]',
  '[[A %% x %% B|a[b] %% hide %% c]] and %% [[Hide]] %% [[Keep]]',
  'https://example.test/$part [[Keep]] $[[Math]]$ <i>[[HTML]]</i>',
  '    [[Indented]]\n\n~~~\n[[Fenced]]\n~~~\n\n[[Visible]]',
  '[[Note|a\\[[literal]] [[[Triple]]] and \\[[Escaped]]',
 ];
 const fragments=[
  '[[One]]','![[Two#^block]]','[[Folder/Three|a[b]]','[[Open|label [[Inner]]',
  '[[A %% ignored %% B]]','%% [[Hidden]] %%','[[C|left]right]]','(prose)','[loose] :',
  '`[[Code]]`','~~~','<i>[[HTML]]</i>','$[[Math]]$','    [[Indent]]','\t[[Tab]]',
  '[label](Other.md)','[ref][id]','[id]: Target.md','https://example.test/[[URL]]','www.example.test/$x',
  '\\[[Escaped]]','[[[Triple]]]','**[[Bold]]**','[nested [label]]','%% unclosed',
 ];
 let seed=0x2401;
 const pick=items=>{
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  return items[(seed>>>16)%items.length];
 };
 for (let i=0;i<320;i++) {
  const choices=i%2===0 ? fragments.slice(0,9) : fragments;
  const separator=pick([' ','\n','\n\n','\r\n']);
  const body=Array.from({length:3+(i%9)},()=>pick(choices)).join(separator);
  corpus.push(i%5===0 ? '---\nrelated: "[[Meta]]"\n---\n'+body : body);
 }
 for (const [index,source] of corpus.entries()) {
  assert.deepEqual(extractMarkdownLinkReferences(source),
   extractMarkdownLinkReferences(source,{forceMarkdownTree:true}),`corpus case ${index}: ${JSON.stringify(source)}`);
 }
});
test('unpaired inline HTML is scoped to its paragraph',()=>{
 assert.deepEqual(linkTexts('a <span>x\n\n[[P2]]\n\n</span> [[V]]'),['P2','V']);
});
test('filesystem links preserve observations and reconcile edits, destination ambiguity, and restart', async () => {
 const vault=fs.mkdtempSync(path.join(root,'links-'));
 const previous={obsidianVaultPath:config.obsidianVaultPath,obsidianCacheSource:config.obsidianCacheSource,
  obsidianSharedCacheDbPath:config.obsidianSharedCacheDbPath,obsidianRuntimeMode:config.obsidianRuntimeMode,
  obsidianVaultExcludePatterns:config.obsidianVaultExcludePatterns};
 Object.assign(config,{obsidianVaultPath:vault,obsidianCacheSource:'filesystem',obsidianSharedCacheDbPath:path.join(vault,'cache.sqlite'),
  obsidianVaultExcludePatterns:[...config.obsidianVaultExcludePatterns,'Private/**','!.included/allowed.pdf']});
 const file=(name)=>path.join(vault,name);
 function write(name,content='Synthetic note.') {
  fs.mkdirSync(path.dirname(file(name)),{recursive:true});
  fs.writeFileSync(file(name),content,'utf8');
 }
 const source=[
  '\uFEFF---','related: ["[[People/Ada|Ada]]"]','---',
  '[[ada#Life|Lovelace]] ![[../B/Shared]] [encoded](../Space%20Name.md#Shown%20Here)',
  '[[#Local]] [[Shared]] [[Gone#a]] [[Gone#b]] [[Gone]] `[[Code]]`',
  '[[./Shared]] [[A/Shared]] [reference][note]',
  '![](img.png) ![](missing.png) [short](Another) [[Private/Target]] [[README]]',
  '', '[note]: ../Space%20Name.md',
 ].join('\r\n');
 write('Notes/Source.md',source);
 for (const {seed,source} of fragmentLabels.cases) write('Fragments-'+seed+'.md',source);
 write('Notes/People/Ada.md','# Life\n');
 write('A/Shared.md');
 write('B/Shared.md');
 write('0-Long/Shared.md');
 write('Space Name.md');
 write('Another.md','[[Notes/People/Ada]] [[Notes/People/Ada]]');
 write('Private/Target.md','[[Notes/People/Ada]]');
 write('node_modules/pkg/README.md');
 write('img.png');
 write('.hidden/doc.pdf');
 write('.included/allowed.pdf');
 write('.included/other.pdf');
 write('Hidden targets.md','![[doc.pdf]] ![[allowed.pdf]] ![[other.pdf]]');
 // Populate a cache from before the filesystem link index existed.
 config.obsidianRuntimeMode='hybrid';
 let cache=new VaultCacheService();
 const readLinks=(filePath,limit=200)=>processObsidianNoteLinks({filePath,limit},context,undefined,cache);
 const read=async(filePath,limit)=>{
  try {
   return await readLinks(filePath,limit);
  } catch(error) {
   if (!isIndexPending(error)) throw error;
   await cache.linkIndexRun;
   return readLinks(filePath,limit);
  }
 };
 try {
  await cache.refreshCache();
  assert.equal(cache.isReady(),true);
  await cache.close();
  config.obsidianRuntimeMode='headless-readonly';
  cache=new VaultCacheService();
  assert.equal(cache.isReady(),false);
  cache.waitUntilReady=()=>{ throw new Error('headless reads must await reconciliation, never a readiness deadline'); };
  await cache.buildVaultCache();
  assert.equal(cache.isReady(),true);
  assert.equal(await cache.readFilesystemNoteContent('Notes/Source.md',context),source);
  await assert.rejects(readLinks('Notes/People/Ada.md'),(error)=>{
   assert.ok(isIndexPending(error));
   const response=publicMcpToolErrorPayload(error,{
    operation:'test',toolName:'obsidian_note_links',params:{filePath:'Notes/People/Ada.md'},
   });
   assert.equal(response.error.code,'SERVICE_UNAVAILABLE');
   assert.equal(response.error.details.reasonCode,'headless_link_index_building');
   assert.equal(response.error.details.retryable,true);
   return true;
  });
  await cache.linkIndexRun;
  for (const {seed,links} of fragmentLabels.cases) {
   const {outgoing}=await read('Fragments-'+seed+'.md');
   assert.deepEqual(fragmentObservations(outgoing),fragmentObservations(links));
  }
  const result=await read('Notes/Source.md');
  assert.deepEqual((await read('Hidden targets.md')).outgoing.map(({linkText,resolution})=>[linkText,resolution.targetPath ?? null]),[
   ['doc.pdf',null],['allowed.pdf','.included/allowed.pdf'],['other.pdf',null],
  ]);
  assert.equal(result.path,'Notes/Source.md');
  assert.equal(result.provenance.sourceMetadata,'filesystem');
  assert.deepEqual(result.outgoing.map(({kind,linkText,resolution,displayText,frontmatterKey})=>
   [kind,linkText,resolution.targetPath ?? null,displayText ?? null,frontmatterKey ?? null]),[
   ['frontmatter','People/Ada','Notes/People/Ada.md','Ada','related.0'],
   ['link','ada#Life','Notes/People/Ada.md','Lovelace',null],
   ['embed','../B/Shared','B/Shared.md',null,null],
   ['link','../Space Name.md#Shown Here','Space Name.md','encoded',null],
   ['link','#Local','Notes/Source.md','Local',null],
   ['link','Shared','A/Shared.md',null,null],
   ['link','Gone#a',null,'Gone > a',null],
   ['link','Gone#b',null,'Gone > b',null],
   ['link','Gone',null,null,null],
   ['link','./Shared',null,null,null],
   ['link','A/Shared','A/Shared.md',null,null],
   ['link','../Space Name.md','Space Name.md','reference',null],
   ['embed','img.png','img.png',null,null],
   ['embed','missing.png',null,null,null],
   ['link','Another','Another.md','short',null],
   ['link','Private/Target','Private/Target.md',null,null],
   ['link','README',null,null,null],
  ]);
  assert.deepEqual(result.outgoing[1].position.start,{line:3,col:0,offset:source.indexOf('[[ada')});
  assert.deepEqual(result.outgoing[1].subpathValidation,{status:'unknown',reason:'target_cache_unavailable'});
  assert.deepEqual(result.unresolved,[{linkText:'./Shared',count:1},{linkText:'Gone',count:3},{linkText:'README',count:1},{linkText:'missing.png',count:1}]);
  assert.deepEqual(result.outgoing.find(({linkText})=>linkText==='Shared').resolution,{status:'resolved',targetPath:'A/Shared.md',ambiguous:true});
  await assert.rejects(read('Private/Target.md'),(error)=>error.code==='NOT_FOUND');
  assert.deepEqual((await read('Notes/People/Ada.md')).backlinks,[
   {sourcePath:'Another.md',count:2},{sourcePath:'Notes/Source.md',count:2},
  ]);
  const bounded=await read('Notes/People/Ada.md',1);
  assert.deepEqual(bounded.backlinks,[{sourcePath:'Another.md',count:2}]);
  assert.deepEqual(bounded.coverage.backlinks,{available:true,total:2,returned:1,truncated:true});
  const boundedSource=await read('Notes/Source.md',1);
  assert.deepEqual(boundedSource.coverage.outgoing,{available:true,total:17,returned:1,truncated:true});
  assert.deepEqual(boundedSource.coverage.unresolved,{available:true,total:4,returned:1,truncated:true});
  await assert.rejects(read('Missing.md'),(error)=>error.code==='NOT_FOUND');
  await assert.rejects(read('Notes/../Another.md'),(error)=>error.code==='VALIDATION_ERROR');

  fs.unlinkSync(file('B/Shared.md'));
  fs.unlinkSync(file('0-Long/Shared.md'));
  write('Another.md','Changed content with no links.');
  await cache.refreshCache();
  assert.deepEqual((await read('A/Shared.md')).backlinks,[{sourcePath:'Notes/Source.md',count:2}]);
  assert.deepEqual((await read('Notes/People/Ada.md')).backlinks,[{sourcePath:'Notes/Source.md',count:2}]);
  write('Notes/Shared.md');
  await cache.updateFileVerified('Notes/Shared.md',context);
  await cache.close();
  cache=new VaultCacheService();
  assert.equal(cache.isReady(),true);
  assert.deepEqual((await read('Notes/Shared.md')).backlinks,[{sourcePath:'Notes/Source.md',count:2}]);

  let restContent='[[Notes/Shared]]';
  const rest=new VaultCacheService({
   listFiles:async()=>['A/Shared.md','Notes/Source.md','Notes/People/Ada.md','Notes/Shared.md','Space Name.md','Another.md','Hidden targets.md'],
   getFileMetadata:async()=>({ctime:1,mtime:2,size:1}),
   getFileContent:async(p)=>({path:p,content:p==='/Another.md'?restContent:fs.readFileSync(file(p.slice(1)),'utf8'),stat:{ctime:1,mtime:2,size:1}}),
  });
  try {
   cache.readCacheRow=()=>{ throw new Error('shared-cache reconciliation must not open disk notes'); };
   config.obsidianCacheSource='rest';
   await rest.refreshCache(true);
   assert.equal(rest.getStats().refreshSource,'rest');
   assert.equal(cache.getStats().refreshSource,'filesystem');
   config.obsidianCacheSource='filesystem';
   assert.deepEqual((await read('Notes/Shared.md')).backlinks,[{sourcePath:'Another.md',count:1},{sourcePath:'Notes/Source.md',count:2}]);
   assert.equal((await cache.getEntry('/Another.md')).content,restContent);
   config.obsidianCacheSource='rest';
   restContent='Changed through Local REST.';
   assert.deepEqual(await rest.updateFileVerified('Another.md',context),{ok:true,disposition:'updated'});
   assert.equal(rest.getStats().refreshSource,'rest');
   assert.equal(cache.getStats().refreshSource,'filesystem');
   config.obsidianCacheSource='filesystem';
   assert.equal(await cache.readFilesystemNoteContent('Another.md',context),restContent);
   assert.equal((await cache.getEntry('/Another.md')).content,restContent);
   await assert.rejects(readLinks('Notes/Shared.md'),isIndexPending);
   assert.deepEqual((await read('Notes/Shared.md')).backlinks,[{sourcePath:'Notes/Source.md',count:2}]);
  } finally {
   await rest.close();
  }
 } finally {
  await cache.close();
  Object.assign(config,previous);
 }
});

async function linkFixture(run, extraction=defaultLinkExtraction) {
 const vault=fs.mkdtempSync(path.join(root,'link-worker-'));
 const previous={obsidianVaultPath:config.obsidianVaultPath,obsidianCacheSource:config.obsidianCacheSource,
  obsidianSharedCacheDbPath:config.obsidianSharedCacheDbPath,obsidianLinkExtraction:config.obsidianLinkExtraction};
 Object.assign(config,{obsidianVaultPath:vault,obsidianCacheSource:'filesystem',
  obsidianSharedCacheDbPath:path.join(vault,'cache.sqlite'),obsidianLinkExtraction:extraction});
 const write=(name,content)=>fs.writeFileSync(path.join(vault,name),content,'utf8');
 write('A.md','[[Target]]');
 write('Target.md','# Target');
 let cache=new VaultCacheService();
 try {
  await run({
   get cache(){return cache;}, write,
   read:()=>cache.readFilesystemNoteLinks('Target.md',200,context),
   reopen:async()=>{await cache.close();cache=new VaultCacheService();},
  });
 } finally {
  await cache.close();
  Object.assign(config,previous);
 }
}

test('an empty property wikilink resolves back to the source note',()=>linkFixture(async f=>{
 f.write('Self.md','---\nrelated: "[[]]"\n---\n');
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const result=await f.cache.readFilesystemNoteLinks('Self.md',200,context);
 assert.deepEqual(result.outgoing.map(({kind,linkPath,resolution})=>[kind,linkPath,resolution.targetPath]),
  [['frontmatter','','Self.md']]);
 assert.deepEqual(result.backlinks,[{sourcePath:'Self.md',count:1}]);
 assert.deepEqual(result.unresolved,[]);
}));

test('a persisted v17 link index is rebuilt with inline HTML links after restart',()=>linkFixture(async f=>{
 const name='InlineHtml.md';
 const paths=oracleCapture.notes[name].links.map(({link})=>link);
 const read=async()=>(await f.cache.readFilesystemNoteLinks(name,200,context)).outgoing.map(({linkText})=>linkText);
 f.write(name,oracleFiles[name]);
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 assert.deepEqual(await read(),paths);
 const source='/'+name;
 const db=f.cache.db;
 db.exec('BEGIN IMMEDIATE');
 try {
  const replaced=db.prepare("UPDATE markdown_link_files SET hash = 'v17:' || substr(hash, 5) WHERE path = ?").run(source);
  const removed=db.prepare('DELETE FROM markdown_link_refs WHERE source = ?').run(source);
  assert.equal(replaced.changes,1);
  assert.equal(removed.changes,paths.length);
  db.exec('COMMIT');
 } catch(error) {
  db.exec('ROLLBACK');
  throw error;
 }
 await f.reopen();
 await assert.rejects(read(),isIndexPending);
 await f.cache.linkIndexRun;
 assert.deepEqual(await read(),paths);
}));

test('unresolved Markdown keys omit the extension and aggregate fragments',()=>linkFixture(async f=>{
 f.write('MissingLinks.md','[[Missing#a]] [[Missing.md#b]] [first](Missing.md) [[Missing]] [[file.png]]');
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const result=await f.cache.readFilesystemNoteLinks('MissingLinks.md',200,context);
 assert.equal(result.coverage.unresolved.total,2);
 assert.deepEqual(result.unresolved,[{linkText:'Missing',count:4},{linkText:'file.png',count:1}]);
 assert.deepEqual(result.outgoing.map(ref=>ref.linkPath),['Missing','Missing.md','Missing.md','Missing','file.png']);
}));

test('link refusals expose the shared text cache state from another connection',()=>linkFixture(async f=>{
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const writer=new VaultCacheService();
 try {
  for (const [state,reason] of [
   ['building','headless_link_cache_refreshing'],
   ['pending-events','headless_link_cache_events_pending'],
   ['uncertain','headless_link_cache_uncertain'],
  ]) {
   writer.db.prepare("UPDATE shared_cache_metadata SET value = ? WHERE key = 'refresh_state'").run(state);
   await assert.rejects(f.read(),error=>{
    const {error:publicError}=publicMcpToolErrorPayload(error,{
     operation:'test',toolName:'obsidian_note_links',params:{filePath:'Target.md'},
    });
    assert.equal(publicError.code,'SERVICE_UNAVAILABLE');
    assert.equal(publicError.details.reasonCode,reason);
    assert.equal(publicError.details.retryable,true);
    return true;
   });
  }
  writer.db.prepare("UPDATE shared_cache_metadata SET value = 'complete' WHERE key = 'refresh_state'").run();
  assert.deepEqual((await f.read()).backlinks,[{sourcePath:'A.md',count:1}]);
 } finally { await writer.close(); }
}));

function pauseAfterFirstLinkBatch(cache) {
 const index=cache.markdownLinks;
 const reconcile=index.reconcileBatch.bind(index);
 return new Promise(resolve=>{
  index.reconcileBatch=async(afterPath,accept,indexPaths)=>{
   index.reconcileBatch=reconcile;
   const result=await reconcile(afterPath,file=>file==='/A.md' && accept(file),indexPaths);
   resolve();
   return result;
  };
 });
}

function isIndexPending(error) {
 return error.code==='SERVICE_UNAVAILABLE' &&
  error.details?.reasonCode==='headless_link_index_building' && error.details.retryable===true;
}

test('a local update behind the link cursor cannot yield stale backlinks',()=>linkFixture(async f=>{
 const firstBatch=pauseAfterFirstLinkBatch(f.cache);
 await f.cache.buildVaultCache();
 await firstBatch;
 f.write('A.md','[[Other]]');
 // Read the fixture synchronously to finish this real cache write before the next index batch.
 f.cache.readCacheRow=async file=>({path:file,ctime:1,mtime:2,size:9,hash:'local-edit',content:fs.readFileSync(path.join(config.obsidianVaultPath,file.slice(1)),'utf8')});
 assert.deepEqual(await f.cache.updateFileVerified('A.md',context),{ok:true,disposition:'updated'});
 await assert.rejects(f.read(),isIndexPending);
 await f.cache.linkIndexRun;
 assert.deepEqual((await f.read()).backlinks,[]);
}));

test('restart resumes a committed partial link index without exposing it',()=>linkFixture(async f=>{
 f.write('Z.md','[[Target]]');
 const firstBatch=pauseAfterFirstLinkBatch(f.cache);
 await f.cache.buildVaultCache();
 await firstBatch;
 await f.reopen();
 const stored=f.cache.db.prepare('SELECT path FROM markdown_link_files ORDER BY path').all();
 assert.deepEqual(stored.map(row=>row.path),['/A.md']);
 assert.equal(f.cache.isReady(),true);
 await assert.rejects(f.read(),isIndexPending);
 await f.cache.linkIndexRun;
 assert.deepEqual((await f.read()).backlinks,[{sourcePath:'A.md',count:1},{sourcePath:'Z.md',count:1}]);
}));

test('restart rebuilds a stale v11 link projection from unchanged note content',()=>linkFixture(async f=>{
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const {largeNoteBytes,sectionBytes,maxReferences}=config.obsidianLinkExtraction;
 f.cache.db.prepare(`
  UPDATE markdown_link_files
  SET hash = ? || (SELECT hash FROM file_cache WHERE path = '/A.md')
  WHERE path = '/A.md';
 `).run(`v11:${largeNoteBytes}:${sectionBytes}:${maxReferences}:`);
 f.cache.db.exec("DELETE FROM markdown_link_refs WHERE source = '/A.md'");
 await f.reopen();
 await assert.rejects(f.read(),isIndexPending);
 await f.cache.linkIndexRun;
 assert.deepEqual((await f.read()).backlinks,[{sourcePath:'A.md',count:1}]);
}));

test('an indexing error rolls back the whole batch and a later link request retries it',()=>linkFixture(async f=>{
 f.write('Z.md','[[Target]]');
 f.cache.db.exec(`
  CREATE TRIGGER fixture_reject_link BEFORE INSERT ON markdown_link_refs
  WHEN NEW.source = '/Z.md'
  BEGIN SELECT RAISE(ABORT,'synthetic index failure'); END
 `);
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 assert.equal(f.cache.db.prepare('SELECT count(*) AS count FROM markdown_link_files').get().count,0);
 f.cache.db.exec('DROP TRIGGER fixture_reject_link');
 const reconcile=f.cache.markdownLinks.reconcileBatch.bind(f.cache.markdownLinks);
 let published;
 const rebuilt=new Promise(resolve=>{published=resolve;});
 f.cache.markdownLinks.reconcileBatch=async (...args)=>{const result=await reconcile(...args); if(result!==undefined) published(); return result;};
 assert.equal(await f.cache.readFilesystemNoteContent('A.md',context),'[[Target]]');
 await assert.rejects(f.read(),isIndexPending);
 f.cache.linkIndexRetryTimer.ref();
 await rebuilt;
 await f.cache.linkIndexRun;
 assert.deepEqual((await f.read()).backlinks,[{sourcePath:'A.md',count:1},{sourcePath:'Z.md',count:1}]);
}));

test('a foreign SQLite writer defers indexing without marking notes as limited',()=>linkFixture(async f=>{
 f.write('Z.md','[[Target]]');
 const writer=new DatabaseSync(config.obsidianSharedCacheDbPath);
 const index=f.cache.markdownLinks;
 const reconcile=index.reconcileBatch.bind(index);
 let blocked,published;
 const lockHit=new Promise(resolve=>{blocked=resolve;});
 const rebuilt=new Promise(resolve=>{published=resolve;});
 let attempt=0;
 index.reconcileBatch=(cursor,accept,write)=>reconcile(cursor,accept,async paths=>{
  if (++attempt===1) {
   writer.exec('BEGIN IMMEDIATE');
   try {
    await write(paths);
    blocked(undefined);
   } catch(error) {
    blocked(error);
    throw error;
   } finally {
    writer.exec('ROLLBACK');
   }
  }
  await write(paths);
  published();
 });
 try {
  await f.cache.buildVaultCache();
  const failure=await lockHit;
  assert.match(failure?.message ?? '',/markdown_link_storage_failed/);
  assert.equal(failure.kind,'busy');
  assert.equal(f.cache.db.prepare('SELECT count(*) AS n FROM markdown_link_files').get().n,0);
  await f.cache.linkIndexRun;
  f.cache.linkIndexRetryTimer.ref();
  await rebuilt;
  await f.cache.linkIndexRun;
  const target=await f.read();
  assert.equal(target.indexCoverage,undefined);
  assert.deepEqual(target.backlinks,[{sourcePath:'A.md',count:1},{sourcePath:'Z.md',count:1}]);
 } finally {writer.close();}
}));

const nestedBrackets='['.repeat(16_000)+'](Target.md)'+']'.repeat(16_000);
const pathologicalNote=`${nestedBrackets}\n\n${nestedBrackets}\n\n`.padEnd(80*1024,'[');
test('the 80 KiB note gets two delayed retries at cap three and settles until edited',{timeout:45_000},()=>linkFixture(async f=>{
 f.write('Poison.md',pathologicalNote);
 f.write('Z.md','[[Target]]');
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const failed=await f.cache.readFilesystemNoteLinks('Poison.md',20,context);
 assert.equal(failed.indexCoverage.sourceComplete,false);
 assert.deepEqual(failed.indexCoverage.limitedSources,[{path:'Poison.md',reason:'timeout'}]);
 assert.ok(f.cache.db.prepare("SELECT retry_at FROM markdown_link_files WHERE path='/Poison.md'").get().retry_at > 0);
 assert.deepEqual(failed.outgoing,[]);
 const target=await f.read();
 assert.deepEqual(target.backlinks,[{sourcePath:'A.md',count:1},{sourcePath:'Z.md',count:1}]);
 assert.equal(target.indexCoverage.backlinksComplete,false);

 await f.reopen();
 const row=f.cache.db.prepare("SELECT hash, retry_at FROM markdown_link_files WHERE path='/Poison.md'");
 const originalHash=row.get().hash;
 for (const delayedRetry of [1,2]) {
  f.cache.db.exec("UPDATE markdown_link_files SET retry_at=0 WHERE path='/Poison.md'");
  await f.cache.buildVaultCache();
  await f.cache.linkIndexRun;
  assert.equal(row.get().hash,originalHash);
  if (delayedRetry===1) assert.ok(row.get().retry_at>0,'the second timeout leaves another retry at cap three');
 }
 assert.equal(row.get().retry_at,null);
 const settled=await f.cache.readFilesystemNoteLinks('Poison.md',20,context);
 assert.deepEqual(settled.indexCoverage.limitedSources,[{path:'Poison.md',reason:'region'}]);
 assert.deepEqual(settled.outgoing,[]);

 await f.reopen();
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 assert.equal(f.cache.markdownLinks.nextRetryTime(),undefined);
 f.write('Poison.md','[[Target]]');
 await f.cache.updateFileVerified('Poison.md',context);
 await f.cache.linkIndexRun;
 assert.deepEqual((await f.read()).backlinks,[{sourcePath:'A.md',count:1},{sourcePath:'Poison.md',count:1},{sourcePath:'Z.md',count:1}]);
 assert.equal((await f.read()).indexCoverage,undefined);
},{...defaultLinkExtraction,parseTimeoutMs:100,maxRetryAttempts:3}));

test('every supported failure cap allows exactly cap minus one delayed retries',()=>linkFixture(async f=>{
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const expire=f.cache.db.prepare('UPDATE markdown_link_files SET retry_at=0 WHERE path=? AND retry_at IS NOT NULL');
 for (let cap=1;cap<=10;cap++) {
  const index=new MarkdownLinkIndex(f.cache.db,{...defaultLinkExtraction,maxRetryAttempts:cap},false);
  for (const skipReason of ['timeout','oom']) {
   const path=skipReason==='timeout'?'/A.md':'/Target.md';
   for (let attempt=1;attempt<=cap;attempt++) {
    const [source]=index.describeSources([path]);
    index.indexSources([{...source,skipReason}],()=>{});
    assert.equal(expire.run(path).changes,Number(attempt<cap),`${skipReason} cap ${cap}, attempt ${attempt}`);
   }
   assert.ok(index.readIndexCoverage(path).limitedSources.some(source=>source.path===path.slice(1)&&source.reason==='region'));
  }
  assert.equal(index.nextRetryTime(),undefined);
 }
}));

test('a completed bounded extraction keeps the timed-out table links without a retry',()=>linkFixture(async f=>{
 const rows=4500;
 f.write('Table.md','| a | b |\n|---|---|\n'+'| [[Target]] | [b](Other.md) |\n'.repeat(rows));
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const read=()=>f.cache.readFilesystemNoteLinks('Table.md',2,context);
 const first=await read();
 assert.equal(first.coverage.outgoing.total,2*rows);
 assert.equal(first.indexCoverage.sourceComplete,false);
 await f.reopen();
 const retry=f.cache.db.prepare("SELECT retry_at FROM markdown_link_files WHERE path='/Table.md'");
 assert.equal(retry.get().retry_at,null);
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 assert.equal((await read()).coverage.outgoing.total,2*rows);
 assert.equal(f.cache.markdownLinks.nextRetryTime(),undefined);
},{...defaultLinkExtraction,parseTimeoutMs:100}));

test('an exhausted worker schedules a bounded retry without delaying later notes',()=>linkFixture(async f=>{
 f.write('Poison.md','[x](Target.md) '.repeat(40_000)+'\n\n[[Target]]');
 f.write('Z.md','[[Target]]');
 f.write('Unrelated.md','No links');
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const poison=await f.cache.readFilesystemNoteLinks('Poison.md',20,context);
 assert.equal(poison.indexCoverage.sourceComplete,false);
 assert.deepEqual(poison.outgoing,[]);
 const target=await f.read();
 assert.deepEqual(target.backlinks,[{sourcePath:'A.md',count:1},{sourcePath:'Z.md',count:1}]);
 assert.deepEqual(target.indexCoverage,{reason:'bounded_large_note_extraction',
  sourceComplete:true,backlinksComplete:false,limitedSourceCount:1,limitedSources:[{path:'Poison.md',reason:'oom'}]});
 assert.equal((await f.cache.readFilesystemNoteLinks('Unrelated.md',20,context)).indexCoverage,undefined);

 await f.reopen();
 const retry=f.cache.db.prepare("SELECT retry_at FROM markdown_link_files WHERE path='/Poison.md'");
 assert.ok(retry.get().retry_at>0);
 f.cache.db.exec("UPDATE markdown_link_files SET retry_at=0 WHERE path='/Poison.md'");
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const recovered=await f.cache.readFilesystemNoteLinks('Poison.md',20,context);
 assert.deepEqual(recovered.outgoing.map(link=>link.linkPath),['Target']);
 assert.deepEqual(recovered.indexCoverage.limitedSources,[{path:'Poison.md',reason:'region'}]);
 assert.equal(retry.get().retry_at,null);
},{...defaultLinkExtraction,largeNoteBytes:1024*1024}));

test('incremental rebuilds reuse the worker while publishing new backlinks',()=>linkFixture(async f=>{
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const thread=f.cache.linkIndexWorker.worker.threadId;
 f.write('A.md','[[Other]]');
 await f.cache.updateFileVerified('A.md',context);
 await f.cache.linkIndexRun;
 assert.deepEqual((await f.read()).backlinks,[]);
 assert.equal(f.cache.linkIndexWorker.worker.threadId,thread);
}));

test('configured budgets retain a limited source and scope its backlinks across a restart',()=>linkFixture(async f=>{
 f.write('A.md',('paragraph '.repeat(50)+'\n\n').repeat(10)+'[[Other]] [[Missing]] [[Target]]');
 f.write('Other.md','Other');
 f.write('Unrelated.md','Unrelated');
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 await f.reopen();
 const source=await f.cache.readFilesystemNoteLinks('A.md',20,context);
 assert.deepEqual(source.outgoing.map(ref=>[ref.linkPath,ref.confidence]),
  [['Other','uncertain'],['Missing','uncertain']]);
 assert.deepEqual(source.unresolved,[{linkText:'Missing',count:1,confidence:'uncertain'}]);
 assert.deepEqual((await f.cache.readFilesystemNoteLinks('Other.md',20,context)).backlinks,
  [{sourcePath:'A.md',count:1,confidence:'uncertain'}]);
 assert.deepEqual(source.indexCoverage,{reason:'bounded_large_note_extraction',
  sourceComplete:false,backlinksComplete:true,limitedSourceCount:1,limitedSources:[{path:'A.md',reason:'cap'}]});
 const target=await f.read();
 assert.deepEqual(target.backlinks,[]);
 assert.deepEqual(target.indexCoverage,{reason:'bounded_large_note_extraction',
  sourceComplete:true,backlinksComplete:false,limitedSourceCount:1,limitedSources:[{path:'A.md',reason:'cap'}]});
 assert.equal((await f.cache.readFilesystemNoteLinks('Unrelated.md',20,context)).indexCoverage,undefined);
},{largeNoteBytes:4096,sectionBytes:1024,maxReferences:2,batchBytes:4096}));

test('wildcard link coverage reports at most 20 responsible sources and the full count',()=>linkFixture(async f=>{
 const paths=Array.from({length:23},(_,i)=>'Source '+String(i).padStart(2,'0')+'.md');
 for (const path of paths) f.write(path,'intro. '.repeat(600)+'\n\n[[Other]] [[A&amp;B]]');
 await f.cache.buildVaultCache();
 await f.cache.linkIndexRun;
 const {indexCoverage}=await f.read();
 const limitedSources=paths.slice(0,20).map(path=>({path,reason:'cap'}));
 assert.deepEqual(indexCoverage,{reason:'bounded_large_note_extraction',sourceComplete:true,
  backlinksComplete:false,limitedSourceCount:paths.length,limitedSources});
 await assert.rejects(processObsidianNoteLinks({filePath:'Target.md',requireComplete:true},context,undefined,f.cache),failure=>{
  const {error}=publicMcpToolErrorPayload(failure,{
   operation:'test',toolName:'obsidian_note_links',params:{requireComplete:true},
  });
  assert.equal(error.details.reasonCode,'headless_link_coverage_incomplete');
  assert.equal(error.details.limitedSourceCount,paths.length);
  assert.deepEqual(error.details.limitedSources,limitedSources);
  return true;
 });
},{...defaultLinkExtraction,largeNoteBytes:4096,maxReferences:1}));

test('healthz responds while the worker handles a five MiB note',()=>linkFixture(async f=>{
 const oversizedCode='hidden [[Target]]\n'.repeat(307_000);
 f.write('Large.md','```text\n'+oversizedCode+'```\n\n[[Target]]');
 const app=new Hono();
 app.get('/healthz',createHttpObservability().livenessHandler);
 let server;
 const {port}=await new Promise(resolve=>{
  server=serve({fetch:app.fetch,port:0,hostname:'127.0.0.1'},resolve);
 });
 try {
  const index=f.cache.markdownLinks;
  const reconcile=index.reconcileBatch.bind(index);
  let checkedHealth=false;
  index.reconcileBatch=(afterPath,accept,indexPaths)=>reconcile(afterPath,accept,async paths=>{
   if(!paths.includes('/Large.md')) return indexPaths(paths);
   const probe=fetch('http://127.0.0.1:'+port+'/healthz',{signal:AbortSignal.timeout(2000)})
    .then(async response=>{
     assert.equal(response.status,200);
     assert.equal((await response.json()).state,'live');
     assert.ok(f.cache.linkIndexRun);
     checkedHealth=true;
    });
   await Promise.all([probe,indexPaths(paths)]);
  });
  await f.cache.buildVaultCache();
  assert.equal(f.cache.isReady(),true);
  await f.cache.linkIndexRun;
  assert.equal(checkedHealth,true);
  const result=await f.read();
  assert.deepEqual(result.backlinks,[{sourcePath:'A.md',count:1},{sourcePath:'Large.md',count:1}]);
  assert.equal(result.indexCoverage,undefined);
 } finally {
  await new Promise(resolve=>server.close(resolve));
 }
}));
async function readTaskModes(cache){
 const compact=JSON.parse(await processListAllTasks({responseFormat:'json'},context,cache));
 assert.equal(compact.responseMode,'compact');
 assert.equal(compact.count,compact.tasks.length);
 const legacy=JSON.parse(await processListAllTasks({responseFormat:'json',responseMode:'legacy'},context,cache));
 assert.ok(Array.isArray(legacy));
 return [compact.tasks,legacy];
}
after(()=>fs.rmSync(root,{recursive:true,force:true}));
async function fixture(body, files = {'One.md':'- [ ] task-one'}){
 config.obsidianSharedCacheDbPath=path.join(root,crypto.randomUUID()+'.sqlite');
 let fail=false;
 const rest={listFiles:async()=>Object.keys(files),getFileMetadata:async()=>({ctime:1,mtime:2,size:14}),
  getFileContent:async p=>{if(fail)throw new Error('offline');return {path:p,content:files[p.replace(/^\//,'')],stat:{ctime:1,mtime:2,size:14}};}};
 let cache=new VaultCacheService(rest);
 try{await cache.refreshCache(true);await body({get cache(){return cache;},fail:()=>{fail=true;},
  restart:async()=>{await cache.close();cache=new VaultCacheService(rest);},
  openReader:()=>new VaultCacheService(rest),set:v=>{files=v;}});}
 finally{await cache.close();}
}

const dateProperties = {
  day: "2026-04-01",
  localTime: "2026-04-01T13:45:00",
  offsetTime: "2026-04-01T13:45:00+05:30",
};
const dateFields = Object.entries(dateProperties).map(([key, value]) => `${key}: ${value}`);

// Synthetic Markdown files using the property types observed in the parity report.
for (const [name, eol, bom, fields, frontmatter, tags] of [
  [
    "CRLF frontmatter keeps properties and separates metadata from body tags",
    "\r\n", "", ["aliases: [Sample alias]", "tags: [project/demo]", "#metadata-only"],
    { aliases: ["Sample alias"], tags: ["project/demo"] }, ["project/demo", "body"],
  ],
  [
    "a UTF-8 BOM before the opening delimiter keeps frontmatter readable",
    "\n", "\uFEFF", ["title: Sample"],
    { title: "Sample" }, ["body"],
  ],
  [
    "plain YAML dates and datetimes keep their Local REST string values and offsets",
    "\n", "", [...dateFields, "count: 3", "active: true"],
    { ...dateProperties, count: 3, active: true }, ["body"],
  ],
]) {
  test(`cached JSON note reads: ${name}`, () => {
    const content = bom + ["---", ...fields, "---", "Sample #body", ""].join(eol);
    return linkFixture(async ({ cache, write }) => {
      write("Sample.md", content);
      await cache.buildVaultCache();
      await cache.linkIndexRun;
      const result = await processObsidianReadNote(
        { filePath: "Sample.md", format: "json", includeStat: false },
        context,
        undefined,
        cache,
      );
      assert.equal(result.readPath, undefined, "The warmed cache supplies the verified content");
      const { content: markdown, frontmatter: properties, tags: noteTags } = result.content;
      assert.deepEqual({ content: markdown, frontmatter: properties, tags: noteTags }, {
        content,
        frontmatter,
        tags,
      });
    });
  });
}

test("local Bases match date strings and return the written datetime offset", async () => {
  const baseId = "Date properties.base";
  const basePath = path.join(root, baseId);
  fs.writeFileSync(basePath, "views: []\n");
  try {
    const content = ["\uFEFF---", ...dateFields, "---", ""].join("\r\n");
    await fixture(async ({ cache }) => {
      const result = await new LocalBasesService(cache).queryBase(
        baseId,
        { property_only: true, filter: { day: dateProperties.day } },
        context,
      );
      assert.equal(result.rows.length, 1);
      const { day, localTime, offsetTime } = result.rows[0].props;
      assert.deepEqual({ day, localTime, offsetTime }, dateProperties);
    }, { "Sample.md": content });
  } finally {
    fs.unlinkSync(basePath);
  }
});

test('hybrid cache readers see a newer note committed by a separate REST connection',async()=>{
 const previous=config.obsidianRuntimeMode;
 config.obsidianRuntimeMode='hybrid';
 try {
  await fixture(async f=>{
   const reader=f.openReader();
   try {
    assert.equal((await reader.getEntry('/One.md')).content,'- [ ] task-one');
    f.set({'One.md':'- [ ] task-two'});
    assert.deepEqual(await f.cache.updateFileVerified('One.md',context),{ok:true,disposition:'updated'});
    assert.equal((await reader.getEntry('/One.md')).content,'- [ ] task-two');
   } finally { await reader.close(); }
  });
 } finally { config.obsidianRuntimeMode=previous; }
});

for(const kind of ['tasks','bases','tasks-without-service'])test(kind+' refuses durable incomplete cache after failed reconciliation',()=>fixture(async f=>{
 f.cache.markEventWorkPending();await f.restart();f.fail();
 const invoke=()=>kind==='bases'?new LocalBasesService(f.cache).listBases():warmSharedTaskCache(kind==='tasks-without-service'?undefined:f.cache);
 await assert.rejects(invoke,e=>e.code==='SERVICE_UNAVAILABLE');
}));
test('task projection drops disappeared source even when another file replaces its count',()=>fixture(async f=>{
 await warmSharedTaskCache(f.cache);f.set({'Two.md':'- [ ] task-two'});await f.cache.refreshCache(true);
 for(const result of await readTaskModes(f.cache)){
  assert.equal(result.length,1);assert.equal(result[0].description,'task-two');
 }
}));
test('task memory cache keys include content hash when timestamps and size are unchanged',()=>fixture(async f=>{
 for(const first of await readTaskModes(f.cache)) assert.equal(first[0].description,'task-one');
 f.set({'One.md':'- [ ] task-two'});await f.cache.refreshCache(true);
 for(const second of await readTaskModes(f.cache)) assert.equal(second[0].description,'task-two');
}));


test('in-process task readers wait while accepted event work is pending',()=>fixture(async f=>{
 f.cache.markEventWorkPending();
 assert.equal(f.cache.isReady(),false);
 assert.equal(f.cache.getStats().ready,false);
 let settled=false;
 const query=warmSharedTaskCache(f.cache).finally(()=>{settled=true;});
 query.catch(()=>undefined);
 try {
  await new Promise(resolve=>setTimeout(resolve,40));
  assert.equal(settled,false);
 } finally {
  f.cache.settleEventWork();
 }
 await query;
 assert.equal(f.cache.isReady(),true);
}));

test('in-process task readers reprove explicit uncertainty before serving',()=>fixture(async f=>{
 f.set({'One.md':'- [ ] task-two'});
 f.cache.markEventWorkPending();
 f.cache.markFreshnessUncertain();
 f.cache.settleEventWork();
 assert.equal(f.cache.isReady(),false);
 await warmSharedTaskCache(f.cache);
 assert.equal(f.cache.isReady(),true);
 for(const result of await readTaskModes(f.cache)) assert.equal(result[0].description,'task-two');
}));

test('in-process task readers remain unavailable when uncertainty cannot be reverified',()=>fixture(async f=>{
 f.cache.markFreshnessUncertain();
 f.fail();
 await assert.rejects(
  warmSharedTaskCache(f.cache),
  error=>error.code==='SERVICE_UNAVAILABLE',
 );
 assert.equal(f.cache.isReady(),false);
}));

test('task queries wait for an active periodic scan instead of failing on the building marker',()=>fixture(async f=>{
 let release;const barrier=new Promise(resolve=>{release=resolve;});
 const original=f.cache.listAllMarkdownFiles.bind(f.cache);
 f.cache.listAllMarkdownFiles=async(...args)=>{await barrier;return original(...args);};
 const scan=f.cache.refreshCache();await new Promise(resolve=>setTimeout(resolve,10));
 let settled=false;const query=warmSharedTaskCache(f.cache).finally(()=>{settled=true;});query.catch(()=>undefined);
 try { await new Promise(resolve=>setTimeout(resolve,30));assert.equal(settled,false); }
 finally {release();}
 await scan;await query;
}));

for (const partial of [false,true]) test((partial?'partial':'unsupported')+' event endpoints leave periodic cache and direct task queries usable',()=>fixture(async f=>{
 const {CacheEventSupervisor}=await import('../dist/services/obsidianRestAPI/vaultCache/eventSupervisor.js');
 const {LocalRestEventError}=await import('../dist/services/obsidianRestAPI/eventStreams.js');
 const source={consumeVaultEvents:async(event,signal,connected)=>{
  if (!partial || event === 'rename') throw new LocalRestEventError('unsupported');
  connected(); await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
 }};
 const supervisor=new CacheEventSupervisor(source,{
  accepts:()=>true,update:async()=>({ok:true}),
  reconcile:async()=>{await f.cache.refreshCache(true);return f.cache.isReady();},
  uncertain:()=>f.cache.markFreshnessUncertain(),pending:()=>f.cache.markEventWorkPending(),settled:()=>f.cache.settleEventWork(),
 },{retryMinMs:10,retryMaxMs:20,debounceMs:2,reconcileIntervalMs:10});
 try {supervisor.start();await new Promise(resolve=>setTimeout(resolve,100));await warmSharedTaskCache(f.cache);
   assert.equal(supervisor.snapshot().state,partial?'degraded':'unsupported');assert.equal(f.cache.getStats().freshness,'observed');}
 finally {await supervisor.stop();}
}));


test('unsupported events never rescan or downgrade a healthy periodic cache at startup',()=>fixture(async f=>{
 const {CacheEventSupervisor}=await import('../dist/services/obsidianRestAPI/vaultCache/eventSupervisor.js');
 const {LocalRestEventError}=await import('../dist/services/obsidianRestAPI/eventStreams.js');
 f.fail(); let reconciliations=0;
 const supervisor=new CacheEventSupervisor({consumeVaultEvents:async()=>{throw new LocalRestEventError('unsupported');}}, {
  accepts:()=>true,update:async()=>({ok:true}),
  reconcile:async()=>{reconciliations++;await f.cache.refreshCache(true);return f.cache.isReady();},
  uncertain:()=>f.cache.markFreshnessUncertain(),pending:()=>f.cache.markEventWorkPending(),settled:()=>f.cache.settleEventWork(),
 },{retryMinMs:10,retryMaxMs:20,debounceMs:2,reconcileIntervalMs:10});
 try {supervisor.start();await new Promise(resolve=>setTimeout(resolve,60));
  assert.equal(reconciliations,0); assert.equal(f.cache.getStats().freshness,'observed'); await warmSharedTaskCache(f.cache);}
 finally {await supervisor.stop();}
}));


test('prior uncertainty forces content reproof even during an ordinary metadata scan',()=>fixture(async f=>{
 f.set({'One.md':'- [ ] task-two'});f.cache.markFreshnessUncertain();
 await f.cache.refreshCache();assert.equal((await f.cache.getEntry('/One.md')).content,'- [ ] task-two');
 await f.restart();assert.equal(f.cache.isReady(),true);assert.equal((await f.cache.getEntry('/One.md')).content,'- [ ] task-two');
}));
test('failed ordinary reproof cannot clear uncertainty or advance successful evidence',()=>fixture(async f=>{
 const before=f.cache.getStats().lastRefreshAt;f.cache.markFreshnessUncertain();f.fail();
 await f.cache.refreshCache();assert.equal(f.cache.isReady(),false);assert.equal(f.cache.getStats().lastRefreshAt,before);
 await f.restart();assert.equal(f.cache.isReady(),false);
}));
test('healthy ordinary scans retain metadata-based skipping',()=>fixture(async f=>{
 f.fail();await f.cache.refreshCache();assert.equal(f.cache.isReady(),true);assert.equal(f.cache.getStats().freshness,'observed');
}));
test('production-owned unsupported supervisor reports periodic freshness separately',()=>fixture(async f=>{
 const {LocalRestEventError}=await import('../dist/services/obsidianRestAPI/eventStreams.js');
 const mode=config.obsidianRuntimeMode,enabled=config.obsidianCacheEventsEnabled;
 config.obsidianRuntimeMode='live';config.obsidianCacheEventsEnabled=true;
 f.cache.obsidianService.consumeVaultEvents=async()=>{throw new LocalRestEventError('unsupported');};
 try{f.cache.startPeriodicRefresh();const end=Date.now()+2000;
  while(f.cache.getStats().eventCache.state!=='unsupported'&&Date.now()<end)await new Promise(r=>setTimeout(r,10));
  assert.equal(f.cache.getStats().eventCache.state,'unsupported');assert.equal(f.cache.getStats().freshness,'observed');
 }finally{f.cache.stopPeriodicRefresh();config.obsidianRuntimeMode=mode;config.obsidianCacheEventsEnabled=enabled;}
}));
