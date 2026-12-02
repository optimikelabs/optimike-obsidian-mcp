// Cases of the independent counter-check v14 of the Sync reconciler, kept as non-regression.
// IF: an intent in flight must never stay silent for good: a confirmation that meets another process's SQLite lock
// (IF1f, IF1g), a journal that refuses every write (IF1b), another process alive and stuck (IF2, IF2d), and the same bytes
// as an earlier write proven by the order of versions (IF5). WN: the surveillance waits for the first upload Sync shows
// (WN1, WN4), extends at its last check (WN5), and is abandoned with a notification after 30 days (WN6). BK5: a wall
// clock that goes back two hours right before the history returns.
import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
await import("./isolated-state.mjs");

const T=Date.UTC(2026,11,1), S="mcp-test";
const sha=t=>createHash("sha256").update(t).digest("hex");
const A="Contrôle comptable intégral.\n", B0="Ancienne version.\n", HUMAN="La copie a été remplacée.\n", Bt="Version intermédiaire.\n";
const Ct="Contrôle comptable intégral.\nSignature du directeur.\n";
const LINE="Contrôle comptable intégral.";
const root=mkdtempSync(path.join(os.tmpdir(),"optimike-reconciler-v14-cases-"));
process.env.OBSIDIAN_RUNTIME_MODE="headless-filesystem"; process.env.OBSIDIAN_VAULT=path.join(root,"vault");
process.env.OPTIMIKE_VAULT_TIMEZONE=Intl.DateTimeFormat().resolvedOptions().timeZone;
const {SyncReconcilerLedger}=await import("../../dist/services/syncReconciler/ledger.js");
const {SyncReconciler}=await import("../../dist/services/syncReconciler/reconciler.js");
const {ObsidianNoteReplaceJournal}=await import("../../dist/services/operations/obsidianNoteReplaceJournal.js");
const {FilesystemNoteBackend}=await import("../../dist/services/operations/filesystemNoteBackend.js");
const {NoteCreateOperationAdapter}=await import("../../dist/services/operations/noteCreateOperationAdapter.js");
const {ObsidianNoteReplaceOperationAdapter}=await import("../../dist/services/operations/obsidianNoteReplaceOperationAdapter.js");
const {config}=await import("../../dist/config/index.js");

export const results=[];
const out=(id,r)=>results.push({id,...r});
const safe=async(id,fn)=>{try{await fn();}catch(e){out(id,{crash:String(e?.stack??e).slice(0,700)});}};
const ver=(uid,text,device="desk",ts=T+uid*30000)=>({uid,text,device,ts,sha256:sha(text),deleted:false});
const w=(p,op,b,a,extra={})=>({path:p,operationId:op,beforeText:b,afterText:a,beforeSha256:b===""?"absent":sha(b),afterSha256:sha(a),committedAtMs:T+30000,...extra});
const cited=(l,line)=>l.proposals({state:"open"}).some(x=>x.findings.some(f=>(f.severity??"alert")==="alert"&&f.missingLines.includes(line)));
const notifiedFor=(l,line,after)=>{const n=l.notifiedProposals(); const ps=l.proposals({}).filter(x=>n.has(x.id)&&x.createdAtMs>=after&&x.findings.some(f=>f.missingLines.includes(line))); return ps.length?Math.min(...ps.map(x=>x.createdAtMs)):null;};
function sub(id){const d=path.join(root,id);mkdirSync(path.join(d,"vault"),{recursive:true});return d;}
function recon(ledger,list,{now,pending,vaultRoot,extra={}}){
  return new SyncReconciler({vaultRoot,ledger,now,pending,serverDevices:[S],history:{list,close(){},state(){return {available:true};}},...extra});
}
function settings(v){
  const s=path.join(v,".obsidian","plugins","frontmatter-date-manager");mkdirSync(s,{recursive:true});
  writeFileSync(path.join(v,".obsidian","community-plugins.json"),JSON.stringify(["frontmatter-date-manager"]));
  writeFileSync(path.join(s,"data.json"),JSON.stringify({enableAutoUpdate:true,enableCreateTime:true,headerCreated:"created",headerUpdated:"updated",dateFormat:"yyyy-MM-dd'T'HH:mm:ss",filterRules:"*.md"}));
}

/* IF2: another process published (exchange done), never confirms and stays alive (lease renewed). Sync offline: no
   server version. A person replaces the note at +60 s. IF2d: the owner dies at +1 h. */
