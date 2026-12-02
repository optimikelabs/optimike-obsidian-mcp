// Cases of the independent counter-check v15 of the Sync reconciler, kept as non-regression.
// OR2/OR3: the order of versions never confirms a write whose bytes another write also left (a tool of the server's
// device may have restored them): the earlier write's lines stay cited. DF: a wall clock jump never ends a surveillance
// sooner (forward then back; forward while the server is stopped). AB1/AB3: the abandonment after 30 days without an
// upload is never skipped. K2: a write of old bytes waits for its own upload. IFR: a reader that restarts every 20
// minutes still judges another live process's intent at 30 minutes.
import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
await import("./isolated-state.mjs");

const T=Date.UTC(2026,11,1), S="mcp-test", DAY=24*3_600_000;
const sha=t=>createHash("sha256").update(t).digest("hex");
const A="Contrôle comptable intégral.\n", B0="Ancienne version.\n", HUMAN="La copie a été remplacée.\n", Bt="Version intermédiaire.\n";
const LINE="Contrôle comptable intégral.", LINE_B="Version intermédiaire.";
const root=mkdtempSync(path.join(os.tmpdir(),"optimike-reconciler-v15-cases-"));
process.env.OBSIDIAN_RUNTIME_MODE="headless-filesystem"; process.env.OBSIDIAN_VAULT=path.join(root,"vault");
process.env.OPTIMIKE_VAULT_TIMEZONE=Intl.DateTimeFormat().resolvedOptions().timeZone;
const {SyncReconcilerLedger}=await import("../../dist/services/syncReconciler/ledger.js");
const {SyncReconciler}=await import("../../dist/services/syncReconciler/reconciler.js");
const {ObsidianNoteReplaceJournal}=await import("../../dist/services/operations/obsidianNoteReplaceJournal.js");

export const results=[];
const out=(id,r)=>results.push({id,...r});
const safe=async(id,fn)=>{try{await fn();}catch(e){out(id,{crash:String(e?.stack??e).slice(0,700)});}};
const ver=(uid,text,device="desk",ts=T+uid*30000)=>({uid,text,device,ts,sha256:sha(text),deleted:false});
const w=(p,op,b,a,extra={})=>({path:p,operationId:op,beforeText:b,afterText:a,beforeSha256:b===""?"absent":sha(b),afterSha256:sha(a),committedAtMs:T+30000,...extra});
const cited=(l,line)=>l.proposals({state:"open"}).some(x=>x.findings.some(f=>f.missingLines.includes(line)));
const notifiedFor=(l,line,after)=>{const n=l.notifiedProposals(); const ps=l.proposals({}).filter(x=>n.has(x.id)&&x.createdAtMs>=after&&x.findings.some(f=>f.missingLines.includes(line))); return ps.length?Math.min(...ps.map(x=>x.createdAtMs)):null;};
const abandoned=l=>{const n=l.notifiedProposals(); return l.proposals({}).filter(x=>x.findings.some(f=>f.reason==="watch_abandoned_without_upload"&&f.missingLines.includes(LINE))).map(x=>({at:x.createdAtMs,notified:n.has(x.id)}));};
function sub(id){const d=path.join(root,id);mkdirSync(path.join(d,"vault"),{recursive:true});return d;}
function recon(ledger,list,{now,pending,vaultRoot,extra={}}){
  return new SyncReconciler({vaultRoot,ledger,now,pending,serverDevices:[S],history:{list,close(){},state(){return {available:true};}},...extra});
}

/* OR2: op1 wrote A, op2 wrote Bt (both uploaded); op3 (Bt -> A) stopped before the exchange: the note kept Bt. A tool of
   the server's device then puts A back (a server upload of A after Bt's); a person overwrites. OR3: op3 was published,
   but Sync shows Bt uploaded again after op3's upload of A. In both, op3 stays unconfirmed and op2's line is cited. */
