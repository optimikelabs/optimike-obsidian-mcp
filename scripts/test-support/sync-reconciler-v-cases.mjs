// Cases V01-V32 and B01-B19 of the independent counter-check v8 of the Sync reconciler, kept as non-regression.
// V: losses, crashes between publication and inscription (a child process stops at each point), order, episodes.
// B: notes a person or a formatter retouched without losing anything (noise), with two true losses as witnesses.
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import path from "node:path";
import os from "node:os";
import {fileURLToPath} from "node:url";
import {parse} from "yaml";
await import("./isolated-state.mjs");

const T=Date.UTC(2026,10,30,10);
const stamp=(i)=>T+i*30_000;
const S="mcp-server", H="desktop", P="note.md";
const crashing=process.argv[2]?.startsWith("--crash");
const dir=crashing ? process.argv[3] : mkdtempSync(path.join(os.tmpdir(),"optimike-reconciler-v-cases-"));
process.env.OBSIDIAN_RUNTIME_MODE="headless-filesystem";
process.env.OBSIDIAN_VAULT=dir;
process.env.OPTIMIKE_VAULT_TIMEZONE=Intl.DateTimeFormat().resolvedOptions().timeZone;
const {SyncReconcilerLedger,LEDGER_TEXT_LIMIT}=await import("../../dist/services/syncReconciler/ledger.js");
const {SyncReconciler}=await import("../../dist/services/syncReconciler/reconciler.js");
const {ObsidianNoteReplaceJournal}=await import("../../dist/services/operations/obsidianNoteReplaceJournal.js");
const {FilesystemNoteBackend}=await import("../../dist/services/operations/filesystemNoteBackend.js");
const {NoteCreateOperationAdapter}=await import("../../dist/services/operations/noteCreateOperationAdapter.js");

const B="## Compte rendu\n\nRéunion du lundi.\n";
const L="Valider le devis avant jeudi.";
const A=B+L+"\n";
const sha=t=>t===null?null:createHash("sha256").update(t).digest("hex");
const write=(beforeText,afterText,operationId="w1",t=1)=>({path:P,operationId,beforeText,afterText,beforeSha256:sha(beforeText)??"absent",afterSha256:sha(afterText),committedAtMs:stamp(t)});
const ver=(uid,text,device=H,extra={})=>({uid,text,device,ts:stamp(uid),sha256:sha(text),deleted:false,...extra});
const tomb=(uid,relatedpath)=>ver(uid,null,H,{deleted:true,relatedpath});
const fm=(x,body=B)=>"---\n"+x+"---\n"+body;
const dump=(p,t)=>{const a=path.join(dir,p);mkdirSync(path.dirname(a),{recursive:true});writeFileSync(a,t);};
const findings=(fs)=>fs.map(f=>({kind:f.kind,reason:f.reason??null,severity:f.severity??"alert",certainty:f.certainty,op:f.operationId??null,lines:f.missingLines.map(s=>s.length>400?{length:s.length,sha:sha(s)}:s)}));
const all=[];
const record=(id,description,data)=>all.push({id,description,...data});
const fixture=(id,{history={},db,now=stamp(30),...options}={})=>{
  const root=path.join(dir,id);
  mkdirSync(root,{recursive:true});
  const ledger=new SyncReconcilerLedger(db??":memory:");
  const pulls=[];
  const svc=new SyncReconciler({vaultRoot:root,ledger,history:{list:async p=>{pulls.push(p);return Array.isArray(history[p]) ? {versions:history[p],complete:true} : history[p]??{versions:[],complete:true}},state:()=>({state:"ready"}),close(){}},serverDevices:[S],now:()=>now,...options});
  return {root,ledger,svc,pulls,advance(ms){now+=ms;},put(p,t){dump(path.join(id,p),t)},async check(){
    const checks=await svc.checkAll();
    const proposal=svc.proposals().find(p=>p.path===P);
    const notice=ledger.notice(P);
    return {checked:checks.length,headUid:checks[0]?.headUid??null,findings:findings(checks.flatMap(c=>c.findings)),
      proposal:proposal?.status??null,notice:!!notice,noticeIsCurrent:!!notice&&notice.proposalId===proposal?.id,
      proven:[...ledger.provenNotified(P)].map(s=>s.length>400 ? {length:s.length,sha:sha(s)}:s),repair:proposal?.text?.slice(0,600)??null,
      operation:ledger.operation("w1")?.state??null};
  }, close(){svc.stop();ledger.close();}};
};
function dates(f) {
  f.put(".obsidian/plugins/frontmatter-date-manager/data.json",JSON.stringify({headerCreated:"création",headerUpdated:"modification"}));
}
async function basic(id,description,b,a,h,opts={}){
  const f=fixture(id,{history:opts.synced?{[P]:[ver(1,b),ver(2,a,S),ver(3,h)]}:opts.history,...opts.options});
  try { if(opts.managed) dates(f); if(h!==null) f.put(P,h); for(const w of opts.writes??[write(b,a)])f.svc.recordWrite(w);
    const r=await f.check();
    record(id,description,{...r,...opts.evidence});
  } finally {f.close()}
}