for (const [id,dieAt] of [["IF2",null],["IF2d",3600]]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="i.md";
  const c={t:Date.now()}; const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}), jB=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}); jA.renewExecutionLease();
  writeFileSync(path.join(v,p),B0); const t0=c.t;
  jA.recordPublicationIntent({...w(p,"op-"+id,B0,A),committedAtMs:t0}); writeFileSync(path.join(v,p),A);
  const l=new SyncReconcilerLedger(":memory:"); const versions=[ver(1,B0,"desk",t0-60000)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>jB.pendingPublications(),done:x=>jB.clearPendingPublication(x)}});
  let firstNotice=null;
  for(let s=0;s<=6*3600;s+=60){ c.t=t0+s*1000; if(dieAt===null||s<dieAt) jA.renewExecutionLease();
    if(s===60){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",c.t)); }
    await svc.tick(); if(firstNotice===null&&l.notice(p)) { firstNotice=s; break; } }
  out(id,{firstNoticeAtS:firstNotice,cited:cited(l,LINE)});
  svc.stop(); l.close(); jA.close(); jB.close();
});

/* IF5: op1 wrote A, op2 wrote Bt (both confirmed); op3 puts A back (intent, exchange done, owner alive and stuck). Sync
   shows the server's upload of A after op2's upload: only op3 can have sent it. A person overwrites at +10 min. */
await safe("IF5",async()=>{
  const d=sub("IF5"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="i5.md";
  const c={t:Date.now()}; const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}), jB=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}); jA.renewExecutionLease(); const t0=c.t;
  const l=new SyncReconcilerLedger(":memory:");
  const versions=[ver(1,B0,"desk",t0-7200000),ver(2,A,S,t0-7100000),ver(3,Bt,S,t0-3500000)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>jB.pendingPublications(),done:x=>jB.clearPendingPublication(x)}});
  svc.recordWrite({...w(p,"op1",B0,A),committedAtMs:t0-7110000}); svc.recordWrite({...w(p,"op2",A,Bt),committedAtMs:t0-3510000});
  writeFileSync(path.join(v,p),Bt);
  jA.recordPublicationIntent({...w(p,"op3",Bt,A),committedAtMs:t0}); writeFileSync(path.join(v,p),A); versions.push(ver(5,A,S,t0+5000));
  l.recordNotice(p,t0-3_600_000,"prior-notification");
  for(let s=0;s<=3600;s+=60){ c.t=t0+s*1000; jA.renewExecutionLease();
    if(s===600){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(6,HUMAN,"desk",c.t)); }
    await svc.tick(); }
  const nl=notifiedFor(l,LINE,t0+600000);
  out("IF5",{lossNoticeAtS:nl===null?null:(nl-t0)/1000,rows:l.writesFor(p).map(x=>[x.operationId,!!x.unconfirmed])});
  svc.stop(); l.close(); jA.close(); jB.close();
});

/* IF1b: one process. A create published by link; then the governed journal refuses every write (state volume full):
   confirmation, commits and settlements throw. The process goes on. Sync paused; a local tool replaces the note at +60 s. */
await safe("IF1b",async()=>{
  const d=sub("IF1b"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="g.md"; settings(v);
  const c={t:Date.now()}; const j=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  const backend=new FilesystemNoteBackend(v,jdb,j,()=>c.t);
  const l=new SyncReconcilerLedger(":memory:"); const versions=[];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>j.pendingPublications(),done:x=>j.clearPendingPublication(x)}});
  backend.setPublishedListener(x=>svc.recordWrite(x));
  const ad=new NoteCreateOperationAdapter(backend,j);
  const seal=await ad.plan({path:p,content:A,idempotencyKey:"k-if1b"});
  const full=()=>{ const e=new Error("database or disk is full");e.code="ERR_SQLITE_ERROR";e.errcode=13;throw e; };
  const saved={}; for(const k of ["commitAfterVerifiedProof","settleUnpublishedFilesystem","markPublicationPublished","recordPendingPublication","transition","settleFilesystemLockBusy"]) saved[k]=j[k];
  const confirm=j.confirmFilesystemPublication;
  j.confirmFilesystemPublication=()=>{ for(const k of Object.keys(saved)) j[k]=full; full(); };
  try{ await ad.apply(seal.planRef,"k-if1b"); }catch{ /* the journal refuses */ }
  const t0=c.t; let lossNotice=null;
  for(let s=0;s<=3600;s+=60){ c.t=t0+s*1000;
    if(s===60){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",c.t)); }
    await svc.tick(); if(lossNotice===null&&s>=60&&l.notice(p)) lossNotice=s; }
  for(const k of Object.keys(saved)) j[k]=saved[k]; j.confirmFilesystemPublication=confirm;
  out("IF1b",{lossNoticeAtS:lossNotice,cited:cited(l,LINE)});
  svc.stop(); l.close(); j.close();
});

