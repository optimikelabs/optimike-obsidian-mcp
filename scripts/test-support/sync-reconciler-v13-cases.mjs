// Cases of the independent counter-check v13 of the Sync reconciler, kept as non-regression.
// G1/G2: the link's file deletion fails, or the link succeeds but reports EEXIST (NFS or SMB retransmission).
// X5c: another instance settles a create `conflict` right after the link. S1/S2: a slow legitimate write, a reader
// clock that goes back. W1: a server that stays off for 8 days sends its upload late. P2/P5: cost of failing checks.
// D1/D2: which evidence confirms an unconfirmed publication (the note on disk; never another device's version).
import {createHash} from "node:crypto";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import fsp from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import os from "node:os";
import path from "node:path";
await import("./isolated-state.mjs");

const T=Date.UTC(2026,11,1), S="mcp-test";
const sha=t=>createHash("sha256").update(t).digest("hex");
const A="Contrôle comptable intégral.\n", B0="Ancienne version.\n", HUMAN="La copie a été remplacée.\n";
const LINE="Contrôle comptable intégral.";
const root=mkdtempSync(path.join(os.tmpdir(),"optimike-reconciler-v13-cases-"));
process.env.OBSIDIAN_RUNTIME_MODE="headless-filesystem"; process.env.OBSIDIAN_VAULT=path.join(root,"vault");
process.env.OPTIMIKE_VAULT_TIMEZONE=Intl.DateTimeFormat().resolvedOptions().timeZone;
const {SyncReconcilerLedger}=await import("../../dist/services/syncReconciler/ledger.js");
const {SyncReconciler}=await import("../../dist/services/syncReconciler/reconciler.js");
const {ObsidianNoteReplaceJournal}=await import("../../dist/services/operations/obsidianNoteReplaceJournal.js");
const {FilesystemNoteBackend}=await import("../../dist/services/operations/filesystemNoteBackend.js");
const {NoteCreateOperationAdapter}=await import("../../dist/services/operations/noteCreateOperationAdapter.js");

export const results=[];
const out=(id,r)=>results.push({id,...r});
const safe=async(id,fn)=>{try{await fn();}catch(e){out(id,{crash:String(e?.stack??e).slice(0,700)});}};
const simple=o=>o.flatMap(x=>x.findings.map(f=>[f.kind,f.reason??null,f.severity??"alert",f.missingLines]));
const ver=(uid,text,device="desk",ts=T+uid*30000)=>({uid,text,device,ts,sha256:sha(text),deleted:false});
const w=(p,op,b,a,extra={})=>({path:p,operationId:op,beforeText:b,afterText:a,beforeSha256:b===""?"absent":sha(b),afterSha256:sha(a),committedAtMs:T+30000,...extra});
const rowsOf=(l,p)=>l.writesFor(p).map(x=>!!x.unconfirmed);
const cited=(l,line)=>l.proposals({state:"open"}).some(x=>x.findings.some(f=>(f.severity??"alert")==="alert"&&f.missingLines.includes(line)));
function sub(id){const d=path.join(root,id);mkdirSync(path.join(d,"vault"),{recursive:true});return d;}
function recon(ledger,list,{now,pending,vaultRoot,extra={}}){
  return new SyncReconciler({vaultRoot,ledger,now,pending,serverDevices:[S],history:{list,close(){},state(){return {available:true};}},...extra});
}
function settings(v){
  const s=path.join(v,".obsidian","plugins","frontmatter-date-manager");mkdirSync(s,{recursive:true});
  writeFileSync(path.join(v,".obsidian","community-plugins.json"),JSON.stringify(["frontmatter-date-manager"]));
  writeFileSync(path.join(s,"data.json"),JSON.stringify({enableAutoUpdate:true,enableCreateTime:true,headerCreated:"created",headerUpdated:"updated",dateFormat:"yyyy-MM-dd'T'HH:mm:ss",filterRules:"*.md"}));
}

