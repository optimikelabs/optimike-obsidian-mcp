// Cases of the independent counter-check v12 of the Sync reconciler, kept as non-regression.
// X: a real writing process stops (process.exit) inside the confirmation, after the exchange or the link; the note
// is rewritten, replaced or deleted during the stop; the governed recovery then settles the plan (often `conflict`).
// The intent must stay and be watched as unconfirmed. N1: an intent in flight is watched after a bounded delay.
// Z2/Z3: a failed last check backs off; a truncated history keeps the surveillance.
import {createHash} from "node:crypto";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
await import("./isolated-state.mjs");

const self=fileURLToPath(import.meta.url);
const T=Date.UTC(2026,11,1), S="mcp-test";
const sha=t=>createHash("sha256").update(t).digest("hex");
const A="Contrôle comptable intégral.\n", B0="Ancienne version.\n", HUMAN="La copie a été remplacée.\n";
// Atomic exchange by three renames (the same on every platform); the inodes follow the names as with RENAME_EXCHANGE.
const fakeExchange=()=>(target,stage)=>{const tmp=target+".swap";renameSync(target,tmp);renameSync(stage,target);renameSync(tmp,stage);};
async function load(vault){
  process.env.OBSIDIAN_RUNTIME_MODE="headless-filesystem"; process.env.OBSIDIAN_VAULT=vault;
  process.env.OPTIMIKE_VAULT_TIMEZONE=Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    ...(await import("../../dist/services/syncReconciler/ledger.js")),
    ...(await import("../../dist/services/syncReconciler/reconciler.js")),
    ...(await import("../../dist/services/operations/obsidianNoteReplaceJournal.js")),
    ...(await import("../../dist/services/operations/filesystemNoteBackend.js")),
    ...(await import("../../dist/services/operations/noteCreateOperationAdapter.js")),
    ...(await import("../../dist/services/operations/obsidianNoteReplaceOperationAdapter.js")),
  };
}
function settings(v){
  const s=path.join(v,".obsidian","plugins","frontmatter-date-manager");mkdirSync(s,{recursive:true});
  writeFileSync(path.join(v,".obsidian","community-plugins.json"),JSON.stringify(["frontmatter-date-manager"]));
  writeFileSync(path.join(s,"data.json"),JSON.stringify({enableAutoUpdate:true,enableCreateTime:true,headerCreated:"created",headerUpdated:"updated",dateFormat:"yyyy-MM-dd'T'HH:mm:ss",filterRules:"*.md"}));
}

if (process.argv[2]==="child") {
  // The writing process: publishes, then stops inside the confirmation, as a kill, an OOM or a container restart would.
  const [, , , caseDir, kind]=process.argv;
  const v=path.join(caseDir,"vault"), jdb=path.join(caseDir,"g.sqlite"), p="x.md";
  const M=await load(v);
  const j=new M.ObsidianNoteReplaceJournal(jdb);
  j.confirmFilesystemPublication=()=>{ process.exit(91); };
  const backend=new M.FilesystemNoteBackend(v,jdb,j,()=>T+30000,undefined,fakeExchange,fakeExchange);
  backend.setPublishedListener(()=>{});
  if (kind==="create") {
    const ad=new M.NoteCreateOperationAdapter(backend,j);
    const seal=await ad.plan({path:p,content:A,idempotencyKey:"k-create"});
    writeFileSync(path.join(caseDir,"op.txt"),seal.operationId);
    await ad.apply(seal.planRef,"k-create");
  } else {
    const ad=new M.ObsidianNoteReplaceOperationAdapter(backend,j,undefined,{filesystem:backend});
    const seal=await ad.plan({path:p,idempotencyKey:"k-replace",nextContent:A});
    writeFileSync(path.join(caseDir,"op.txt"),seal.operationId);
    await ad.apply(seal.planRef,"k-replace");
  }
  process.exit(0);
}