/* IF1f/IF1g: real replacements in one process (op1 B0 -> A, op2 A -> Bt, op3 Bt -> X). Another process holds a real SQLite
   write lock on the governed journal from op3's confirmation until apply() returns. IF1f: X = A, Sync online, a person
   overwrites at +1 h. IF1g: X = Ct (new text), Sync paused for op3, a local tool overwrites at +60 s. */
for (const [id,X,upload,lossAt,lossLine] of [["IF1f",A,true,3600,LINE],["IF1g",Ct,false,60,"Signature du directeur."]]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="r.md";
  const legacy=config.headlessAllowTransientAbsence; config.headlessAllowTransientAbsence=true;
  try {
    settings(v); const c={t:Date.now()}; const j=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t,sqliteBusyTimeoutMs:200}); writeFileSync(path.join(v,p),B0);
    const backend=new FilesystemNoteBackend(v,jdb,j,()=>c.t);
    const l=new SyncReconcilerLedger(":memory:"); const versions=[ver(1,B0,"desk",c.t-600000)]; let uid=2;
    const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>j.pendingPublications(),done:x=>j.clearPendingPublication(x)}});
    backend.setPublishedListener(x=>svc.recordWrite(x));
    const ad=new ObsidianNoteReplaceOperationAdapter(backend,j,undefined,{filesystem:backend});
    let locker=null, op3=null;
    const step=async(text,key,fault,send)=>{ const seal=await ad.plan({path:p,idempotencyKey:key,nextContent:text});
      const orig=j.confirmFilesystemPublication;
      if(fault){ op3=seal.operationId; j.confirmFilesystemPublication=function(...a){ if(!locker){ locker=new DatabaseSync(jdb); locker.exec("PRAGMA busy_timeout=5000"); locker.exec("BEGIN IMMEDIATE"); } return orig.apply(this,a); }; }
      let err=null; try{ await ad.apply(seal.planRef,key); }catch(e){ err=String(e?.message??e).slice(0,100); }
      j.confirmFilesystemPublication=orig; if(locker){ locker.exec("ROLLBACK"); locker.close(); locker=null; }
      const disk=readFileSync(path.join(v,p),"utf8"); if(send) versions.push(ver(uid++,disk,S,c.t+5000));
      return {err,status:j.get(seal.operationId)?.status}; };
    await step(A,"k1",false,true); c.t+=600000; for(let k=0;k<5;k++){ c.t+=60000; await svc.tick(); }
    await step(Bt,"k2",false,true); c.t+=600000; for(let k=0;k<5;k++){ c.t+=60000; await svc.tick(); }
    const r3=await step(X,"k3",true,upload); const t0=c.t;
    for(let s=0;s<=2*3600;s+=60){ c.t=t0+s*1000; j.renewExecutionLease();
      if(s===lossAt){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(uid++,HUMAN,"desk",c.t)); }
      await svc.tick(); }
    const nl=notifiedFor(l,lossLine,t0+lossAt*1000);
    out(id,{r3,planStatusAfter:j.get(op3)?.status,lossNoticeAtS:nl===null?null:(nl-t0)/1000,cited:cited(l,lossLine),rows:l.writesFor(p).map(x=>!!x.unconfirmed)});
    svc.stop(); l.close(); j.close();
  } finally { config.headlessAllowTransientAbsence=legacy; }
});

/* WN1: the server stays off 8 days; at restart the reconciler checks before Sync uploads (upload at +3 min), a person
   overwrites an hour later. WN4: Sync stopped 8 days while the reconciler runs; then the upload, then the overwrite. */