for (const [id,disk,extra] of [["OR2",Bt,t=>[ver(5,A,S,t+60000)]],["OR3",Bt,t=>[ver(5,A,S,t+5000),ver(6,Bt,S,t+6000)]]]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="o.md";
  const c={t:Date.now()}; const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}), jB=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}); jA.renewExecutionLease(); const t0=c.t;
  const l=new SyncReconcilerLedger(":memory:");
  const versions=[ver(1,B0,"desk",t0-7200000),ver(2,A,S,t0-7100000),ver(3,Bt,S,t0-3500000),...extra(t0)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>jB.pendingPublications(),done:x=>jB.clearPendingPublication(x)}});
  svc.recordWrite({...w(p,"op1",B0,A),committedAtMs:t0-7110000}); svc.recordWrite({...w(p,"op2",A,Bt),committedAtMs:t0-3510000});
  writeFileSync(path.join(v,p),Bt); jA.recordPublicationIntent({...w(p,"op3",Bt,A),committedAtMs:t0}); writeFileSync(path.join(v,p),disk);
  l.recordNotice(p,t0-3_600_000,"prior-notification");
  for(let s=0;s<=3600;s+=30){ c.t=t0+s*1000;
    if(s===600){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(9,HUMAN,"desk",c.t)); }
    await svc.tick(); }
  out(id,{lineBcited:cited(l,LINE_B),rows:l.writesFor(p).map(x=>[x.operationId,!!x.unconfirmed])});
  svc.stop(); l.close(); jA.close(); jB.close();
});

/* DF: a write uploaded normally; the wall clock jumps 8 days ahead for 5 minutes, then comes back; a person overwrites
   an hour later. DF2: the clock jumps 8 days ahead while the server is stopped; the server restarts (ledger kept),
   the clock is corrected an hour later, then a person overwrites. */
for (const id of ["DF","DF2"]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), p="df.md"; writeFileSync(path.join(v,p),A);
  const t0=T+30000; let t=t0; const l=new SyncReconcilerLedger(path.join(d,"r.sqlite")); const versions=[ver(1,B0,"desk",T),ver(2,A,S,t0+5000)];
  const list=async q=>({complete:true,versions:q===p?versions:[]});
  let svc=recon(l,list,{vaultRoot:v,now:()=>t});
  svc.recordWrite(w(p,"op-"+id,B0,A));
  for(let s=60;s<=3600;s+=60){ t=t0+s*1000; await svc.tick(); }
  if(id==="DF2"){ svc.stop(); svc=recon(l,list,{vaultRoot:v,now:()=>t}); }
  for(let s=0;s<5;s++){ t=t0+3600000+8*DAY+s*60000; await svc.tick(); }
  const watchedDuringJump=svc.watched().length;
  t=t0+3600000+6*60000; await svc.tick(); const watchedAfter=svc.watched().length;
  t=t0+2*3600000; writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",t));
  for(let k=0;k<240;k++){ t+=60000; await svc.tick(); }
  const nl=notifiedFor(l,LINE,t0+2*3600000);
  out(id,{watchedDuringJump,watchedAfter,lossNoticeMinAfter:nl===null?null:Math.round((nl-t0-2*3600000)/60000)});
  svc.stop(); l.close();
});

/* AB1: a write never uploaded; the server is stopped from day 29.5 to day 31, then runs (hourly passes) with still no
   upload: the abandonment comes later (the stop is not counted) but always comes, notified. AB3: a check due ten
   seconds before the 30-day bound, the pass arriving 50 s after it: the abandonment is caught up at the next pass. */
for (const id of ["AB1","AB3"]) await safe(id,async()=>{
  const d=sub(id), v=path.join(d,"vault"), p="ab.md"; writeFileSync(path.join(v,p),A);
  const t0=T+30000; let t=t0; const l=new SyncReconcilerLedger(":memory:"); const versions=[ver(1,B0,"desk",T)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>t});
  svc.recordWrite(w(p,"op-"+id,B0,A)); const until=t0+30*DAY;
  const tickAt=async x=>{ t=x; await svc.tick(); };
  if(id==="AB1"){ for(let x=t0+60000;x<=t0+29.5*DAY;x+=3_600_000) await tickAt(x); for(let x=t0+31*DAY;x<=t0+34*DAY;x+=3_600_000) await tickAt(x); }
  if(id==="AB3"){ for(let x=t0+60000;x<=until-7*3_600_000;x+=3_600_000) await tickAt(x);
    const row=svc.watched()[0]; l.updateWatch({...row,nextCheckMs:until-10000});
    await tickAt(until-6*3_600_000); await tickAt(until-20000); await tickAt(until+50000);
    for(let x=until+50000+60000;x<=t0+31*DAY;x+=3_600_000) await tickAt(x); }
  const ab=abandoned(l);
  out(id,{watchedEnd:svc.watched().length,abandonments:ab.length,notified:ab.every(x=>x.notified),abandonDay:ab.length?+((ab[0].at-t0)/DAY).toFixed(2):null});
  svc.stop(); l.close();
});

