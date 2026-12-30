import './test-support/isolated-state.mjs';
import assert from 'node:assert/strict';
import { assertHeadlessProfileNames } from "./test-support/assert-headless-profile-names.mjs";
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';import os from 'node:os';import path from 'node:path';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {StdioClientTransport as LegacyStdio} from '@modelcontextprotocol/sdk/client/stdio.js';
import {Client as LegacyClient} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport as LegacyHTTP} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {fixture,token,raw,envelope,revision} from './fixtures/mcp-2026/runtime.mjs';
const root=await mkdtemp(path.join(os.tmpdir(),'optimike-skills-runtime-'));
const skillRoot=path.join(root,'skills');
const rootsFile=path.join(root,'roots.json'), configFile=path.join(root,'skills.json');
const clients=[];let backend;let checks=0;
try{
 for(const name of ['sample','second']){
  await mkdir(path.join(skillRoot,name,'references'),{recursive:true});
  await writeFile(path.join(skillRoot,name,'SKILL.md'),`---\nname: ${name}\ndescription: Actual runtime fixture\nmetadata:\n  version: "1"\n---\n[ref](references/guide.md)\n`);
  await writeFile(path.join(skillRoot,name,'references/guide.md'),'Authoritative supporting bytes.');
 }
 await writeFile(rootsFile,JSON.stringify({version:1,roots:[{id:'fixtures',path:skillRoot,capabilities:['visible','readable']}]}));
 await writeFile(configFile,JSON.stringify({version:1,pageSize:1,skills:['sample','second'].map(name=>({rootId:'fixtures',path:name}))}));
 backend=await fixture({MCP_EXTERNAL_ROOTS_FILE:rootsFile,MCP_SKILLS_CONFIG_FILE:configFile});
 const bearer=await token('skills-runtime');
 const modern=new Client({name:'modern-skills-runtime',version:'1'},{versionNegotiation:{mode:{pin:revision}}});clients.push(modern);
 await modern.connect(new StreamableHTTPClientTransport(new URL(backend.base+'/mcp/full'),{requestInit:{headers:{Authorization:`Bearer ${bearer}`}}}));
 assert.deepEqual(modern.getServerCapabilities().extensions['io.modelcontextprotocol/skills'],{});assert.ok(modern.getServerCapabilities().resources);checks++;
 const tools=(await modern.listTools()).tools;assertHeadlessProfileNames(tools.map(t=>t.name),"full");assert.equal(tools.some(t=>/skills[\/_]/.test(t.name)),false);checks++;
 let page=await raw(backend.base,envelope('skills/list'),bearer);
 assert.equal(page.response.status,200,page.text);assert.equal(page.response.headers.has('mcp-session-id'),false);assert.equal(page.payload.result.resultType,'complete');assert.equal(page.payload.result.skills.length,1);assert.ok(page.payload.result.nextCursor);checks++;
 const first=page.payload.result.skills[0];
 page=await raw(backend.base,envelope('skills/list',{cursor:page.payload.result.nextCursor},2),bearer);
 assert.equal(page.payload.result.skills.length,1);assert.notEqual(page.payload.result.skills[0].uri,first.uri);assert.equal(page.payload.result.nextCursor,undefined);checks++;
 const get=await raw(backend.base,envelope('skills/get',{uri:first.uri},3),bearer);assert.deepEqual(get.payload.result.skill,first);checks++;
 for(const entry of first.resources){
  const result=await raw(backend.base,envelope('resources/read',{uri:entry.uri},4),bearer);
  assert.equal(result.payload.result.resultType,'complete');assert.equal(result.payload.result.cacheScope,'private');assert.equal(result.payload.result.ttlMs,0);
  const c=result.payload.result.contents[0];const bytes=c.text===undefined?Buffer.from(c.blob,'base64'):Buffer.from(c.text);
  assert.equal(entry.digest,'sha256:'+createHash('sha256').update(bytes).digest('hex'));assert.equal(entry.size,bytes.length);checks++;
 }
 assert.ok((await modern.readResource({uri:'optimike://guides/tool-routing'})).contents[0].text.includes('Governed sequence'));checks++;
 for(const route of ['/mcp','/mcp/standard','/mcp/authoring','/mcp/tasks']){
  const list=await raw(backend.base,envelope('skills/list'),bearer,{},route);assert.deepEqual(list.payload.result.skills,[]);checks++;
  const denied=await raw(backend.base,envelope('skills/get',{uri:first.uri},8,'full-administrator'),bearer,{},route);
  assert.ok(denied.payload.error);assert.equal(denied.text.includes(skillRoot),false);assert.equal(denied.text.includes(first.uri),false);checks++;
 }
 for(const method of ['skills/list','skills/get','resources/read']){
  const denied=await raw(backend.base,envelope(method,method==='skills/list'?{}:{uri:first.uri}),undefined);
  assert.equal(denied.response.status,401);assert.equal(denied.text.includes('Authoritative'),false);checks++;
 }
 for(const params of [{uri:'skill://fixtures/sample/../second/SKILL.md'},{uri:'file:///PRIVATE_SENTINEL'},{uri:17,PRIVATE_SENTINEL:1}]){
  const denied=await raw(backend.base,envelope('skills/get',params),bearer);assert.ok(denied.payload.error);assert.equal(denied.text.includes('PRIVATE_SENTINEL'),false);checks++;
 }
 // v1 clients retain the same catalog, session behavior and resource guide.
 const legacy=new LegacyClient({name:'real-v1-skills-regression',version:'1'});clients.push(legacy);
 await legacy.connect(new LegacyHTTP(new URL(backend.base+'/mcp/full'),{requestInit:{headers:{Authorization:`Bearer ${bearer}`}}}));
 assert.equal(legacy.getServerCapabilities().extensions?.['io.modelcontextprotocol/skills'],undefined);assertHeadlessProfileNames((await legacy.listTools()).tools.map(t=>t.name),"full");checks++;
 assert.ok((await legacy.readResource({uri:'optimike://guides/tool-routing'})).contents[0].text.includes('Governed sequence'));checks++;
 // The same product factory also serves local modern stdio, not only a fixture server.
 const transport=new StdioClientTransport({command:process.execPath,args:['dist/index.js','--tool-profile','full'],cwd:process.cwd(),env:{...backend.env,MCP_TRANSPORT_TYPE:'stdio'},stderr:'pipe'});
 const stdio=new Client({name:'stdio-skills-runtime',version:'1'},{versionNegotiation:{mode:{pin:revision}}});clients.push(stdio);
 await stdio.connect(transport);assert.deepEqual(stdio.getServerCapabilities().extensions['io.modelcontextprotocol/skills'],{});assertHeadlessProfileNames((await stdio.listTools()).tools.map(t=>t.name),"full");checks++;
 const text=(await stdio.readResource({uri:first.uri})).contents[0].text;assert.equal(text,await readFile(path.join(skillRoot,'sample/SKILL.md'),'utf8'));checks++;
 // The proxy publishes its own explicitly configured sources, not backend skills.
 const proxyRoots=path.join(root,'proxy-roots.json'),proxyConfig=path.join(root,'proxy-skills.json');
 await writeFile(proxyRoots,JSON.stringify({version:1,roots:[{id:'proxy.skills',path:skillRoot,capabilities:['visible','readable']}]}));
 await writeFile(proxyConfig,JSON.stringify({version:1,skills:[{rootId:'proxy.skills',path:'sample'}]}));
 const proxyEnv={...backend.env,MCP_TRANSPORT_TYPE:'stdio',MCP_EXTERNAL_ROOTS_FILE:proxyRoots,MCP_SKILLS_CONFIG_FILE:proxyConfig,MCP_PROXY_REQUIRE_EXISTING_BACKEND:'true',MCP_BACKEND_BEARER_TOKEN:bearer};
 const proxy=new Client({name:'proxy-skills-runtime',version:'1'},{versionNegotiation:{mode:{pin:revision}}});clients.push(proxy);
 await proxy.connect(new StdioClientTransport({command:process.execPath,args:['dist/stdio-proxy.js','--tool-profile','full'],cwd:process.cwd(),env:proxyEnv,stderr:'pipe'}));
 assert.deepEqual(proxy.getServerCapabilities().extensions['io.modelcontextprotocol/skills'],{});assertHeadlessProfileNames((await proxy.listTools()).tools.map(t=>t.name),"full");checks++;
 assert.equal((await proxy.readResource({uri:'skill://proxy.skills/sample/SKILL.md'})).contents[0].text,text);checks++;
 await assert.rejects(()=>proxy.readResource({uri:first.uri}));checks++;
 const oldProxy=new LegacyClient({name:'legacy-proxy-skills-regression',version:'1'});clients.push(oldProxy);
 await oldProxy.connect(new LegacyStdio({command:process.execPath,args:['dist/stdio-proxy.js','--tool-profile','full'],cwd:process.cwd(),env:proxyEnv,stderr:'pipe'}));
 assert.equal(oldProxy.getServerCapabilities().extensions?.['io.modelcontextprotocol/skills'],undefined);assertHeadlessProfileNames((await oldProxy.listTools()).tools.map(t=>t.name),"full");checks++;
 // Broken modern publication configuration cannot remove legacy availability.
 await writeFile(configFile,'INVALID_PRIVATE_CONFIGURATION');
 assertHeadlessProfileNames((await legacy.listTools()).tools.map(t=>t.name),"full");checks++;
 const bad=await raw(backend.base,envelope('skills/list'),bearer);assert.ok(bad.payload?.error || bad.response.status>=400);assert.equal(bad.text.includes('INVALID_PRIVATE_CONFIGURATION'),false);assert.equal(bad.text.includes(configFile),false);checks++;
 console.log(`PASS: ${checks} actual HTTP/stdio Skills, auth/profile isolation and genuine v1 legacy checks`);
}finally{
 for(const c of clients)await c.close().catch(()=>{});
 await backend?.close();await rm(root,{recursive:true,force:true});
}