/* G1: a create published by link, then rm(temp) fails (antivirus). G2: the link succeeds but reports EEXIST. The
   process stays alive; a person overwrites the note at +60 s. */
for (const [id,fault] of [["G1","rm"],["G2","eexist"]]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="g.md"; settings(v);
  const c={t:Date.now()}; const j=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  const backend=new FilesystemNoteBackend(v,jdb,j,()=>c.t);
  const l=new SyncReconcilerLedger(":memory:");
  const versions=[];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>j.pendingPublications(),done:x=>j.clearPendingPublication(x)}});
  backend.setPublishedListener(x=>svc.recordWrite(x));
  const realRm=fsp.rm, realLink=fsp.link;
  if(fault==="rm") fsp.rm=async(f,o)=>{ if(String(f).endsWith(".tmp")&&!o?.force){ const e=new Error("EPERM: operation not permitted, unlink");e.code="EPERM";throw e;} return realRm(f,o); };
  if(fault==="eexist") fsp.link=async(a,b)=>{ await realLink(a,b); const e=new Error("EEXIST: file already exists, link");e.code="EEXIST";throw e; };
  syncBuiltinESMExports();
  let onDisk=null, planStatus=null;
  try {
    const ad=new NoteCreateOperationAdapter(backend,j);
    const seal=await ad.plan({path:p,content:A,idempotencyKey:"k-"+id});
    try{ await ad.apply(seal.planRef,"k-"+id); }catch{ /* reported by the receipt */ }
    planStatus=j.get(seal.operationId)?.status??null;
  } finally { fsp.rm=realRm; fsp.link=realLink; syncBuiltinESMExports(); }
  onDisk=existsSync(path.join(v,p))?readFileSync(path.join(v,p),"utf8"):null;
  if(onDisk===A) versions.push(ver(2,A,S,c.t+5000));
  const t0=c.t; let first=null;
  for(let s=0;s<=600;s+=10){ c.t=t0+s*1000;
    if(s===60){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",c.t)); }
    await svc.tick(); if(first===null&&s>=60&&l.notice(p)) first=s; }
  const checks=await svc.checkAll();
  out(id,{onDisk,planStatus,ledger:rowsOf(l,p),firstNoticeAfterLossAtS:first,cited:cited(l,LINE),findings:simple(checks)});
  svc.stop(); l.close(); j.close();
});

/* X5c: a create; right after the link, another instance settles the plan `conflict` before the confirmation. */
await safe("X5c",async()=>{
  const d=sub("X5c"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="x5.md"; settings(v);
  const c={t:Date.now()}; const j=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}), j2=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  const backend=new FilesystemNoteBackend(v,jdb,j,()=>c.t);
  const l=new SyncReconcilerLedger(":memory:");
  const versions=[];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>j.pendingPublications(),done:x=>j.clearPendingPublication(x)}});
  backend.setPublishedListener(x=>svc.recordWrite(x));
  const ad=new NoteCreateOperationAdapter(backend,j);
  const seal=await ad.plan({path:p,content:A,idempotencyKey:"k-x5c"});
  const confirm=j.confirmFilesystemPublication.bind(j);
  j.confirmFilesystemPublication=(op,attempt)=>{ j2.settleUnpublishedFilesystem(op,"conflict"); return confirm(op,attempt); };
  try{ await ad.apply(seal.planRef,"k-x5c"); }catch{ /* reported by the receipt */ }
  const onDisk=existsSync(path.join(v,p))?readFileSync(path.join(v,p),"utf8"):null;
  if(onDisk===A) versions.push(ver(2,A,S,c.t+2000));
  const t0=c.t; let first=null;
  for(let s=0;s<=300;s+=10){ c.t=t0+s*1000; if(s===60){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",c.t)); }
    await svc.tick(); if(first===null&&s>=60&&l.notice(p)) first=s; }
  const checks=await svc.checkAll();
  out("X5c",{onDisk,planStatus:j.get(seal.operationId)?.status,ledger:rowsOf(l,p),firstNoticeAfterLossAtS:first,cited:cited(l,LINE),findings:simple(checks)});
  svc.stop(); l.close(); j.close(); j2.close();
});

