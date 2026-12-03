// Cases of the independent counter-check v11 of the Sync reconciler, kept as non-regression: the confirmation
// transaction (C), the 30 s lease and the clocks (K), the recovery of two publications of one note (R), older checks
// (T), the last check before the surveillance ends (Z), and the document-wide line ending equivalence (E).
import {createHash} from "node:crypto";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
await import("./isolated-state.mjs");
const {DatabaseSync}=await import("node:sqlite");

const root=mkdtempSync(path.join(os.tmpdir(),"optimike-reconciler-v11-cases-"));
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

const T=Date.UTC(2026,11,1), S="mcp-test";
const sha=t=>createHash("sha256").update(t).digest("hex");
const ver=(uid,text,device="desk",ts=T+uid*30000)=>({uid,text,device,ts,sha256:sha(text),deleted:false});
const w=(p,op,b,a,extra={})=>({path:p,operationId:op,beforeText:b,afterText:a,beforeSha256:b===""?"absent":sha(b),afterSha256:sha(a),committedAtMs:T+30000,...extra});
const simple=o=>o.flatMap(x=>x.findings.map(f=>[f.kind,f.reason??null,f.severity??"alert",f.missingLines]));
const A="Contrôle comptable intégral.\n", HUMAN="La copie a été remplacée.\n";
const at=()=>T+900000;
let n=0;
export const results=[];
const out=(id,r)=>results.push({id,...r});
const safe=async(id,fn)=>{try{await fn();}catch(e){out(id,{crash:String(e?.stack??e).slice(0,600)});}};
function sub(id){const d=path.join(root,id);mkdirSync(path.join(d,"vault"),{recursive:true});return d;}
function recon(ledger,list,{now=at,pending,vaultRoot=vault,extra={}}={}){
  return new SyncReconciler({vaultRoot,ledger,now,pending,serverDevices:[S],history:{list,close(){},state(){return {available:true};}},...extra});
}
async function writer(journal,vaultDir,jdb,p,content,onPublished){
  const settings=path.join(vaultDir,".obsidian","plugins","frontmatter-date-manager");
  mkdirSync(settings,{recursive:true});
  writeFileSync(path.join(vaultDir,".obsidian","community-plugins.json"),JSON.stringify(["frontmatter-date-manager"]));
  writeFileSync(path.join(settings,"data.json"),JSON.stringify({enableAutoUpdate:true,enableCreateTime:true,headerCreated:"created",headerUpdated:"updated",dateFormat:"yyyy-MM-dd'T'HH:mm:ss",filterRules:"*.md"}));
  const backend=new FilesystemNoteBackend(vaultDir,jdb,journal,()=>T+30000);
  if(onPublished)backend.setPublishedListener(onPublished);
  const adapter=new NoteCreateOperationAdapter(backend,journal);
  const seal=await adapter.plan({path:p,content,idempotencyKey:"key-"+p+(n++)});
  return {backend,seal,go:()=>adapter.apply(seal.planRef,"key-"+p+(n-1))};
}
const pend=j=>j.pendingPublications().map(x=>[x.path,x.sequence,!!x.unconfirmed]);
const rowsOf=(l,p)=>l.writesFor(p).map(x=>[x.operationId,!!x.unconfirmed]);
const rd=(v,p)=>existsSync(path.join(v,p))?readFileSync(path.join(v,p),"utf8"):null;
const histCreate=(p,content,head)=>async q=>({complete:true,versions:q===p?[ver(2,content,S),ver(4,head)]:[]});