const root=mkdtempSync(path.join(os.tmpdir(),"optimike-reconciler-v12-cases-"));
export const results=[];
const out=(id,r)=>results.push({id,...r});
const safe=async(id,fn)=>{try{await fn();}catch(e){out(id,{crash:String(e?.stack??e).slice(0,700)});}};
const simple=o=>o.flatMap(x=>x.findings.map(f=>[f.kind,f.reason??null,f.severity??"alert",f.missingLines]));
const ver=(uid,text,device="desk",ts=T+uid*30000,deleted=false)=>({uid,text,device,ts,sha256:text===null?null:sha(text),deleted});

/* X: stop inside the confirmation, note changed during the stop, recovery at restart.
   v13: "n" variants, the note was already notified that day (one notification per note and day must not hide the loss);
   "ns" variants, Sync never received the server's upload either (the publication stays unconfirmed). */
for (const [id,kind,alter,order,variant={}] of [
  ["X-ctl-r","replace","after","recovery-first"],
  ["X4","replace","inplace","recovery-first"],
  ["X4d","replace","delete","recovery-first"],
  ["X4a","replace","atomic","recovery-first"],
  ["X4r","replace","inplace","reconciler-first"],
  ["X-ctl-c","create","after","recovery-first"],
  ["X1","create","delete","recovery-first"],
  ["X2","create","atomic","recovery-first"],
  ["X3","create","inplace","recovery-first"],
  ["X4n","replace","inplace","recovery-first",{prior:true}],
  ["X4ns","replace","inplace","recovery-first",{prior:true,noUpload:true}],
  ["X1n","create","delete","recovery-first",{prior:true}],
  ["X3n","create","inplace","recovery-first",{prior:true}],
  ["X3ns","create","inplace","recovery-first",{prior:true,noUpload:true}],
]) await safe(id,async()=>{
  const d=path.join(root,id), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="x.md";
  mkdirSync(v,{recursive:true}); settings(v);
  if (kind==="replace") writeFileSync(path.join(v,p),B0);
  const child=spawnSync(process.execPath,[self,"child",d,kind],{encoding:"utf8",timeout:120000,env:process.env});
  const op=existsSync(path.join(d,"op.txt"))?readFileSync(path.join(d,"op.txt"),"utf8"):null;
  const target=path.join(v,p);
  const onDiskAfterStop=existsSync(target)?readFileSync(target,"utf8"):null;
  if (alter==="inplace") writeFileSync(target,HUMAN);
  if (alter==="delete") rmSync(target);
  if (alter==="atomic") { writeFileSync(target+".tmp",HUMAN); renameSync(target+".tmp",target); }
  const M=await load(v);
  let clock=Date.now();
  const j2=new M.ObsidianNoteReplaceJournal(jdb,{now:()=>clock});
  const l=new M.SyncReconcilerLedger(path.join(d,"r.sqlite"));
  if (variant.prior) l.recordNotice(p,clock-3_600_000,"prior-notification");
  const headVer=alter==="delete"?ver(4,null,"desk",T+120000,true):ver(4,HUMAN);
  const versions=[...(kind==="replace"?[ver(1,B0)]:[]),...(variant.noUpload?[]:[ver(2,A,S)]),...(alter==="after"?[]:[headVer])];
  const svc=new M.SyncReconciler({vaultRoot:v,ledger:l,now:()=>clock,serverDevices:[S],
    pending:{list:()=>j2.pendingPublications(),done:x=>j2.clearPendingPublication(x)},
    history:{list:async q=>({complete:true,versions:q===p?versions:[]}),close(){},state(){return {available:true};}}});
  const b2=new M.FilesystemNoteBackend(v,jdb,j2,()=>Date.now(),undefined,fakeExchange,fakeExchange);
  if (order==="reconciler-first") svc["importPending"]();
  // At startup (src/index.ts) the governed recovery runs; a create is settled by its status call.
  await b2.restoreInterruptedReplacements();
  try { await b2.matchesEffect(j2.get(op)); } catch { /* status */ }
  const plan=j2.get(op);
  if (alter==="after") { writeFileSync(target,HUMAN); versions.push(headVer); }
  clock+=40_000; await svc.tick(); clock+=40_000; await svc.tick();
  const checks=await svc.checkAll();
  out(id,{kind,alter,childExit:child.status,onDiskAfterStop,planStatus:plan?.status,
    pendingAfter:j2.pendingPublications().map(x=>[x.path,!!x.unconfirmed]),
    ledger:l.writesFor(p).map(x=>[x.operationId===op,!!x.unconfirmed]),findings:simple(checks),notice:!!l.notice(p),
    notifiedForThis:!!l.notice(p)&&l.notice(p).proposalId!=="prior-notification"});
  svc.stop(); l.close(); j2.close();
});