await safe("WN1",async()=>{
  const d=sub("WN1"), v=path.join(d,"vault"), p="w.md"; writeFileSync(path.join(v,p),A);
  let t=T+30000; const l=new SyncReconcilerLedger(":memory:"); const versions=[ver(1,B0,"desk",T)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>t});
  svc.recordWrite(w(p,"op-wn1",B0,A)); t=T+60000; await svc.tick();
  const boot=T+8*24*3_600_000;
  t=boot; await svc.tick(); t=boot+2000; await svc.tick(); const watchedAfterBoot=svc.watched().length;
  t=boot+180000; versions.push(ver(2,A,S,t));
  for(let k=0;k<5;k++){ t+=60000; await svc.tick(); }
  t=boot+3_600_000; writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",t));
  for(let k=0;k<120;k++){ t+=60000; await svc.tick(); }
  const nl=notifiedFor(l,LINE,boot+3_600_000);
  out("WN1",{watchedAfterBoot,lossNoticeMinAfter:nl===null?null:(nl-boot-3_600_000)/60000});
  svc.stop(); l.close();
});
await safe("WN4",async()=>{
  const d=sub("WN4"), v=path.join(d,"vault"), p="w.md"; writeFileSync(path.join(v,p),A);
  let t=T+30000; const l=new SyncReconcilerLedger(":memory:"); const versions=[ver(1,B0,"desk",T)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>t});
  svc.recordWrite(w(p,"op-wn4",B0,A));
  const up=T+8*24*3_600_000; while(t<up){ t+=600000; await svc.tick(); }
  const watchedBeforeUpload=svc.watched().length;
  versions.push(ver(2,A,S,t)); for(let k=0;k<10;k++){ t+=60000; await svc.tick(); }
  t=up+3_600_000; writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",t));
  for(let k=0;k<120;k++){ t+=60000; await svc.tick(); }
  const nl=notifiedFor(l,LINE,up+3_600_000);
  out("WN4",{watchedBeforeUpload,lossNoticeMinAfter:nl===null?null:(nl-up-3_600_000)/60000});
  svc.stop(); l.close();
});
/* WN5: no upload for almost 30 days; the upload arrives a minute before the bound and only the last check sees it: the
   surveillance goes on for 168 h from that upload, and an overwrite an hour later notifies. WN6: no upload in 30 days:
   the surveillance is abandoned, and that is notified with the write's line. */
// WN6b: WN6 with a 30-day window setting: the earlier findings' signatures are still kept, and the abandonment notifies anyway.
for (const id of ["WN5","WN6","WN6b"]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), p="w.md"; writeFileSync(path.join(v,p),A);
  let t=T+30000; const l=new SyncReconcilerLedger(":memory:"); const versions=[ver(1,B0,"desk",T)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>t,extra:id==="WN6b"?{watchMs:30*24*3_600_000}:{}});
  svc.recordWrite(w(p,"op-"+id,B0,A));
  const bound=T+30000+30*24*3_600_000;
  while(t<bound-60000){ t+=3_600_000; if(t>bound-60000) t=bound-60000; await svc.tick(); }
  // An earlier notification of the day never hides the abandonment.
  if(id!=="WN5") l.recordNotice(p,bound-3_600_000,"prior-notification");
  if(id==="WN5") versions.push(ver(2,A,S,bound-60000));
  let finalBranch=false;
  for(let k=0;k<8*60;k++){ t+=60000; const before=svc.watched()[0]; await svc.tick();
    if(before&&before.untilMs<t&&before.nextCheckMs>before.untilMs) finalBranch=true;
    if(id==="WN5"&&k===60){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",t)); } }
  const abandoned=l.proposals({}).some(x=>x.findings.some(f=>f.reason==="watch_abandoned_without_upload"&&f.missingLines.includes(LINE)));
  const nl=notifiedFor(l,LINE,bound-60000);
  out(id,{finalBranch,watchedEnd:svc.watched().length,abandoned,noticeMinAfterBound:nl===null?null:Math.round((nl-bound)/60000)});
  svc.stop(); l.close();
});

/* IF1h: the confirmation meets another process's lock once (SQLITE_BUSY on BEGIN IMMEDIATE): it is tried again and the
   plan is committed, the publication confirmed and inscribed. */