/* K2: op1 B0 -> A and op2 A -> Bt uploaded; op3 Bt -> A confirmed while the server's Sync is stopped 8 days; then Sync
   uploads A and a person overwrites an hour later. op3 waits for its own upload (A's earlier upload is not op3's). */
await safe("K2",async()=>{
  const d=sub("K2"), v=path.join(d,"vault"), p="k2.md"; const t0=T+30000; let t=t0;
  const l=new SyncReconcilerLedger(":memory:"); const versions=[ver(1,B0,"desk",t0-7200000),ver(2,A,S,t0-7100000),ver(3,Bt,S,t0-3500000)];
  const svc=recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>t});
  svc.recordWrite({...w(p,"op1",B0,A),committedAtMs:t0-7110000}); svc.recordWrite({...w(p,"op2",A,Bt),committedAtMs:t0-3510000});
  svc.recordWrite({...w(p,"op3",Bt,A),committedAtMs:t0}); writeFileSync(path.join(v,p),A);
  const up=t0+8*DAY; while(t<up){ t+=3_600_000; await svc.tick(); }
  const watchedBeforeUpload=svc.watched().length;
  versions.push(ver(5,A,S,t)); for(let k=0;k<10;k++){ t+=60000; await svc.tick(); }
  t=up+3_600_000; writeFileSync(path.join(v,p),HUMAN); versions.push(ver(6,HUMAN,"desk",t));
  for(let k=0;k<120;k++){ t+=60000; await svc.tick(); }
  const nl=notifiedFor(l,LINE,up+3_600_000);
  out("K2",{watchedBeforeUpload,lossNoticeMinAfter:nl===null?null:Math.round((nl-up-3_600_000)/60000)});
  svc.stop(); l.close();
});

/* IFR: another live process keeps an intent in flight (Sync offline, loss at +60 s); the reader process restarts every
   20 minutes (its ledger kept). The first sight kept in the shared journal still brings the judgement at 30 minutes. */
await safe("IFR",async()=>{
  const d=sub("IFR"), v=path.join(d,"vault"), jdb=path.join(d,"g.sqlite"), p="r.md";
  const c={t:Date.now()}; const jA=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}); jA.renewExecutionLease(); writeFileSync(path.join(v,p),B0); const t0=c.t;
  jA.recordPublicationIntent({...w(p,"op-ifr",B0,A),committedAtMs:t0}); writeFileSync(path.join(v,p),A);
  const l=new SyncReconcilerLedger(path.join(d,"r.sqlite")); const versions=[ver(1,B0,"desk",t0-60000)];
  let jB=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t});
  const mk=jj=>recon(l,async q=>({complete:true,versions:q===p?versions:[]}),{vaultRoot:v,now:()=>c.t,pending:{list:()=>jj.pendingPublications(),done:x=>jj.clearPendingPublication(x)}});
  let svc=mk(jB); let firstNotice=null;
  for(let s=0;s<=6*3600;s+=60){ c.t=t0+s*1000; jA.renewExecutionLease();
    if(s>0&&s%1200===0){ svc.stop(); jB.close(); jB=new ObsidianNoteReplaceJournal(jdb,{now:()=>c.t}); svc=mk(jB); }
    if(s===60){ writeFileSync(path.join(v,p),HUMAN); versions.push(ver(4,HUMAN,"desk",c.t)); }
    jB.renewExecutionLease(); await svc.tick(); if(firstNotice===null&&cited(l,LINE)&&l.notice(p)){ firstNotice=s; break; } }
  out("IFR",{firstNoticeAtS:firstNotice});
  svc.stop(); l.close(); jA.close(); jB.close();
});

rmSync(root,{recursive:true,force:true});