const {SyncReconcilerLedger,SyncReconciler,ObsidianNoteReplaceJournal,FilesystemNoteBackend,ObsidianNoteReplaceOperationAdapter}=await load(path.join(root,"vault"));

/* X5: in one process, a concurrent settlement marks the plan `conflict` after the exchange, and the confirmation fails:
   publish() must keep the intent (the note held the server's bytes), so it is watched. */
await safe("X5",async()=>{
  const d=path.join(root,"X5"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="x.md";
  mkdirSync(v,{recursive:true}); settings(v); writeFileSync(path.join(v,p),B0);
  const j=new ObsidianNoteReplaceJournal(jdb);
  const l=new SyncReconcilerLedger(":memory:");
  const versions=[ver(1,B0),ver(2,A,S),ver(4,HUMAN)];
  const svc=new SyncReconciler({vaultRoot:v,ledger:l,now:()=>T+900000,serverDevices:[S],
    pending:{list:()=>j.pendingPublications(),done:x=>j.clearPendingPublication(x)},
    history:{list:async q=>({complete:true,versions:q===p?versions:[]}),close(){},state(){return {available:true};}}});
  j.confirmFilesystemPublication=(operationId)=>{
    j.settleUnpublishedFilesystem(operationId,"conflict");
    throw new Error("settled meanwhile by a concurrent status call");
  };
  const backend=new FilesystemNoteBackend(v,jdb,j,()=>T+30000,undefined,fakeExchange,fakeExchange);
  backend.setPublishedListener(x=>svc.recordWrite(x));
  const ad=new ObsidianNoteReplaceOperationAdapter(backend,j,undefined,{filesystem:backend});
  const seal=await ad.plan({path:p,idempotencyKey:"k-x5",nextContent:A});
  let error=null; try { await ad.apply(seal.planRef,"k-x5"); } catch(e) { error=String(e?.message??e).slice(0,120); }
  const onDisk=readFileSync(path.join(v,p),"utf8");
  writeFileSync(path.join(v,p),HUMAN);
  const checks=await svc.checkAll();
  out("X5",{error,onDisk,planStatus:j.get(seal.operationId)?.status,ledger:l.writesFor(p).map(x=>[x.operationId===seal.operationId,!!x.unconfirmed]),
    findings:simple(checks),notice:!!l.notice(p)});
  svc.stop();l.close();j.close();
});
const w=(p,op,b,a)=>({path:p,operationId:op,beforeText:b,afterText:a,beforeSha256:b===""?"absent":sha(b),afterSha256:sha(a),committedAtMs:T+30000});
const recon=(ledger,list,{now,pending,vaultRoot,extra={}})=>new SyncReconciler({vaultRoot,ledger,now,pending,serverDevices:[S],
  history:{list,close(){},state(){return {available:true};}},...extra});

/* N1: the owner stays alive (lease renewed), its plan is never settled; the loss happens at +300 s. */
await safe("N1",async()=>{
  const d=path.join(root,"N1"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="n1.md";
  mkdirSync(v,{recursive:true});
  const c={t:Date.now()};
  const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}), jB=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  jA.recordPublicationIntent(w(p,"op-n1","",A)); writeFileSync(path.join(v,p),A);
  const l=new SyncReconcilerLedger(":memory:");
  let head=A;
  const svc=recon(l,async q=>({complete:true,versions:q===p?[ver(2,A,S),...(head!==A?[ver(4,head)]:[])]:[]}),
    {vaultRoot:v,now:()=>c.t,pending:{list:()=>jB.pendingPublications(),done:x=>jB.clearPendingPublication(x)}});
  const t0=c.t; let firstLedger=null, firstNotice=null;
  for(let s=0;s<=600;s+=10){ c.t=t0+s*1000; jA.renewExecutionLease();
    if(s===300){head=HUMAN;writeFileSync(path.join(v,p),HUMAN);}
    await svc.tick(); if(firstLedger===null&&l.writesFor(p).length) firstLedger=s; if(firstNotice===null&&l.notice(p)) firstNotice=s; }
  out("N1",{firstLedgerAtS:firstLedger,firstNoticeAtS:firstNotice,ledger:l.writesFor(p).map(x=>[x.operationId,!!x.unconfirmed])});
  svc.stop();l.close();jB.close();jA.close();
});