if(process.argv[2]?.startsWith("--crash")){
  const file=path.join(dir,"governed.sqlite");
  // The interrupted-plan sweep is due at every read, so also inside the publication confirmation: it must not open a
  // nested transaction there (a slower runner made it due there about once in 30 runs).
  const journal=new ObsidianNoteReplaceJournal(file,{executionSweepIntervalMs:0});
  const phase=process.argv[2];
  const vault=path.join(dir,"vault"); mkdirSync(vault); process.env.OBSIDIAN_VAULT=vault;
  mkdirSync(path.join(vault,".obsidian/plugins/frontmatter-date-manager"),{recursive:true});
  writeFileSync(path.join(vault,".obsidian/community-plugins.json"),JSON.stringify(["frontmatter-date-manager"]));
  writeFileSync(path.join(vault,".obsidian/plugins/frontmatter-date-manager/data.json"),JSON.stringify({
    enableAutoUpdate:true,enableCreateTime:true,headerCreated:"created",headerUpdated:"updated",
    dateFormat:"yyyy-MM-dd'T'HH:mm:ss",filterRules:P
  }));
  if(phase==="--crash-before-write"){
    const intent=journal.recordPublicationIntent.bind(journal);
    journal.recordPublicationIntent=(...args)=>{const rank=intent(...args);process.exit(77);return rank;};
  }
  const backend=new FilesystemNoteBackend(vault,file,journal,()=>stamp(1),
    phase==="--crash-before-postflight"?()=>process.exit(77):undefined);
  if(phase==="--crash-after-postflight"){
    const verify=backend.verifyPublicationAndSettleRestore.bind(backend);
    backend.verifyPublicationAndSettleRestore=async (...args)=>{const ok=await verify(...args);if(ok)process.exit(77);return ok;};
  }
  backend.setPublishedListener(()=>{throw Error("La publication devait être interrompue avant le listener");});
  const adapter=new NoteCreateOperationAdapter(backend,journal);
  const plan=await adapter.plan({path:P,idempotencyKey:"restart",content:A});
  writeFileSync(path.join(dir,"plan.json"),JSON.stringify(plan));
  await adapter.apply(plan.planRef,"restart");
  process.exit(78);
}