/* S1: a slow legitimate write, its owner alive: intent at 0, real publication at +180 s, a person's loss at +600 s.
   S4: the same slow write fails before the exchange at +180 s (nothing published). */
for (const [id,end] of [["S1","publish"],["S4","fail"]]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="s.md";
  const c={t:Date.now()}; const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  writeFileSync(path.join(v,p),B0);
  jA.recordPublicationIntent({...w(p,"op-"+id,B0,A),committedAtMs:c.t});
  const l=new SyncReconcilerLedger(":memory:");
  const versions=[ver(1,B0,"desk",c.t-60000)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>jA.pendingPublications(),done:x=>jA.clearPendingPublication(x)}});
  const t0=c.t; let firstNotice=null, firstLedger=null;
  for(let s=0;s<=900;s+=10){ c.t=t0+s*1000; jA.renewExecutionLease();
    if(s===180){ if(end==="publish"){ writeFileSync(path.join(v,p),A); jA.markPublicationPublished("op-"+id); versions.push(ver(2,A,S,c.t+3000)); }
                 else jA.clearPendingPublication("op-"+id); }
    if(s===600&&end==="publish"){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",c.t)); }
    await svc.tick();
    if(firstLedger===null&&l.writesFor(p).length) firstLedger=s;
    if(firstNotice===null&&l.notice(p)) firstNotice=s; }
  out(id,{firstLedgerAtS:firstLedger,firstNoticeAtS:firstNotice,ledger:rowsOf(l,p),cited:cited(l,LINE)});
  svc.stop(); l.close(); jA.close();
});

/* S2: the reader's wall clock goes back an hour while the intent is in flight (owner alive and stuck); the in-flight
   delay is measured on a monotonic clock. The loss happens at +300 s. */
await safe("S2",async()=>{
  const d=sub("S2"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="s.md";
  const c={t:Date.now(),mono:0}; const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t,monotonicNow:()=>c.mono});
  jA.recordPublicationIntent({...w(p,"op-s2","",A),committedAtMs:c.t}); writeFileSync(path.join(v,p),A);
  const l=new SyncReconcilerLedger(":memory:");
  const versions=[ver(2,A,S,c.t+3000)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>jA.pendingPublications(),done:x=>jA.clearPendingPublication(x)}});
  const t0=c.t; let firstNotice=null;
  for(let s=0;s<=2*3600;s+=10){ c.t=t0+s*1000-(s>=60?3_600_000:0); c.mono=s*1000; jA.renewExecutionLease();
    if(s===300){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",c.t)); }
    await svc.tick(); if(firstNotice===null&&l.notice(p)){ firstNotice=s; break; } }
  out("S2",{lossAtS:300,firstNoticeAtS:firstNotice});
  svc.stop(); l.close(); jA.close();
});

/* W1: a confirmed write at T; the server (and its Sync client) stays off 8 days; at restart Sync sends the server's
   version, and a person overwrites it an hour later. The window runs from that upload. */
await safe("W1",async()=>{
  const d=sub("W1"), v=path.join(d,"vault"), p="w.md"; writeFileSync(path.join(v,p),A);
  let t=T+30000; const l=new SyncReconcilerLedger(":memory:");
  const versions=[ver(1,B0,"desk",T)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>t});
  svc.recordWrite(w(p,"op-w1",B0,A));
  const boot=T+8*24*3_600_000; versions.push(ver(2,A,S,boot+2000));
  t=boot+2000; await svc.tick(); t=boot+4000; await svc.tick();
  const watchedAfterBoot=svc.watched().length;
  t=boot+3_600_000; writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",t));
  for(let k=0;k<60;k++){ t+=60000; await svc.tick(); }
  const until=svc.watched()[0]?.untilMs??null;
  out("W1",{watchedAfterBoot,cited:cited(l,LINE),notice:!!l.notice(p),untilAfterUploadH:until===null?null:Math.round((until-(boot+2000))/3_600_000)});
  svc.stop(); l.close();
});