await safe("IF1h",async()=>{
  const d=sub("IF1h"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="h.md"; settings(v);
  const c={t:Date.now()}; const j=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t,executionSweepIntervalMs:1e12,purgeIntervalMs:1e12});
  const backend=new FilesystemNoteBackend(v,jdb,j,()=>c.t);
  const l=new SyncReconcilerLedger(":memory:");
  const svc=recon(l,async()=>({complete:true,versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>j.pendingPublications(),done:x=>j.clearPendingPublication(x)}});
  backend.setPublishedListener(x=>svc.recordWrite(x));
  const ad=new NoteCreateOperationAdapter(backend,j);
  const seal=await ad.plan({path:p,content:A,idempotencyKey:"k-if1h"});
  const db=j.db, exec=db.exec.bind(db); let armed=false, busy=0;
  db.exec=sql=>{ if(armed&&sql==="BEGIN IMMEDIATE"&&busy<1){ busy++; const e=new Error("database is locked"); e.code="ERR_SQLITE_ERROR"; e.errcode=5; throw e; } return exec(sql); };
  const confirm=j.confirmFilesystemPublication;
  j.confirmFilesystemPublication=function(...a){ armed=true; try { return confirm.apply(this,a); } finally { armed=false; } };
  let err=null; try{ await ad.apply(seal.planRef,"k-if1h"); }catch(e){ err=String(e?.message??e).slice(0,100); }
  db.exec=exec; j.confirmFilesystemPublication=confirm;
  out("IF1h",{err,busy,planStatus:j.get(seal.operationId)?.status,ledger:l.writesFor(p).map(x=>!!x.unconfirmed)});
  svc.stop(); l.close(); j.close();
});

/* D5: op-0 wrote B0 (confirmed); op-a puts A (unconfirmed); op-b, a later write, left the same bytes A (confirmed). A
   server upload of A after op-0's may come from op-b as well: op-a stays unconfirmed. */
await safe("D5",async()=>{
  const d=sub("D5"), v=path.join(d,"vault"), p="d5.md", C=Bt, BASE="Base.\n";
  let t=T+200000; const l=new SyncReconcilerLedger(":memory:");
  writeFileSync(path.join(v,p),HUMAN);
  const versions=[ver(1,BASE,"desk",T),ver(2,B0,S,T+40000),ver(3,C,"desk",T+70000),ver(4,A,S,T+100000),ver(5,HUMAN,"desk",T+150000)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>t});
  svc.recordWrite(w(p,"op-0",BASE,B0));
  svc.recordWrite({...w(p,"op-a",B0,A),committedAtMs:T+50000,unconfirmed:true});
  svc.recordWrite({...w(p,"op-b",C,A),committedAtMs:T+90000});
  await svc.checkAll();
  out("D5",{ledger:l.writesFor(p).map(x=>[x.operationId,!!x.unconfirmed])});
  svc.stop(); l.close();
});

/* BK5: a global outage of 3 days; the wall clock goes back two hours right before the history returns; loss on return. */
await safe("BK5",async()=>{
  const pA="a.md", pB="b.md", base="Ouverture.\nClôture.\n", full="Ouverture.\nAutorisation du lot.\nClôture.\n", lost="Ouverture.\nRefus du lot.\nClôture.\n";
  const d=sub("BK5"), v=path.join(d,"vault"); writeFileSync(path.join(v,pA),full); writeFileSync(path.join(v,pB),full);
  let t=T+30000, down=false, headA=full; const l=new SyncReconcilerLedger(":memory:");
  const svc=recon(l,async q=>{ if(down) throw Error("history unavailable");
    return {complete:true,versions:[ver(1,base),ver(2,full,S),...(q===pA&&headA!==full?[ver(4,headA,"desk",t)]:[])]}; },{vaultRoot:v,now:()=>t,extra:{minCheckIntervalMs:0}});
  svc.recordWrite(w(pA,"op-a",base,full)); svc.recordWrite(w(pB,"op-b",base,full));
  t=T+60000; await svc.tick(); t=T+120000; await svc.tick(); down=true;
  const back=3*24*60; let notified=null, off=0;
  for(let m=0;m<=back+600;m++){
    if(m===back-1) off=-2*60;
    t=T+140000+(m+off)*60000;
    if(m===back){ down=false; headA=lost; writeFileSync(path.join(v,pA),lost); }
    await svc.tick(); if(notified===null&&m>=back&&cited(l,"Autorisation du lot.")&&l.notice(pA)){ notified=m; break; } }
  out("BK5",{notifiedMinAfterReturn:notified===null?null:notified-back});
  svc.stop(); l.close();
});

rmSync(root,{recursive:true,force:true});
