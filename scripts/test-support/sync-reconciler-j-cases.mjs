// Cases J01-J10 of the independent counter-check v9 of the Sync reconciler, kept as non-regression: two concurrent
// governed creations in a child process stopped at each point of the publication, a recovery stopped before its
// acknowledgement, a check during a publication in flight, a crash between proposal and notification, a legacy entry
// without rank, an absent head across 25 hours. The module spawns itself for the child processes.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
await import("./isolated-state.mjs");

const scratch=os.tmpdir();
const [mode, dir, phase]=process.argv.slice(2);
const root=dir??mkdtempSync(path.join(scratch,"optimike-reconciler-j-cases-"));
const vault=path.join(root,"vault");
mkdirSync(vault,{recursive:true});
process.env.OBSIDIAN_RUNTIME_MODE="headless-filesystem";
process.env.OBSIDIAN_VAULT=vault;
process.env.OPTIMIKE_VAULT_TIMEZONE=Intl.DateTimeFormat().resolvedOptions().timeZone;
const {SyncReconcilerLedger}=await import("../../dist/services/syncReconciler/ledger.js");
const {SyncReconciler}=await import("../../dist/services/syncReconciler/reconciler.js");
const {ObsidianNoteReplaceJournal}=await import("../../dist/services/operations/obsidianNoteReplaceJournal.js");
const {FilesystemNoteBackend}=await import("../../dist/services/operations/filesystemNoteBackend.js");
const {NoteCreateOperationAdapter}=await import("../../dist/services/operations/noteCreateOperationAdapter.js");

const T=Date.UTC(2026,11,1);
const S="mcp-test";
const A="Contrôle comptable intégral.\n";
const B="Dossier de versement signé.\n";
const HUMAN="La copie a été remplacée.\n";
const jdb=path.join(root,"governed.sqlite");
const rdb=path.join(root,"reconcile.sqlite");
const audit=path.join(root,"audit.jsonl");
const log=(event,data={})=>appendFileSync(audit,JSON.stringify({event,...data})+"\n");
const sha=text=>createHash("sha256").update(text).digest("hex");
const ver=(uid,text,device="desk")=>({uid,text,device,ts:T+uid*30000,sha256:sha(text),deleted:false});
const w=(p,op,b,a)=>({path:p,operationId:op,beforeText:b,afterText:a,beforeSha256:sha(b),afterSha256:sha(a),committedAtMs:T+30000});
const at=()=>T+900000;
function open({crashImport=false, history={}, crashProposal=false}={}){
  // A recovery process runs after the stopped writer's lease expired (30 s).
  const journal=new ObsidianNoteReplaceJournal(jdb,mode==="import"?{now:()=>Date.now()+120_000}:{});
  const ledger=new SyncReconcilerLedger(rdb);
  const notice=ledger.recordNotice.bind(ledger);
  ledger.recordNotice=(p,t,id)=>{log("notice",{p,id});return notice(p,t,id);};
  if(crashProposal){
    const insert=ledger.insertProposal.bind(ledger);
    ledger.insertProposal=p=>{insert(p);log("proposal-inserted",{p:p.path});process.exit(79);};
  }
  const svc=new SyncReconciler({
    vaultRoot:vault,ledger,now:at,serverDevices:[S],
    pending:{list:()=>journal.pendingPublications(),done:id=>{
      if(crashImport){log("import-before-ack",{id});process.exit(78);}
      journal.clearPendingPublication(id);
    }},
    history:{list:async p=>({complete:true,versions:history[p]??[]}),close(){}},
  });
  return {journal,ledger,svc,close(){svc.stop();ledger.close();journal.close();}};
}
async function writer(f,p,content,onPublished){
  const settings=path.join(vault,".obsidian","plugins","frontmatter-date-manager");
  mkdirSync(settings,{recursive:true});
  writeFileSync(path.join(vault,".obsidian","community-plugins.json"),JSON.stringify(["frontmatter-date-manager"]));
  writeFileSync(path.join(settings,"data.json"),JSON.stringify({
    enableAutoUpdate:true,enableCreateTime:true,headerCreated:"created",headerUpdated:"updated",
    dateFormat:"yyyy-MM-dd'T'HH:mm:ss",filterRules:"*.md"
  }));
  const backend=new FilesystemNoteBackend(vault,jdb,f.journal,()=>T+30000);
  backend.setPublishedListener(onPublished);
  const adapter=new NoteCreateOperationAdapter(backend,f.journal);
  const seal=await adapter.plan({path:p,content,idempotencyKey:"key-"+p});
  log("plan",{p,id:seal.operationId});
  return {backend,seal,go:()=>adapter.apply(seal.planRef,"key-"+p)};
}
let results;
const exists=p=>existsSync(path.join(vault,p));
const disk=p=>exists(p)?readFileSync(path.join(vault,p),"utf8"):null;
const readAudit=()=>readFileSync(audit,"utf8").trim().split("\n").map(x=>JSON.parse(x));
const pending=j=>j.pendingPublications().map(x=>[x.path,x.sequence,!!x.unconfirmed]);
const rows=(l,p)=>l.writesFor(p).map(x=>[x.operationId,x.sequence,!!x.unconfirmed]);
const patch=(o,key,body)=>{const prev=o[key].bind(o);o[key]=(...args)=>body(prev,...args);};
const simple=out=>Object.fromEntries(out.map(x=>[x.path,x.findings.map(f=>[f.kind,f.reason??null,f.missingLines])]));
const both=()=>["a.md","b.md"].every(p=>exists(p));
function replace(p){writeFileSync(path.join(vault,p),HUMAN,"utf8");}
const copy=f=>Object.fromEntries(["a.md","b.md"].map(p=>[p,rows(f.ledger,p)]));