/* P2: one path whose history always fails, another checked with success every minute. P5: a note changed on disk
   during an outage of the history, the reconciler polling every 2 s. */
await safe("P2",async()=>{
  const d=sub("P2"), v=path.join(d,"vault"); writeFileSync(path.join(v,"a.md"),A); writeFileSync(path.join(v,"b.md"),"x\n");
  let t=T+30000; const calls={a:0,b:0}; let bv=1;
  const l=new SyncReconcilerLedger(":memory:");
  const svc=recon(l,async q=>{ if(q==="a.md"){calls.a++; throw Error("history too large");} calls.b++; return {complete:true,versions:[ver(bv,"x"+bv+"\n",S)]}; },
    {vaultRoot:v,now:()=>t,extra:{minCheckIntervalMs:0}});
  svc.recordWrite(w("a.md","op-a","",A));
  let lastTwoHours=0;
  for(let m=0;m<=180;m++){ t=T+30000+m*60000;
    if(m%2===0){ bv++; writeFileSync(path.join(v,"b.md"),"x"+bv+"\n"); svc.recordWrite({...w("b.md","op-b"+bv,"x"+(bv-1)+"\n","x"+bv+"\n"),committedAtMs:t}); }
    const before=calls.a; await svc.tick(); if(m>60) lastTwoHours+=calls.a-before; }
  out("P2",{callsA:calls.a,callsALastTwoHours:lastTwoHours,callsB:calls.b});
  svc.stop(); l.close();
});
await safe("P5",async()=>{
  const p="z.md", full="Ouverture.\nAutorisation du lot.\nClôture.\n";
  const d=sub("P5"), v=path.join(d,"vault"); writeFileSync(path.join(v,p),full);
  let t=T+30000, down=false, calls=0;
  const l=new SyncReconcilerLedger(":memory:");
  const svc=recon(l,async()=>{calls++; if(down)throw Error("history unavailable");return {complete:true,versions:[ver(2,full,S)]};},{vaultRoot:v,now:()=>t});
  svc.recordWrite(w(p,"op-p5","",full));
  t=T+60000; await svc.tick(); t=T+120000; await svc.tick();
  down=true; writeFileSync(path.join(v,p),full+"Ajout local pendant la panne.\n"); const c0=calls;
  for(let s=0;s<3600;s+=2){ t=T+130000+s*1000; await svc.tick(); }
  out("P5",{callsInOneHour:calls-c0});
  svc.stop(); l.close();
});

/* D1: an intent whose owner stopped; the note on disk holds its exact bytes, Sync has not uploaded them yet: the
   publication is proven by the disk. A person then overwrites it. D2: the same intent, the note overwritten, and only
   another device's version holds the server's bytes: that is no proof, the write stays unconfirmed. */
for (const id of ["D1","D2"]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="d.md";
  const c={t:Date.now()};
  const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  jA.recordPublicationIntent({...w(p,"op-"+id,B0,A),committedAtMs:c.t});
  jA.close(); // the owner stops: its lease row is removed
  writeFileSync(path.join(v,p),id==="D1"?A:HUMAN);
  const jB=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  const l=new SyncReconcilerLedger(":memory:");
  const versions=[ver(1,B0,"desk",c.t-60000),...(id==="D2"?[ver(3,A,"desk",c.t+2000),ver(4,HUMAN,"desk",c.t+4000)]:[])];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>jB.pendingPublications(),done:x=>jB.clearPendingPublication(x)}});
  await svc.checkAll();
  const afterFirst=rowsOf(l,p);
  if(id==="D1"){ c.t+=60000; writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",c.t)); }
  const checks=await svc.checkAll();
  out(id,{afterFirst,ledger:rowsOf(l,p),cited:cited(l,LINE),notice:!!l.notice(p),findings:simple(checks)});
  svc.stop(); l.close(); jB.close();
});