const fence="~~~text\nalpha\nomega\n~~~\n";
await basic("V01","Ligne vide ajoutée dans un bloc de code puis supprimée",B+fence,B+fence.replace("alpha\n","alpha\n\n"),B+fence);
await basic("V02","Saut final ajouté seul puis perdu",B.trimEnd(),B,B.trimEnd());
await basic("V03","BOM ajouté seul puis perdu","\u00C9quipe\n","\uFEFF\u00C9quipe\n","\u00C9quipe\n");
await basic("V04","CRLF ajouté sur une ligne au sein d’une note mixte puis rétabli en LF",B,A.replace(L+"\n",L+"\r\n"),A);
await basic("V05","Variation selector U+FE0F retiré (représentation emoji)", B,B+"État : ☑️\n",B+"État : ☑\n");
await basic("V06","Remplacement NFD → NFC après ajout de la forme NFD",B,B+"Équipe e\u0301ditoriale\n",B+"Équipe éditoriale\n");
await basic("V07","Une seule ligne de 1 Mio, éditée à son dernier caractère",B,B+"é".repeat(512*1024)+"!\n",B+"é".repeat(512*1024)+"?\n");
await basic("V08","Ligne serveur de fin sans saut final, perdue",B,B+L,B);
await basic("V09","Date gérée dont seul le commentaire ajouté par le serveur disparaît",fm("modification: 2026-11-30\n"),fm("modification: 2026-11-30 # Date du lot retenu par le comité\n"),fm("modification: 2026-11-30\n"),{managed:true});
{
  const header="rayons:\n  - type: commande\n    id: froid\n    contenu: ancien\n  - type: commande\n    id: sec\n    contenu: autre\n";
  const a=fm(header.replace("contenu: ancien","contenu: rappel serveur"));
  const h=fm(header.replace("contenu: autre","contenu: rappel serveur"));
  await basic("V10","Même premier champ dans deux objets YAML, perte du contenu de froid et apparition dans sec",fm(header),a,h,
    {evidence:{values:[parse(a.split("---\n")[1]).rayons,parse(h.split("---\n")[1]).rayons]}});
}
{
  const z="  - prioritaire";
  const b=fm("tags:\n  - manuel\naliases:\n"+z+"\n");
  const a=b.replace("  - manuel\n","  - manuel\n"+z+"\n");
  const h=b.replace("  - manuel\n","  - révisé\n");
  await basic("V11","Même texte brut déjà présent sous aliases, occurrence serveur perdue sous tags",b,a,h);
}
{
  const z="Lot validé.\n", h=B+z+z, w1=h+z+z, w2=h+"Annexe A.\n", w3=B+"Annexe A.\nAnnexe B.\n";
  await basic("V12","Deux occurrences serveur et deux humaines, 4 → 2 → 0 entre trois écritures sans retraits serveur",h,w1,w3,
    {writes:[write(h,w1),write(h,w2,"w2",2),write(B+"Annexe A.\n",w3,"w3",3)]});
}
{
  const baseline=fm("reference: &r cahier\n");
  const a=fm("reference: &r cahier\nchoix:\n  - !urgent cahier\n");
  await basic("V13","Balise YAML inconnue sur un élément de liste scalaire stable",baseline,a,a);
  const a2=fm("reference: &r cahier\nchoix: !urgent cahier\n");
  await basic("V14","Témoin YAML inconnu sur scalaire de mapping",baseline,a2,a2);
  await basic("V15","État final YAML non analysable, lignes serveur inchangées",baseline,fm("aide:\n  - relire\n"),fm("aide:\n  - relire\nmalforme: [\n"));
}
{
  // 8 MiB + 1 in the base only: the 8 MiB result is kept and still contains a short added line.
  const before="a".repeat(LEDGER_TEXT_LIMIT-1)+"\n\n";
  const added="\n"+L+"\n";
  const after="a".repeat(LEDGER_TEXT_LIMIT-Buffer.byteLength(added))+added;
  await basic("V16","Limite 8 Mio : base 8 Mio + 1, résultat exactement 8 Mio, nouvel ajout écrasé",before,after,B,
    {evidence:{sizes:[Buffer.byteLength(before),Buffer.byteLength(after)]}});
}
for(const hops of [8,9]){
  const history={[P]:[ver(1,B),ver(2,A,S),tomb(3,"move-1.md")]};
  for(let i=1;i<hops;i++)history["move-"+i+".md"]=[tomb(3+i,"move-"+(i+1)+".md")];
  history["move-"+hops+".md"]=[ver(3+hops,B)];
  const f=fixture("V"+(hops+9),{history});
  f.svc.recordWrite(write(B,A));
  record("V"+(hops+9),hops+" renommages, seule la destination a perdu la ligne",{...await f.check(),pulls:f.pulls});
  f.close();
}
{
  const history={[P]:[ver(1,B),ver(2,A,S),tomb(3,"archive.md")],"archive.md":{versions:[ver(4,A)],complete:false}};
  const f=fixture("V19",{history});
  f.put("archive.md",B);f.svc.recordWrite(write(B,A));
  record("V19","Historique de destination déclaré incomplet. Seule version retournée ancienne et intacte, fichier de destination sans la ligne",await f.check());
  f.close();
}
{
  const f=fixture("V20",{history:{[P]:[ver(1,B),ver(2,A,S),ver(3,null,H,{sha256:sha(B)})]}});
  f.svc.recordWrite(write(B,A));f.put(P,B);
  record("V20","Tête non supprimée mais sans corps, copie locale sans la ligne",await f.check());f.close();
}
{
  const f=fixture("V21",{history:{[P]:[ver(1,B)]}});
  f.svc.recordWrite(write(B,A,"w1",1)); f.put(P,B);
  // Never read the note through the backend. Run the normal timer once after restart-like downtime.
  await f.svc.tick();
  record("V21","Aucune relecture utilisateur, tick autonome après l’écrasement",{proposal:f.svc.proposals()[0]?.status??null,
    findings:findings(f.svc.proposals()[0]?.findings??[]),notice:!!f.ledger.notice(P)});
  f.close();
}
for(const [id,phase] of [["V22","--crash-after-postflight"],["V23","--crash-before-postflight"],["V23b","--crash-before-write"]]){
  const root=path.join(dir,id);mkdirSync(root);
  const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),phase,root],{encoding:"utf8",timeout:60000});
  if(child.status!==77)throw Error(JSON.stringify({phase,status:child.status,error:child.error?.message,stderr:child.stderr}));
  // The restart comes after the stopped process's lease expired (30 s): before, its intent may still be in flight.
  const journal=new ObsidianNoteReplaceJournal(path.join(root,"governed.sqlite"),{now:()=>Date.now()+120_000});
  let published=false;
  try { published=readFileSync(path.join(root,"vault",P),"utf8").includes(L); } catch { /* never written */ }
  const pendingCount=journal.pendingPublications().length;
  const operationId=JSON.parse(readFileSync(path.join(root,"plan.json"),"utf8")).operationId;
  const governedStatus=journal.get(operationId)?.status;
  writeFileSync(path.join(root,"vault",P),B);
  const f=fixture(id,{vaultRoot:path.join(root,"vault"),db:path.join(root,"reconcile.sqlite"),pending:{list:()=>journal.pendingPublications(),done:id=>journal.clearPendingPublication(id)}});
  record(id,"Arrêt brutal "+({V22:"après retour positif du postflight, avant inscription",V23:"après confirmation de la publication, avant le postflight",
    V23b:"après l'intention journalisée, avant l'écriture du fichier"})[id]+", fichier écrasé avant reprise",
    {childStatus:child.status,published,governedStatus,pendingCount,...await f.check(),watch:f.svc.watched().length});
  f.close();journal.close();
}
{
  const id="V24", root=path.join(dir,id);mkdirSync(root);
  const jdb=path.join(root,"governed.sqlite"), db=path.join(root,"reconciler.sqlite");
  let j=new ObsidianNoteReplaceJournal(jdb);
  const early=write(A,B,"early",1), late=write(B,A,"late",2);
  // Older publication's attempt failed. Newer publication's attempt succeeded before queue import.
  j.recordPendingPublication(early);
  let f=fixture(id,{db});
  const lateRank=j.recordPublicationIntent(late);j.markPublicationPublished(late.operationId);
  f.svc.recordWrite({...late,sequence:lateRank});j.clearPendingPublication(late.operationId);
  f.put(P,B);
  f.close();j.close();
  j=new ObsidianNoteReplaceJournal(jdb);
  f=fixture(id,{db,pending:{list:()=>j.pendingPublications(),done:id=>j.clearPendingPublication(id)}});
  const result=await f.check();
  const order=f.ledger.writesFor(P).map(w=>[w.operationId,w.sequence]);
  const pending=j.pendingPublications().length;
  f.close();j.close();
  const control=fixture("V24-control");
  control.svc.recordWrite(early);control.svc.recordWrite(late);control.put(P,B);
  record(id,"Une publication plus ancienne reste en attente, une plus récente est inscrite. Reprise des deux SQLite.",
    {...result,order,pending,control:await control.check()});
  control.close();
}
{
  const id="V25", f=fixture(id);
  const x="Ajustement A.\n",y="Ajustement B.\n";
  f.svc.recordWrite(write(B,B+x));f.svc.recordWrite(write(B+x,B+x+y,"w2",2));
  f.put(P,B); const first=await f.check(); const n1=f.ledger.notice(P)?.proposalId;
  f.advance(1000);f.put(P,B+x); const restore=await f.check();
  f.advance(1000);f.put(P,B); const again=await f.check(); const n2=f.ledger.notice(P)?.proposalId;
  record(id,"A et B perdus. A seul restauré et contrôlé. A reperdu alors que B reste absent.",{first,restore,again,notifiedAgain:n1!==n2});
  f.close();
}
{
  const id="V26", f=fixture(id);
  f.svc.recordWrite(write(B,A));
  f.put(P,B);const first=await f.check();let n1=f.ledger.notice(P)?.proposalId;
  f.advance(1000);f.put(P,A);const restored=await f.check();
  f.advance(1000);f.put(P,B);const lost=await f.check();let n2=f.ledger.notice(P)?.proposalId;
  record(id,"Témoin épisode simple, perte → restauration vérifiée → même perte",{first,restored,lost,notifiedAgain:n1!==n2});
  f.close();
}
{
  const id="V27", root=path.join(dir,id);mkdirSync(root);
  const db=path.join(root,"reconcile.sqlite");
  // Check a nine-day outage when no post-grace check has ever been performed.
  const empty=fixture(id,{db,now:stamp(1)});
  empty.svc.recordWrite(write(B,A));empty.close();
  const f=fixture(id,{db,now:stamp(1)+9*86400_000});
  f.put(P,B);
  await f.svc.tick();
  record(id,"Redémarrage après neuf jours, aucune vérification auparavant",{notice:!!f.ledger.notice(P),findings:findings(f.svc.proposals()[0]?.findings??[]),watch:f.svc.watched().length});
  f.close();
}