if(mode==="write"){
  const f=open();
  let resolveB, resolveA;
  const bDone=new Promise(r=>resolveB=r), aStarted=new Promise(r=>resolveA=r);
  const a=await writer(f,"a.md",A,write=>{
    log("published-listener",{p:write.path,rank:write.sequence});
    f.svc.recordWrite(write);
    if(phase==="after-inscription"){log("death",{phase});process.exit(77);}
  });
  const b=await writer(f,"b.md",B,write=>{
    log("published-listener",{p:write.path,rank:write.sequence});
    resolveB();
    throw Error("listener temporarily unavailable for b.md");
  });
  const die=()=>{log("death",{phase,a:disk("a.md"),b:disk("b.md"),pending:pending(f.journal),saved:copy(f)});process.exit(77);};
  patch(f.journal,"recordFilesystemStage",(next,id,...args)=>{
    const row=next(id,...args);
    if(id===a.seal.operationId && phase==="before-intent") die();
    return row;
  });
  patch(f.journal,"recordPublicationIntent",(next,write)=>{
    if(write.path==="a.md" && phase==="intent-throws"){resolveA();throw Error("injected SQLite intent write failure");}
    const rank=next(write);
    log("intent",{p:write.path,rank});
    if(write.path==="a.md") resolveA();
    return rank;
  });
  if(phase==="before-intent"){
    patch(a.backend.writer,"assertNewFileName",async(next,...args)=>{resolveA();await bDone;return next(...args);});
  }else{
    patch(a.backend,"requireDiskTarget",async(next,...args)=>{
      await bDone;
      if(phase==="after-intent") die();
      return next(...args);
    });
  }
  patch(f.journal,"confirmFilesystemPublication",(next,id,...args)=>{
    if(id===a.seal.operationId && ["after-write","intent-throws"].includes(phase)) die();
    return next(id,...args);
  });
  patch(a.backend,"verifyPublicationAndSettleRestore",async(next,...args)=>{
    const ok=await next(...args);
    if(ok && phase==="after-control") die();
    return ok;
  });
  await Promise.all([a.go(),(async()=>{await aStarted;return b.go();})()]);
  process.exitCode=90;
} else if(mode==="import"){
  const f=open({crashImport:true});
  await f.svc.checkAll();
  process.exitCode=91;
} else if(mode==="notify"){
  const f=open({crashProposal:true,history:{"a.md":[ver(1,A,S),ver(2,HUMAN)]}});
  await f.svc.checkAll();
  process.exitCode=92;
} else {
  const request=true;
  const out=[];
  const child=(args,expected)=>{
    const x=spawnSync(process.execPath,[fileURLToPath(import.meta.url),...args],
      {encoding:"utf8",timeout:30000,maxBuffer:1024*1024});
    assert.equal(x.status,expected,JSON.stringify({args,status:x.status,signal:x.signal,stderr:x.stderr,stdout:x.stdout,error:String(x.error??"")}));
  };
  for(const [id,point] of [
    ["J01","before-intent"],["J02","after-intent"],["J03","after-write"],["J04","after-control"],["J05","after-inscription"],["J06","intent-throws"],
  ]){
    const caseRoot=path.join(root,id);
    // J06: the intent cannot be journaled, so A's publication is refused before the note changes (fail closed).
    child(["write",caseRoot,point],point==="intent-throws"?90:77);
    const auditFile=path.join(caseRoot,"audit.jsonl");
    const v=path.join(caseRoot,"vault");
    const j=new ObsidianNoteReplaceJournal(path.join(caseRoot,"governed.sqlite"),{now:()=>Date.now()+120_000});
    const l=new SyncReconcilerLedger(path.join(caseRoot,"reconcile.sqlite"));
    const initial={disk:["a.md","b.md"].map(p=>existsSync(path.join(v,p))?readFileSync(path.join(v,p),"utf8"):null),
      pending:pending(j),saved:copy({ledger:l})};
    l.close();j.close();
    for(const p of ["a.md","b.md"])writeFileSync(path.join(v,p),HUMAN,"utf8");
    child(["import",caseRoot],78);
    const j2=new ObsidianNoteReplaceJournal(path.join(caseRoot,"governed.sqlite"),{now:()=>Date.now()+120_000});
    const l2=new SyncReconcilerLedger(path.join(caseRoot,"reconcile.sqlite"));
    const halfway={pending:pending(j2),saved:copy({ledger:l2})};
    l2.close();j2.close();
    if(request){
      const imported=initial.pending[0][0];
      assert.ok(halfway.saved[imported].length>0,id+": inscription durable avant acquittement");
    }
    // The restart uses the production imports/acknowledgement logic and the same two databases.
    const writes={};
    const db=new SyncReconcilerLedger(path.join(caseRoot,"reconcile.sqlite"));
    const gov=new ObsidianNoteReplaceJournal(path.join(caseRoot,"governed.sqlite"),{now:()=>Date.now()+120_000});
    // As at startup (src/index.ts): the governed recovery settles each interrupted publication first; an intent stays
    // pending until its publication is settled.
    await new FilesystemNoteBackend(v,path.join(caseRoot,"governed.sqlite"),gov,()=>T+60000).restoreInterruptedReplacements();
    const record=db.recordNotice.bind(db);
    db.recordNotice=(p,t,proposalId)=>{appendFileSync(auditFile,JSON.stringify({event:"notice",p,proposalId})+"\n");return record(p,t,proposalId);};
    const svc=new SyncReconciler({vaultRoot:v,ledger:db,now:at,serverDevices:[S],
      pending:{list:()=>gov.pendingPublications(),done:id=>gov.clearPendingPublication(id)},
      history:{list:async()=>({complete:true,versions:[]}),close(){}}});
    const first=simple(await svc.checkAll());
    const second=simple(await svc.checkAll());
    for(const p of ["a.md","b.md"]) writes[p]=rows(db,p);
    const events=readFileSync(auditFile,"utf8").trim().split("\n").map(x=>JSON.parse(x));
    const notices=Object.fromEntries(["a.md","b.md"].map(p=>[p,events.filter(e=>e.event==="notice"&&e.p===p).length]));
    const unsettled=gov.pendingPublications().map(x=>[x.path,!!x.unconfirmed,gov.get(x.operationId)?.status??null]);
    const row={id,point,root:caseRoot,initial,halfway,first,second,writes,notices,pending:pending(gov),unsettled,
      events:events.filter(e=>["intent","published-listener","import-before-ack"].includes(e.event))};
    out.push(row);
    svc.stop();db.close();gov.close();
  }
  // Real write + a normal periodic tick that sees the intent before the write.
  {
    const f=open();
    let tick, during;
    const a=await writer(f,"a.md",A,write=>f.svc.recordWrite(write));
    patch(f.journal,"recordPublicationIntent",(next,write)=>{
      const rank=next(write);
      tick=f.svc.tick();
      during={disk:disk("a.md"),pending:pending(f.journal),saved:copy(f)};
      return rank;
    });
    await a.go();await tick;
    const landed=disk("a.md");replace("a.md");
    out.push({id:"J07",during,landed,first:simple(await f.svc.checkAll()),writes:copy(f),pending:pending(f.journal)});
    f.close();
  }
  // Crash after the proposal's commit but before the notice. This history has a stable Sync head.
  {
    const local=path.join(root,"J08");
    const v=path.join(local,"vault");
    mkdirSync(v,{recursive:true});writeFileSync(path.join(v,"a.md"),HUMAN,"utf8");
    const db=new SyncReconcilerLedger(path.join(local,"reconcile.sqlite"));
    db.recordWrite(w("a.md","initial","",A));db.watch("a.md",at()+900000,at());db.close();
    child(["notify",local],79);
    const fresh=new SyncReconcilerLedger(path.join(local,"reconcile.sqlite"));
    const service=new SyncReconciler({vaultRoot:v,ledger:fresh,now:at,serverDevices:[S],
      history:{list:async()=>({complete:true,versions:[ver(1,A,S),ver(2,HUMAN)]}),close(){}}});
    const proposal=fresh.openProposal("a.md")?.id;
    const findings=simple(await service.checkAll());
    out.push({id:"J08",proposal,reused:proposal===fresh.openProposal("a.md")?.id,findings,notice:!!fresh.notice("a.md")});
    service.stop();fresh.close();
  }
  // Same-path ordering across a migration with one row from a previous release (no rank).
  for(const legacy of [true,false]){
    const id=legacy?"J09":"J09-control", p=id+".md";
    const baseline="Entête inchangée.\n";
    const withL=baseline+A;
    const f=open();
    const prefix=w(p,"migration-"+id,withL+"Texte préexistant retiré.\n",withL);
    if(legacy) f.svc.recordWrite(prefix);
    else {
      const prefixRank=f.journal.recordPendingPublication(prefix);
      f.svc.recordWrite({...prefix,sequence:prefixRank});
      f.journal.clearPendingPublication(prefix.operationId);
    }
    const early=w(p,"retire-"+id,withL,baseline);
    const late=w(p,"rajoute-"+id,baseline,withL);
    f.journal.recordPendingPublication(early);
    const rank=f.journal.recordPublicationIntent(late);f.journal.markPublicationPublished(late.operationId);
    f.svc.recordWrite({...late,sequence:rank});
    f.journal.clearPendingPublication(late.operationId);
    writeFileSync(path.join(vault,p),baseline,"utf8");
    f.close();
    const restarted=open();
    const findings=simple(await restarted.svc.checkAll())[p];
    out.push({id,rows:rows(restarted.ledger,p),intendedRank:rank,findings,notice:!!restarted.ledger.notice(p)});
    restarted.close();
  }
  // The same exact loss across a 25h restart with empty, complete history.
  {
    const p="double.md", home=path.join(root,"J10");
    mkdirSync(home,{recursive:true});writeFileSync(path.join(home,p),HUMAN,"utf8");
    const filename=path.join(home,"reconcile.sqlite");
    const alertIds=[];
    for(const now of [at(),at()+25*3600000]){
      const ledger=new SyncReconcilerLedger(filename);
      const svc=new SyncReconciler({vaultRoot:home,ledger,now:()=>now,serverDevices:[S],
        history:{list:async()=>({complete:true,versions:[]}),close(){}}});
      if(!alertIds.length)svc.recordWrite(w(p,"perdu","",A));
      const findings=simple(await svc.checkAll())[p];
      alertIds.push({id:ledger.notice(p)?.proposalId,notifiedAt:ledger.notice(p)?.notifiedAtMs,findings});
      svc.stop();ledger.close();
    }
    out.push({id:"J10",alertIds,duplicate:alertIds[0].id!==alertIds[1].id});
  }
  const by=Object.fromEntries(out.map(x=>[x.id,x]));
  for(const r of out.filter(x=>x.point)){
    assert.equal(r.initial.disk[1],B,r.id);
    assert.ok(r.first["b.md"]?.some(f=>f[2].includes(B.trim())),r.id);
    assert.equal(r.notices["b.md"],1,r.id);
    // Nothing confirmed stays pending; an intent stays only while the recovery cannot settle its publication.
    assert.ok(r.unsettled.every(([,unconfirmed,status])=>unconfirmed&&!["committed","failed","conflict"].includes(status)),r.id+JSON.stringify(r.unsettled));
    assert.deepEqual(r.first,r.second,r.id);
  }
  if(request){
    assert.equal(by.J01.initial.disk[0],null);
    assert.equal(by.J02.initial.disk[0],null);
    assert.deepEqual(by.J02.initial.pending[0],["a.md",1,true]);
    assert.deepEqual(by.J03.initial.pending[0],["a.md",1,true]);
    assert.deepEqual(by.J04.initial.pending[0],["a.md",1,false]);
    assert.equal(by.J05.initial.saved["a.md"].length,1); assert.equal(by.J05.initial.saved["a.md"][0][1],1);
    assert.equal(by.J04.notices["a.md"],1);
    assert.equal(by.J05.notices["a.md"],1);
    assert.equal(by["J09-control"].notice,true); assert.equal(by["J09-control"].rows.length,3);
  }
  rmSync(root,{recursive:true,force:true});
  results=out;
}
export {results};