/* C: the confirmation transaction fails once (C1), and the removal of the intent fails too (C2). */
for (const [id,fail] of [["C1-ctl",null],["C1","confirm"],["C2","confirm+clear"]]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="c.md";
  const j=new ObsidianNoteReplaceJournal(jdb);
  const l=new SyncReconcilerLedger(path.join(d,"r.sqlite"));
  const svc=recon(l,histCreate(p,A,HUMAN),{vaultRoot:v,pending:{list:()=>j.pendingPublications(),done:x=>j.clearPendingPublication(x)}});
  if(fail){const orig=j.confirmFilesystemPublication.bind(j);let once=true;j.confirmFilesystemPublication=(...a)=>{if(once){once=false;throw Error("SQLITE_BUSY: database is locked (simulated)");}return orig(...a);};}
  if(fail==="confirm+clear"){j.clearPendingPublication=()=>{throw Error("SQLITE_BUSY (simulated)");};}
  const wr=await writer(j,v,jdb,p,A,x=>svc.recordWrite(x));
  let res;try{res=await wr.go();}catch(e){res={error:String(e.message).slice(0,120)};}
  const onDisk=rd(v,p), pendingAfter=pend(j);
  svc.stop(); j.close();
  // Restart: a new instance, after the dead one's lease, runs the governed recovery.
  const j2=new ObsidianNoteReplaceJournal(jdb,{now:()=>Date.now()+120_000});
  const b2=new FilesystemNoteBackend(v,jdb,j2,()=>T+60000);
  await b2.restoreInterruptedReplacements();
  const plan=j2.get(wr.seal.operationId);
  const svc2=recon(l,histCreate(p,A,HUMAN),{vaultRoot:v,pending:{list:()=>j2.pendingPublications(),done:x=>j2.clearPendingPublication(x)}});
  writeFileSync(path.join(v,p),HUMAN);
  const checks=await svc2.checkAll(); await svc2.tick();
  const prop=svc2.proposals()[0];
  out(id,{apply:res?.error?"error":"ok",onDisk,pendingAfter,planStatus:plan?.status,
    pendingAfterRestart:pend(j2),ledger:rowsOf(l,p),findings:simple(checks),repair:!!prop?.text,notice:!!l.notice(p)});
  svc2.stop(); l.close(); j2.close();
});

/* K: another instance imports the intent as unconfirmed during the publication: lease lapsed (K1), writer's clock
   60 s late (K2), the note already notified today (K1n). The confirmed inscription must replace it. */
for (const [id,mode,prior] of [["K-ctl","none",false],["K-ctl-n","none",true],["K1","lapse",false],["K1n","lapse",true],["K2","skew",false]]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), rdb=path.join(d,"r.sqlite"), p="b.md";
  const jA=new ObsidianNoteReplaceJournal(jdb, mode==="skew"?{now:()=>Date.now()-60_000}:{});
  const jB=new ObsidianNoteReplaceJournal(jdb);
  const lA=new SyncReconcilerLedger(rdb), lB=new SyncReconcilerLedger(rdb);
  const list=histCreate(p,A,HUMAN);
  const svcA=recon(lA,list,{vaultRoot:v,pending:{list:()=>jA.pendingPublications(),done:x=>jA.clearPendingPublication(x)}});
  const svcB=recon(lB,list,{vaultRoot:v,pending:{list:()=>jB.pendingPublications(),done:x=>jB.clearPendingPublication(x)}});
  let seenByB=null;
  const orig=jA.recordPublicationIntent.bind(jA);
  jA.recordPublicationIntent=x=>{const r=orig(x);
    if(mode==="lapse"){const raw=new DatabaseSync(jdb);raw.prepare("UPDATE obsidian_note_replace_runtime_leases SET expires_at=?").run(new Date(Date.now()-1000).toISOString());raw.close();}
    seenByB=pend(jB); svcB["importPending"](); return r;};
  const wr=await writer(jA,v,jdb,p,A,x=>svcA.recordWrite(x));
  const res=await wr.go();
  if(prior) lA.recordNotice(p,at()-3_600_000,"earlier-notice");
  writeFileSync(path.join(v,p),HUMAN);
  const checks=await svcA.checkAll();
  const prop=svcA.proposals()[0], note=lA.notice(p);
  const plan=jA.get(wr.seal.operationId);
  out(id,{apply:res?.status??res?.phase,planStatus:plan?.status,confirmed:!!plan?.filesystem?.publicationConfirmed,seenByB,
    ledger:rowsOf(lA,p),findings:simple(checks),repair:!!prop?.text,notifiedNow:!!note&&note.notifiedAtMs===at()});
  svcA.stop();svcB.stop();lA.close();lB.close();jB.close();jA.close();
});

