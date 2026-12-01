// Cases L01-L15 of the independent counter-check v10 of the Sync reconciler, kept as non-regression: two
// instances, publications left out of surveillance, stale checks, episodes, last check, notifications, device intent.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
await import("./isolated-state.mjs");

const scratch=os.tmpdir();
const [mode, dir, phase]=process.argv.slice(2);
const root=dir??mkdtempSync(path.join(scratch,"optimike-reconciler-l-cases-"));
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
  const journal=new ObsidianNoteReplaceJournal(jdb);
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

const P="cas.md";
const options = (ledger, list, now=at, pending, extra={}) => ({vaultRoot:vault,ledger,now,pending,serverDevices:[S],
  history:{list,close(){}},...extra});
const base="Ouverture.\nClôture.\n", full="Ouverture.\nAutorisation du lot.\nClôture.\n";
const lost="Ouverture.\nRefus du lot.\nClôture.\n";
const historyList=(head,uid=4,complete=true)=>({complete,versions:[ver(1,base),ver(2,full,S),ver(uid,head)]});
const summary=(svc,l,checks)=>({checks:simple(checks),certainty:checks.flatMap(r=>r.findings.map(f=>[f.kind,f.reason??null,f.certainty??null,f.severity??"alert",f.missingLines])),note: l.notice(P)?.proposalId??null, open:svc.proposals().map(x=>[x.id,x.headUid,x.status]),
  proven:[...l.provenNotified(P)], watched:svc.watched().map(x=>[x.path,x.nextCheckMs,x.lastHeadUid])});