const base=fm('collection: "[[Projets]]"\nstatut: actif\n');
const foot="## Suite\n\n";
const d=base+foot;
for(const [id,desc,b,a,h,managed=false] of [
  ["B01","Témoin sans retouche",d,d+"Envoyer la synthèse.\n",d+"Envoyer la synthèse.\n"],
  ["B02","Linter : espaces de fin hors saut dur",d,d+"Envoyer la synthèse. \n",d+"Envoyer la synthèse.\n"],
  ["B03","Linter : marqueur de liste",d,d+"* Envoyer la synthèse.\n",d+"- Envoyer la synthèse.\n"],
  ["B04","Linter : capitalisation du titre",base,base+"## point de suivi\n",base+"## Point de suivi\n"],
  ["B05","YAML : tableau inline réindenté en bloc",base,base.replace("statut: actif","statut: actif\ntags: [projet, suivi]"),base.replace("statut: actif","statut: actif\ntags:\n  - projet\n  - suivi")],
  ["B06","YAML : guillemets simples → doubles",base,base.replace("statut: actif","statut: 'à relire'"),base.replace("statut: actif",'statut: "à relire"')],
  ["B07","Dates FDM : création et modification",base,fm('collection: "[[Projets]]"\nstatut: actif\ncréation: 2026-11-30T10:00:00\nmodification: 2026-11-30T10:00:00\n'),fm('collection: "[[Projets]]"\nstatut: actif\ncréation: 2026-11-30T10:00:00\nmodification: 2026-11-30T10:30:00\n'),true],
  ["B08","FDM : réécriture de dates gérées avec clés citées",base,fm('collection: "[[Projets]]"\nstatut: actif\n"modification": 2026-11-30T10:00:00\n'),fm('collection: "[[Projets]]"\nstatut: actif\n"modification": 2026-11-30T10:30:00\n'),true],
  ["B09","Linter : tri de clés YAML, texte identique",base,base.replace("statut: actif","statut: actif\nnotes liées:\n  - Projet A"),fm('notes liées:\n  - Projet A\ncollection: "[[Projets]]"\nstatut: actif\n')],
  ["B10","Prettier : aligne un tableau",d+"| Jour | Action |\n| --- | --- |\n",d+"| Jour | Action |\n| --- | --- |\n| Lun. | Devis |\n",d+"| Jour | Action |\n| ---- | ------ |\n| Lun. | Devis  |\n"],
  ["B11","Prettier : replie un paragraphe long",d,d+"Confirmer le créneau de livraison avec le client avant le prochain point hebdomadaire.\n",d+"Confirmer le créneau de livraison avec le client avant le prochain\npoint hebdomadaire.\n"],
  ["B12","Humain : coche la tâche serveur",d,d+"- [ ] Appeler le client.\n",d+"- [x] Appeler le client.\n"],
  ["B13","Humain : corrige une coquille",d,d+"Envoyer le devis à Sofie.\n",d+"Envoyer le devis à Sophie.\n"],
  ["B14","Linter : titre + marqueur + espaces + YAML",base,base.replace("statut: actif","statut: actif\ntags: [projet, suivi]")+"## point de suivi\n\n* Reprendre le devis. \n",base.replace("statut: actif","statut: actif\ntags:\n  - projet\n  - suivi")+"## Point de suivi\n\n- Reprendre le devis.\n"],
  ["B15","Linter : dédoublonne les tags",base,base.replace("statut: actif","statut: actif\ntags:\n  - suivi\n  - suivi"),base.replace("statut: actif","statut: actif\ntags:\n  - suivi")],
  ["B16","Témoin vraie perte : efface la ligne serveur",d,d+"Envoyer la synthèse.\n",d],
  ["B17","Linter : ajoute une ligne vide après le YAML",base,base+"Relire le devis.\n",base.replace("---\n##","---\n\n##")+"Relire le devis.\n"],
  ["B18","Linter réglé sur ce coffre : titre First letter + tri prioritaire",base,base.replace("statut: actif","statut: actif\nnotes liées:\n  - Projet A")+"## point de suivi\n",fm('notes liées:\n  - Projet A\ncollection: "[[Projets]]"\nstatut: actif\n')+"## Point de suivi\n"]
])await basic(id,desc,b,a,h,{managed,synced:true});