/* K-own: the instance that publishes imports its pending publications during its own publication, with a lease far
   shorter than the publication: its own intent is in flight, never imported as unconfirmed. */
await safe("K-own",async()=>{
  const d=sub("K-own"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="own.md";
  const j=new ObsidianNoteReplaceJournal(jdb,{executionLeaseMs:1});
  const l=new SyncReconcilerLedger(":memory:");
  const svc=recon(l,histCreate(p,A,HUMAN),{vaultRoot:v,pending:{list:()=>j.pendingPublications(),done:x=>j.clearPendingPublication(x)}});
  let seenBySelf=null;
  const orig=j.recordPublicationIntent.bind(j);
  j.recordPublicationIntent=x=>{const r=orig(x);const until=Date.now()+5;while(Date.now()<until){/* the lease lapses */}
    seenBySelf=pend(j);svc["importPending"]();return r;};
  const wr=await writer(j,v,jdb,p,A,x=>svc.recordWrite(x));
  await wr.go();
  out("K-own",{seenBySelf,ledger:rowsOf(l,p)});
  svc.stop();l.close();j.close();
});

/* K3: the writer's clock is an hour ahead and it stops right after publishing (its lease row stays). The reader
   judges the lease by its own clock: the intent is visible once the heartbeat has not changed for a lease period. */
await safe("K3",async()=>{
  const d=sub("K3"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="b3.md";
  const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>Date.now()+3_600_000});
  jA.recordPublicationIntent(w(p,"op-k3","",A));
  writeFileSync(path.join(v,p),A); // published, then the process stops (no close: the lease row stays)
  let readerNow=Date.now();
  const jB=new ObsidianNoteReplaceJournal(jdb,{now:()=>readerNow});
  const l=new SyncReconcilerLedger(":memory:");
  const svc=recon(l,histCreate(p,A,HUMAN),{vaultRoot:v,pending:{list:()=>jB.pendingPublications(),done:x=>jB.clearPendingPublication(x)}});
  writeFileSync(path.join(v,p),HUMAN);
  await svc.tick();
  const first={visible:pend(jB),ledger:rowsOf(l,p)};
  readerNow+=31_000; // a lease period of the reader's clock, the heartbeat unchanged
  await svc.tick();
  out("K3",{first,afterLease:{ledger:rowsOf(l,p),watched:svc.watched().length}});
  // Closed only after the observations: an open handle keeps the file locked on Windows and fails the cleanup.
  svc.stop();l.close();jB.close();jA.close();
});

/* R: two publications of one note pending; the first fails to import every time (R1), or its removal from the
   journal always fails (R2). */
for (const [id,persist] of [["R1",true],["R1-ctl",false]]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), p="r.md";
  const j=new ObsidianNoteReplaceJournal(path.join(d,"g.sqlite"));
  const base="Ouverture.\nClôture.\n", a1="Ouverture.\nVisa du trésorier.\nClôture.\n", a2="Ouverture.\nVisa du trésorier.\nRéserve levée.\nClôture.\n";
  const head="Ouverture.\nRéserve levée.\nClôture.\n";
  j.recordPendingPublication(w(p,"op-r1",base,a1));
  j.recordPendingPublication(w(p,"op-r2",a1,a2,{committedAtMs:T+60000}));
  writeFileSync(path.join(v,p),head);
  const l=new SyncReconcilerLedger(":memory:");
  const ins=l.recordWrite.bind(l);
  l.recordWrite=x=>{if(persist&&x.operationId==="op-r1")throw Error("persistent error on the first publication");ins(x);};
  const list=async q=>({complete:true,versions:q===p?[ver(1,base),ver(2,a1,S),ver(3,a2,S,T+90000),ver(5,head)]:[]});
  const svc=recon(l,list,{vaultRoot:v,pending:{list:()=>j.pendingPublications(),done:x=>j.clearPendingPublication(x)}});
  const first=await svc.checkAll(); const second=await svc.checkAll();
  const status=svc.status();
  out(id,{ledger:rowsOf(l,p),pending:pend(j),findings:[simple(first),simple(second)],
    status:{pendingImportErrors:status.pendingImportErrors,lastError:status.lastError,lastPendingImportError:status.lastPendingImportError}});
  svc.stop();l.close();j.close();
});
await safe("R2",async()=>{
  const d=sub("R2"), v=path.join(d,"vault"), p="r2.md";
  const j=new ObsidianNoteReplaceJournal(path.join(d,"g.sqlite"));
  j.recordPendingPublication(w(p,"op-r2","",A));
  writeFileSync(path.join(v,p),A);
  const l=new SyncReconcilerLedger(":memory:");
  let t=T+60000;
  const svc=recon(l,histCreate(p,A,A),{vaultRoot:v,now:()=>t,pending:{list:()=>j.pendingPublications(),done:()=>{throw Error("removal impossible");}},extra:{watchMs:120000,scheduleMs:[10000,30000,60000],minCheckIntervalMs:0}});
  const seen=[];
  for(let i=0;i<8;i++){t+=60000;await svc.tick();seen.push([t-T,svc.watched().length,svc.status().checks]);}
  out("R2",{seen,pendingErrors:svc.status().pendingImportErrors,lastPendingImportError:svc.status().lastPendingImportError});
  svc.stop();l.close();j.close();
});