/* S5: an intent in flight (owner alive) is watched silently from +120 s; the note is overwritten at +190 s with no
   upload of the server's bytes; the owner stops at +200 s: the intent is no longer in flight and its loss notifies. */
await safe("S5",async()=>{
  const d=sub("S5"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="s5.md";
  const c={t:Date.now()}; const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}), jB=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  writeFileSync(path.join(v,p),B0);
  jA.recordPublicationIntent({...w(p,"op-s5",B0,A),committedAtMs:c.t});
  const l=new SyncReconcilerLedger(":memory:");
  const versions=[ver(1,B0,"desk",c.t-60000)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>jB.pendingPublications(),done:x=>jB.clearPendingPublication(x)}});
  const t0=c.t; let firstNotice=null, inFlightAt150=null, alive=true;
  for(let s=0;s<=400;s+=10){ c.t=t0+s*1000;
    if(alive) jA.renewExecutionLease();
    if(s===190){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",c.t)); }
    if(s===200){ jA.close(); alive=false; }
    await svc.tick();
    if(s===150) inFlightAt150=l.writesFor(p).map(x=>!!x.inFlight);
    if(firstNotice===null&&l.notice(p)) firstNotice=s; }
  out("S5",{inFlightAt150,firstNoticeAtS:firstNotice,ledger:rowsOf(l,p),cited:cited(l,LINE)});
  svc.stop(); l.close(); jB.close();
});

/* D3: two writes of the note leave the same bytes; only the first one's upload is in Sync. That upload cannot prove the
   second, unconfirmed write: it stays unconfirmed. */
await safe("D3",async()=>{
  const d=sub("D3"), v=path.join(d,"vault"), p="d3.md", C="Version intermédiaire.\n";
  let t=T+130000; const l=new SyncReconcilerLedger(":memory:");
  writeFileSync(path.join(v,p),HUMAN);
  const versions=[ver(1,B0,"desk",T),ver(2,A,S,T+60000),ver(3,C,"desk",T+75000),ver(5,HUMAN,"desk",T+120000)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>t});
  svc.recordWrite(w(p,"op-d3a",B0,A));
  svc.recordWrite({...w(p,"op-d3b",C,A),committedAtMs:T+90000,unconfirmed:true});
  await svc.checkAll();
  out("D3",{ledger:rowsOf(l,p),cited:cited(l,LINE)});
  svc.stop(); l.close();
});

/* D4: an intent whose owner stopped is inscribed unconfirmed (the note already rewritten, no upload in Sync); the
   governed journal confirms it later (the recovery's verified commit). That late confirmation alone confirms the write. */
await safe("D4",async()=>{
  const d=sub("D4"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="d4.md";
  const c={t:Date.now()};
  const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  jA.recordPublicationIntent({...w(p,"op-d4",B0,A),committedAtMs:c.t});
  jA.close();
  writeFileSync(path.join(v,p),HUMAN);
  const jB=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  const l=new SyncReconcilerLedger(":memory:");
  const versions=[ver(1,B0,"desk",c.t-60000),ver(4,HUMAN,"desk",c.t+4000)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>jB.pendingPublications(),done:x=>jB.clearPendingPublication(x)}});
  await svc.checkAll();
  const before=rowsOf(l,p);
  jB.markPublicationPublished("op-d4");
  c.t+=120000; await svc.checkAll();
  out("D4",{before,ledger:rowsOf(l,p),cited:cited(l,LINE)});
  svc.stop(); l.close(); jB.close();
});

rmSync(root,{recursive:true,force:true});