/* Z2: history unavailable for 3 days after the end of the surveillance. Z2b: the same, and a server write on another
   note when the history returns (its check succeeds and brings the failed one due). Z3: the history is always truncated. */
for (const id of ["Z2","Z2b","Z3"]) await safe(id,async()=>{
  const p="z.md", base="Ouverture.\nClôture.\n", full="Ouverture.\nAutorisation du lot.\nClôture.\n", lost="Ouverture.\nRefus du lot.\nClôture.\n";
  const d=path.join(root,id), v=path.join(d,"vault"); mkdirSync(v,{recursive:true}); writeFileSync(path.join(v,p),full);
  let t=T+30000, phase="ok", head=full, calls=0;
  const l=new SyncReconcilerLedger(":memory:");
  const svc=recon(l,async q=>{if(q===p)calls++; if(phase==="down")throw Error("history unavailable");
    return {complete:id!=="Z3",versions:q===p?[ver(1,base),ver(2,full,S),ver(4,head)]:[ver(1,base),ver(2,full,S)]};},
    {vaultRoot:v,now:()=>t,extra:{watchMs:100000,minCheckIntervalMs:0}});
  svc.recordWrite(w(p,"op-"+id,base,full));
  t=T+60000; await svc.tick(); t=T+120000; await svc.tick();
  head=lost; writeFileSync(path.join(v,p),lost);
  if(id!=="Z3") phase="down";
  let back=null, notified=null, checks=0;
  for(let m=0;m<=4*24*60;m+=5){ t=T+140000+m*60000;
    // Z2b's history returns 5 minutes after a failed attempt: without the immediate retry, the next one is 25 minutes later.
    if(id!=="Z3"&&m===3*24*60+(id==="Z2b"?10:0)){phase="ok";back=m;
      if(id==="Z2b"){writeFileSync(path.join(v,"autre.md"),full);svc.recordWrite({...w("autre.md","op-autre",base,full),committedAtMs:t});}}
    const before=calls; await svc.tick(); if(calls>before) checks++;
    const cited=l.proposals({state:"open"}).some(x=>x.findings.some(f=>f.missingLines.includes("Autorisation du lot.")));
    if(notified===null&&cited&&l.notice(p)) notified=m;
    if(notified!==null) break; }
  // A few more passes, an hour apart: a truncated history never ends the surveillance.
  for(let h=1;h<=3;h++){ t+=3_600_000; await svc.tick(); }
  out(id,{checks,historyBackAtMin:back,notifiedAtMin:notified,watchedAtEnd:svc.watched().length,
    lossCited:l.proposals({state:"open"}).some(x=>x.findings.some(f=>f.missingLines.includes("Autorisation du lot.")))});
  svc.stop();l.close();
});

rmSync(root,{recursive:true,force:true});