/* T: an older check never replaces the state a newer one recorded. */
await safe("T1",async()=>{
  const p="t.md", base="Ouverture.\nClôture.\n", full="Ouverture.\nAutorisation du lot.\nClôture.\n", lost="Ouverture.\nRefus du lot.\nClôture.\n";
  const d=sub("T1"), v=path.join(d,"vault"), file=path.join(d,"r.sqlite");
  writeFileSync(path.join(v,p),lost);
  const l1=new SyncReconcilerLedger(file), l2=new SyncReconcilerLedger(file);
  let release,started;const gate=new Promise(r=>release=r), go=new Promise(r=>started=r);
  const older=recon(l1,async()=>{started();await gate;return {complete:true,versions:[ver(1,base),ver(2,full,S),ver(4,lost)]};},{vaultRoot:v});
  const newer=recon(l2,async()=>{throw Error("history unavailable");},{vaultRoot:v});
  older.recordWrite(w(p,"op-t1",base,full));
  const inflight=older.checkAll(); await go; const nres=await newer.checkAll(); release(); const ores=await inflight;
  out("T1",{newer:nres.map(x=>x.error??null),older:simple(ores),open:l1.proposals({state:"open"}).map(x=>[x.status,x.findings.map(f=>f.kind+":"+(f.reason??""))])});
  older.stop();newer.stop();l1.close();l2.close();
});
await safe("T2",async()=>{
  const p="t2.md", base="Ouverture.\nClôture.\n", full="Ouverture.\nAutorisation du lot.\nClôture.\n", lost="Ouverture.\nClôture.\n";
  const d=sub("T2"), v=path.join(d,"vault"), file=path.join(d,"r.sqlite");
  writeFileSync(path.join(v,p),lost+" ");
  const l1=new SyncReconcilerLedger(file), l2=new SyncReconcilerLedger(file);
  let release,started;const gate=new Promise(r=>release=r), go=new Promise(r=>started=r);
  const older=recon(l1,async()=>{started();await gate;return {complete:true,versions:[ver(1,base),ver(2,full,S),ver(4,full+"Note.\n")]};},{vaultRoot:v});
  const newer=recon(l2,async()=>({complete:true,versions:[ver(1,base),ver(2,full,S),ver(4,full+"Note.\n"),ver(5,lost+"Note.\n")]}),{vaultRoot:v});
  older.recordWrite(w(p,"op-t2",base,full));
  const inflight=older.checkAll(); await go; const nres=await newer.checkAll(); release(); const ores=await inflight;
  out("T2",{newer:simple(nres),older:ores.map(x=>x.error??"ok"),open:l1.proposals({state:"open"}).map(x=>[x.headUid,x.findings.map(f=>f.kind)]),notice:!!l1.notice(p)});
  older.stop();newer.stop();l1.close();l2.close();
});

/* Z: the loss happens after the last ordinary check; the history is unavailable at the last check (Z1), and the note
   was already notified today (Z1n). The surveillance goes on until a complete check cites the line. */