{
  const c=fm("statut: actif\n");
  const x="# Référence historique\n";
  await basic("V28","Trois commentaires YAML identiques écrits, un seul reste",c,c.replace("statut: actif\n","statut: actif\n"+x.repeat(3)),c.replace("statut: actif\n","statut: actif\n"+x));
  await basic("V29","Commentaire YAML écrit à droite d’une valeur inchangée, puis effacé",c,fm("statut: actif # Décision du comité\n"),c);
}
{
  const x="Article validé.\n", h=B+x, a=h+x+x+x;
  await basic("V30","Quatre occurrences dont trois serveur, une restante, minimum certain de deux et une troisième ambiguë",h,a,h);
}
{
  const id="V31", f=fixture(id);
  f.svc.recordWrite(write(B,A));
  f.put(P,B); const first=await f.check(); const n1=f.ledger.notice(P)?.proposalId;
  f.advance(1000); f.put(P,A+"Retouche voisine sans perte.\n"); const restored=await f.check();
  f.advance(1000); f.put(P,B); const again=await f.check(); const n2=f.ledger.notice(P)?.proposalId;
  record(id,"Restauration complète contrôlée avec nouvelle ligne humaine, nouvelle perte dans la même journée",{first,restored,again,notifiedAgain:n1!==n2});
  f.close();
}
{
  const c=fm("statut: actif\n");
  await basic("B19","Témoin vraie perte brute : efface un commentaire YAML informatif",c,fm("statut: actif # Décision du comité\n"),c,{synced:true});
}


{
  const id="V32", f=fixture(id);
  const x="Ajustement A.\n",y="Ajustement B.\n";
  f.svc.recordWrite(write(B,B+x));f.svc.recordWrite(write(B+x,B+x+y,"w2",2));
  f.put(P,B+y); const first=await f.check(); const n1=f.ledger.notice(P)?.proposalId;
  f.advance(1000); f.put(P,B); const second=await f.check(); const n2=f.ledger.notice(P)?.proposalId;
  record(id,"Deux pertes successives prouvées sur la même note sans restauration au milieu",{first,second,notifiedAgain:n1!==n2});
  f.close();
}

if(!crashing) rmSync(dir,{recursive:true,force:true});
export const results=all;