const results={};
function out(id,result){results[id]=result;}
function plain(list,now,pending,extra){
  const l = new SyncReconcilerLedger(":memory:");
  const svc = new SyncReconciler(options(l,list,now,pending,extra));
  return {l,svc,close(){svc.stop();l.close();}};
}
async function governedCase(id, fn){
  const sub=path.join(root,id);
  mkdirSync(sub,{recursive:true});
  const j=new ObsidianNoteReplaceJournal(path.join(sub,"governed.sqlite"));
  const l=new SyncReconcilerLedger(path.join(sub,"reconcile.sqlite"));
  const svc=new SyncReconciler(options(l,async()=>({versions:[],complete:true}),at,{list:()=>j.pendingPublications(),done:id=>j.clearPendingPublication(id)}));
  try {await fn({j,l,svc,sub});}finally{svc.stop();l.close();j.close();}
}
await governedCase("L01",async({j,l,svc,sub})=>{
  const second=new ObsidianNoteReplaceJournal(path.join(sub,"governed.sqlite"));
  try{
    const path1="l01.md";
    const rank=j.recordPublicationIntent(w(path1,"op-l01","",A));
    const visibleBefore=j.pendingPublications();
    const seenBySecond=second.pendingPublications();
    svc.setPendingSource({list:()=>second.pendingPublications(),done:id=>second.clearPendingPublication(id)});
    const first=await svc.checkAll();
    writeFileSync(path.join(vault,path1),A);
    j.markPublicationPublished("op-l01");
    svc.recordWrite({...w(path1,"op-l01","",A),sequence:rank});
    writeFileSync(path.join(vault,path1),HUMAN);
    const secondCheck=await svc.checkAll();
    out("L01",{ownVisible:visibleBefore.length,crossVisible:seenBySecond.length,
      unconfirmed:l.writesFor(path1)[0]?.unconfirmed??false,first:simple(first),afterConfirmed:simple(secondCheck),notice:l.notice(path1)});
  }finally{second.close();}
});
await governedCase("L02",async({j,l,svc,sub})=>{
  const p="l02.md";
  const f={journal:j};
  j.markPublicationPublished=()=>{throw Error("simulated failure of publication flag");};
  const a=await writer(f,p,A,()=>{throw Error("simulated failure of inscription");});
  const result=await a.go();
  const actual=disk(p);
  replace(p);
  const checks=await svc.checkAll();
  const raw=new (await import("node:sqlite")).DatabaseSync(path.join(sub,"governed.sqlite"));
  const intent=raw.prepare("SELECT state FROM sync_reconciler_publications").get();
  raw.close();
  out("L02",{actual,receipt:result?.status??result?.state??result?.phase, pending:pending(j),intent, details:result,
    written:l.writesFor(p).length, watched:svc.watched().length, checks:simple(checks)});
});
await governedCase("L03",async({j,l,svc,sub})=>{
  const p="l03.md";
  const a=await writer({journal:j},p,A,()=>{throw Error("blocked listener");});
  const original=j.recordPublicationIntent.bind(j);
  j.recordPublicationIntent=(write)=>{const rank=original(write);writeFileSync(path.join(vault,p),HUMAN);return rank;};
  let returned;
  try {returned=await a.go();} catch(e){returned={error:String(e)};}
  const j2=new ObsidianNoteReplaceJournal(path.join(sub,"governed.sqlite"));
  try{
    svc.setPendingSource({list:()=>j2.pendingPublications(),done:id=>j2.clearPendingPublication(id)});
    const checks=await svc.checkAll();
    out("L03",{actual:disk(p),receipt:returned?.state??returned?.status??returned?.phase??returned?.error,
      rows:rows(l,p),checks:simple(checks),notice:l.notice(p)});
  }finally{j2.close();}
});
await governedCase("L04",async({j,l,svc})=>{
  const poison=w("poison.md","op-poison","",A), second=w("l04.md","op-l04","",B);
  j.recordPendingPublication(poison);
  j.recordPendingPublication(second);
  writeFileSync(path.join(vault,second.path),B);
  replace(second.path);
  const insert=l.recordWrite.bind(l);
  l.recordWrite=x=>{if(x.operationId===poison.operationId)throw Error("persistent error on first row");insert(x);};
  const first=await svc.checkAll(), secondCheck=await svc.checkAll();
  out("L04",{written:l.writesFor(second.path).length,pending:pending(j),checks:[simple(first),simple(secondCheck)]});
});
{
  writeFileSync(path.join(vault,P),lost);
  const file=path.join(root,"l05.sqlite");
  const l1=new SyncReconcilerLedger(file), l2=new SyncReconcilerLedger(file);
  let release, started;
  const waiting=new Promise(r=>release=r), haveStarted=new Promise(r=>started=r);
  const older=new SyncReconciler(options(l1,async()=>{started();await waiting;return historyList(full,3);}));
  const newer=new SyncReconciler(options(l2,async()=>historyList(lost,4)));
  try{
    older.recordWrite(w(P,"l05",base,full));
    const inflight=older.checkAll();
    await haveStarted;
    const fresh=await newer.checkAll();
    const first=summary(newer,l2,fresh);
    release();
    const stale=await inflight;
    out("L05",{before:first,after:summary(newer,l2,stale),operation:l2.operation("l05")});
  }finally{release();older.stop();newer.stop();l1.close();l2.close();}
}
{
  writeFileSync(path.join(vault,P),lost);
  let active=historyList(lost,4), t=T+900000;
  const f=plain(async()=>active,()=>t++);
  try{
    f.svc.recordWrite(w(P,"l06",base,full));
    const first=summary(f.svc,f.l,await f.svc.checkAll());
    writeFileSync(path.join(vault,P),full);
    active=historyList(full,3,false);
    const gap=summary(f.svc,f.l,await f.svc.checkAll());
    writeFileSync(path.join(vault,P),lost);
    active=historyList(lost,4);
    const last=summary(f.svc,f.l,await f.svc.checkAll());
    out("L06",{first,gap,last});
  }finally{f.close();}
}
{
  writeFileSync(path.join(vault,P),lost);
  let active=historyList(lost,4), t=T+900000;
  const f=plain(async()=>active,()=>t++);
  try{
    f.svc.recordWrite(w(P,"l07",base,full));
    const insert=f.l.insertProposal.bind(f.l);
    f.l.insertProposal=proposal=>{
      insert(proposal);
      if(proposal.status!=="unverified") throw Error("rollback controlled");
    };
    const result=await f.svc.checkAll();
    out("L07",{...summary(f.svc,f.l,result),all:f.svc.proposals().map(x=>x.findings.map(y=>y.reason))});
  }finally{f.close();}
}
{
  const a="Ouverture.\nVisa comptable obtenu.\nArrêté de caisse signé.\nClôture.\n";
  const states=[base,"Ouverture.\nVisa comptable obtenu.\nClôture.\n"];
  let idx=0,t=T+900000;
  const f=plain(async()=>({complete:true,versions:[ver(1,base),ver(2,a,S),ver(4+idx,states[idx])]}),()=>t++);
  try{
    f.svc.recordWrite(w(P,"l08",base,a));
    writeFileSync(path.join(vault,P),states[idx]);
    const both=summary(f.svc,f.l,await f.svc.checkAll());
    idx++;
    writeFileSync(path.join(vault,P),states[idx]);
    const one=summary(f.svc,f.l,await f.svc.checkAll());
    out("L08",{both,one});
  }finally{f.close();}
}
{
  const lines=["Visa comptable obtenu.","Arrêté de caisse signé."];
  let idx=0,t=T+900000;
  const a="Ouverture.\n"+lines.join("\n")+"\nClôture.\n";
  const states=[a.replace(lines[0]+"\n",""),base];
  const f=plain(async()=>({complete:true,versions:[ver(1,base),ver(2,a,S),ver(4,states[0]),...(idx?[ver(5,states[1])]:[])]}),()=>t++);
  try{
    f.svc.recordWrite(w(P,"l09",base,a));
    writeFileSync(path.join(vault,P),states[idx]);
    const first=summary(f.svc,f.l,await f.svc.checkAll());
    idx++;
    writeFileSync(path.join(vault,P),states[idx]);
    const second=summary(f.svc,f.l,await f.svc.checkAll());
    out("L09",{first,second,notified:[...f.svc.notifiedProposals()]});
  }finally{f.close();}
}
{
  writeFileSync(path.join(vault,P),full);
  let started,release;
  const barrier=new Promise(r=>release=r), waitStarted=new Promise(r=>started=r);
  const f=plain(async()=>{started();await barrier;return historyList(full,3);});
  try{
    f.svc.recordWrite(w(P,"l10a",base,full));
    const work=f.svc.checkAll();
    await waitStarted;
    f.svc.recordWrite({...w(P,"l10b",full,full+"Ajout tardif.\n"),committedAtMs:T+900000});
    const before=f.svc.watched()[0].nextCheckMs;
    release();await work;
    out("L10",{before,after:f.svc.watched()[0].nextCheckMs,second:f.l.operation("l10b")});
  }finally{release();f.close();}
}
{
  const a="Ouverture.\n## Ombre\nClôture.\n";
  const heads=[a.replace("Ombre","ombre"),a.replace("Ombre","ombre")+"Annexe humaine sans rapport.\n"];
  let idx=0,t=T+900000;
  const f=plain(async()=>({complete:true,versions:[ver(1,base),ver(2,a,S),ver(4,heads[idx])]}),()=>t++);
  try{
    f.svc.recordWrite(w(P,"l11",base,a));
    writeFileSync(path.join(vault,P),heads[idx]);
    const first=await f.svc.checkAll(), stored=f.l.openProposal(P);
    idx++;
    writeFileSync(path.join(vault,P),heads[idx]);
    const second=await f.svc.checkAll(), current=f.l.openProposal(P);
    out("L11",{first:simple(first),second:simple(second),same:stored?.id===current?.id,storedSha:current?.headSha256,actualSha:sha(heads[idx])});
  }finally{f.close();}
}
{
  const exact=historyList(lost,4,false);
  writeFileSync(path.join(vault,P),lost);
  const f=plain(async()=>exact);
  try{
    f.svc.recordWrite(w(P,"l12",base,full));
    const checks=await f.svc.checkAll(), p=f.l.openProposal(P);
    out("L12",{checks:simple(checks),truncated:checks[0].truncated,status:p?.status,hasRepair:!!p?.text});
  }finally{f.close();}
}
{
  let idx=0,t=T+900000;
  // Versions dated with the write (the server's upload at the write's time): the surveillance waits for an upload Sync shows.
  const dated=h=>({...h,versions:h.versions.map(x=>({...x,ts:x.ts+840000}))});
  const f=plain(async()=>dated(historyList(idx?lost:full,idx?4:3)),()=>t,undefined,{scheduleMs:[10,30,60],watchMs:1000,minCheckIntervalMs:0});
  try{
    writeFileSync(path.join(vault,P),full);
    f.svc.recordWrite({...w(P,"l13",base,full),committedAtMs:t});
    t+=995;
    await f.svc.tick();
    const before=f.svc.watched();
    t+=4; const atLoss=t; idx++;
    writeFileSync(path.join(vault,P),lost);
    t+=2; await f.svc.tick();
    out("L13",{before:before.map(r=>[r.untilMs,r.nextCheckMs]), now:t,atLoss,watched:f.svc.watched().length,note:f.l.notice(P)});
  }finally{f.close();}
}
{
  const a=full+"Arrêté de caisse signé.\n";
  const heads=[full.replace("Autorisation du lot.\n","")+"Arrêté de caisse signé.\n",base];
  let idx=0,t=T+900000;
  const f=plain(async()=>({complete:true,versions:[]}),()=>t++);
  try{
    f.svc.recordWrite(w(P,"l14a",base,full));
    f.svc.recordWrite(w(P,"l14b",full,a));
    writeFileSync(path.join(vault,P),heads[idx]);
    const first=summary(f.svc,f.l,await f.svc.checkAll());
    idx++;
    writeFileSync(path.join(vault,P),heads[idx]);
    const second=summary(f.svc,f.l,await f.svc.checkAll());
    out("L14",{first,second,notified:[...f.svc.notifiedProposals()],stored:f.l.proposals({path:P}).map(p=>[p.id,p.state])});
  }finally{f.close();}
}
for(const [id,lastDevice] of [["L15","desk"],["L15-control","other"]]){
  writeFileSync(path.join(vault,P),base);
  const versions=[ver(1,base,"old"),ver(2,full,S),ver(3,full,"desk"),ver(4,base,lastDevice)];
  const f=plain(async()=>({complete:true,versions}));
  try{
    f.svc.recordWrite(w(P,id,base,full));
    const checks=await f.svc.checkAll();
    const proposal=f.l.openProposal(P);
    out(id,{...summary(f.svc,f.l,checks),findings:proposal?.findings,repair:proposal?.text??null});
  }finally{f.close();}
}
rmSync(root,{recursive:true,force:true});
export {results};