for (const [id,prior] of [["Z-ctl",false],["Z1",false],["Z1n",true]]) await safe(id,async()=>{
  const p="z.md", base="Ouverture.\nClôture.\n", full="Ouverture.\nAutorisation du lot.\nClôture.\n", lost="Ouverture.\nRefus du lot.\nClôture.\n";
  const d=sub(id), v=path.join(d,"vault");
  writeFileSync(path.join(v,p),full);
  let t=T+30000, phase="ok", head=full;
  const l=new SyncReconcilerLedger(":memory:");
  const svc=recon(l,async()=>{if(phase==="down")throw Error("history unavailable");return {complete:true,versions:[ver(1,base),ver(2,full,S),ver(4,head)]};},
    {vaultRoot:v,now:()=>t,extra:{watchMs:100000,scheduleMs:[20000,60000,600000],minCheckIntervalMs:0}});
  svc.recordWrite(w(p,"op-z",base,full));
  t=T+60000; await svc.tick();
  t=T+120000; await svc.tick();
  if(prior) l.recordNotice(p,t-1000,"earlier-uncertainty");
  head=lost; writeFileSync(path.join(v,p),lost);
  if(id!=="Z-ctl") phase="down";
  t=T+140000; await svc.tick(); // last check
  const afterFinal=svc.watched().length;
  t=T+145000; await svc.tick(); // before the failed check's due time: no new attempt
  const failedBeforeDue=svc.status().failedChecks;
  phase="ok"; t=T+200000; await svc.tick(); await svc.tick();
  const open=l.proposals({state:"open"});
  out(id,{watchedAfterFinal:afterFinal,failedBeforeDue,watchedAtEnd:svc.watched().length,
    lossProven:open.some(x=>x.findings.some(f=>f.missingLines.includes("Autorisation du lot."))),
    notifiedForThis:!!l.notice(p)&&l.notice(p).proposalId!=="earlier-uncertainty"});
  svc.stop();l.close();
});

/* E: CRLF/LF and a BOM are an equivalence of the whole document, never of a line. */
{
  const P="e.md";
  const eq=(id,before,after,head)=>safe(id,async()=>{
    const d=sub(id), v=path.join(d,"vault");
    writeFileSync(path.join(v,P),head);
    const l=new SyncReconcilerLedger(":memory:");
    const svc=recon(l,async q=>({complete:true,versions:q===P?[ver(1,before),ver(2,after,S),ver(4,head)]:[]}),{vaultRoot:v});
    svc.recordWrite(w(P,"op-"+id,before,after));
    const res=await svc.checkAll();
    out(id,{findings:simple(res),notice:!!l.notice(P),repairText:svc.proposals()[0]?.text??null});
    svc.stop();l.close();
  });
  const b="Ouverture.\nClôture.\n";
  await eq("E1",b,"Ouverture.\n```bat\r\n@echo off\r\nset X=1\r\n```\nClôture.\n","Ouverture.\n```bat\n@echo off\nset X=1\n```\nClôture.\n");
  await eq("E2",b,"Ouverture.\nUn\rDeux\nClôture.\n","Ouverture.\nUn\nDeux\nClôture.\n");
  await eq("E3",b,"Ouverture.\nVisa requis.\nClôture.\n","﻿Ouverture.\r\nClôture.\r\n");
  await eq("E4",b,"Ouverture.\nCode﻿A12\nClôture.\n","Ouverture.\nCodeA12\nClôture.\n");
  await eq("E5",b,"Ouverture.\nClôture.\nFin\n","Ouverture.\nClôture.\nFin\r");
  await eq("E6","---\na: 1\n---\n"+b,"---\na: 1\nb: \"x\r\n  y\"\n---\n"+b,"---\na: 1\nb: \"x\n  y\"\n---\n"+b);
  await eq("E7",b,"Ouverture.\nTotal\r\r\nClôture.\n","Ouverture.\nTotal\nClôture.\n");
  // The whole document in CRLF, then in LF: encoding, no finding.
  await eq("E8",b,"Ouverture.\r\nVisa requis.\r\nClôture.\r\n","Ouverture.\nVisa requis.\nClôture.\n");
}

rmSync(root,{recursive:true,force:true});
