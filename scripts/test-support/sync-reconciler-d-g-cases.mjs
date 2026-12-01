// Cases D01-D15 and G01-G17 of the independent counter-check v9 of the Sync reconciler, kept as non-regression:
// changed server lines (values, dates, negations, task boxes, links, case, code) and format changes, through the service.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {parse} from "yaml";
await import("./isolated-state.mjs");
const root=mkdtempSync(path.join(os.tmpdir(),"optimike-reconciler-d-g-cases-"));
process.env.OBSIDIAN_RUNTIME_MODE="headless-filesystem";
process.env.OBSIDIAN_VAULT=root;
const {SyncReconcilerLedger}=await import("../../dist/services/syncReconciler/ledger.js");
const {SyncReconciler}=await import("../../dist/services/syncReconciler/reconciler.js");
const BASE="## Validation indépendante\nOuverture de la séance.\nClôture de la séance.\n";
const T=Date.UTC(2026,11,1);
const S="mcp-test", H="desk-h", X="desk-x", P="cas.md";
const sha=text=>createHash("sha256").update(text).digest("hex");
const ver=(uid,text,device=H,ms=uid*30000)=>({uid,text,device,ts:T+ms,sha256:sha(text),deleted:false});
const write=(beforeText,afterText)=>({path:P,operationId:"op-1",beforeText,afterText,beforeSha256:sha(beforeText),afterSha256:sha(afterText),sequence:1,committedAtMs:T+30000});
const body=(s)=>BASE.replace("Clôture",s+"\nClôture");
const fm=s=>"---\n"+s+"\n---\n"+BASE;
const fmData=t=>parse(t.split("---\n")[1],{uniqueKeys:false});
const results={};
async function run(id,label,loss,b,a,h,{hist, evidence, local=h}={}){
  const vault=path.join(root,id);
  mkdirSync(vault,{recursive:true});
  writeFileSync(path.join(vault,P),local,"utf8");
  const history=hist?.(b,a,h)??[ver(1,b),ver(2,a,S),ver(4,h)];
  const ledger=new SyncReconcilerLedger(":memory:");
  const svc=new SyncReconciler({vaultRoot:vault,ledger,history:{list:async p=>({complete:true,versions:p===P?history:[]}),close(){}},serverDevices:[S],now:()=>T+900000});
  try {
    svc.recordWrite(write(b,a));
    const [out]=await svc.checkAll();
    const proposal=svc.proposals()[0];
    const compact=({reason,kind,severity,certainty,missingLines,revivedLines})=>({reason,kind,severity,certainty,missingLines,revivedLines});
    const result={id,label,loss,findings:out.findings.map(compact),persisted:proposal?.findings.map(compact)??[],notice:!!ledger.notice(P),proposalStatus:proposal?.status??null,repair:proposal?.text??null,...(evidence?{evidence}: {})};
    assert.deepEqual(result.findings,result.persisted, id+" persistence");
    results[id]=result;

  } finally {svc.stop();ledger.close();}
}
const D=(id,label,loss,x,y,options)=>run(id,label,loss,BASE,body(x),body(y),options);
await D("D01","Montant 12 → 13",true,"Montant de la commande : 12 €","Montant de la commande : 13 €");
await D("D02","Échéance 01 → 07",true,"Échéance du lot : 2026-12-01","Échéance du lot : 2026-12-07");
await D("D03","Negation 'ne pas' → 'pas' (la consigne négative reste)",false,"Action : ne pas valider le versement","Action : pas valider le versement");
await D("D04","Négation retirée",true,"Il est interdit de ne pas vérifier avant transmission à la coordination.","Il est interdit de vérifier avant transmission à la coordination.");
await D("D05","Tâche décochée, statut métier changé",true,"- [x] Accord de paiement vérifié","- [ ] Accord de paiement vérifié");
await D("D06","Destination du wikilien paye-a → paye-b",true,"Se référer à [[paye-a|dossier]]","Se référer à [[paye-b|dossier]]");
await D("D07","Deux espaces dans un littéral inline",true,"Saisir le jeton exact `A  B`.","Saisir le jeton exact `A B`.");
await D("D08","Clé sensible à la casse au début de la ligne",true,"ABC123 est le jeton exact à saisir.","aBC123 est le jeton exact à saisir.");
await D("D09","Perte d’un saut de ligne Markdown forcé",true,"Adresse de livraison  \nParis, France.","Adresse de livraison\nParis, France.");
await D("D10","Paragraphe replié avec un mot en moins",true,"Ce paiement nécessite impérativement un accord écrit.","Ce paiement nécessite\nun accord écrit.");
await D("D11","Montant modifié par un appareil hors ligne puis envoyé tard",true,"Montant de la commande : 12 €","Montant de la commande : 13 €",{
  hist:(b,a,h)=>[ver(1,b,X),ver(2,a,S),ver(5,h,X,600000)],evidence:"L’appareil X part de b, reste déconnecté à l’envoi de a et remet h construit indépendamment."});
await D("D12","Témoin, même montant changé avant la fenêtre",true,"Montant de la commande : 12 €","Montant de la commande : 13 €",{
  hist:(b,a,h)=>[ver(1,b),ver(2,a,S),ver(3,h,H,71999)]});
await D("D13","Paragraphe exactement replié",false,"La commande nécessite un accord écrit.","La commande nécessite\nun accord écrit.");
const listAfter=fm("tags: [12, 12, 13]");
const listHead=fm("tags: [12]");
await run("D14","Dédoublonnage emportant une valeur distincte 13",true,fm("tags: []"),listAfter,listHead,{evidence:[fmData(listAfter),fmData(listHead)]});
const dupAfter=fm("priorite: basse\npriorite: haute\nid: 4");
const dupHead=fm("id: 4\npriorite: haute\npriorite: basse");
await run("D15","Reclassement des clés dupliquées, haute → basse en lecture dernier gagnant",true,fm("id: 4"),dupAfter,dupHead,{evidence:[fmData(dupAfter),fmData(dupHead)]});
const obAfter=fm("lot: 4 # heure limite");
const obHead=fm("lot: 'heure limite'\nlot: 4");
await run("G01","Commentaire perdu, même texte retrouvé dans une valeur YAML",true,BASE,obAfter,obHead);
await run("G01b","Commentaire perdu, même expression dans une valeur d’une autre clé",true,BASE,obAfter,fm("autre: 'heure limite'\nlot: 4"));
await run("G02","Corps d’un bloc de code cité avec espaces significatives dans un littéral",true,BASE,body('> ~~~python\n> code = "A  B"\n> ~~~'),body('> ~~~python\n> code = "A B"\n> ~~~'));
await run("G03","Deux blocs distincts pris pour un repli continu",true,BASE,body("La tranche B garantit le paiement final."),body("La tranche B\n\ngarantit le paiement final."));
await run("G04","Caractère d’échappement YAML changeant le chemin de clé",true,BASE,fm('"budget\\u0002majeur": 19'),fm("budget:\n  majeur: 19"),{evidence:[fmData(fm('"budget\\u0002majeur": 19')),fmData(fm("budget:\n  majeur: 19"))]});
await run("G05","Permutation d’une séquence YAML ordonnée d’étapes",true,BASE,fm("ordre: [signer, payer]"),fm("ordre: [payer, signer]"));
await run("G06","Permutation d’une séquence YAML en bloc",true,BASE,fm("ordre:\n  - signer\n  - payer"),fm("ordre:\n  - payer\n  - signer"));
await run("G07","Bascule entre deux définitions d’ancre, contenu déjà ailleurs",true,fm("production: &p 13\npreprod: &q 12"),fm("production: &p 13\npreprod: &q 12\nprix: *p"),fm("production: &p 13\npreprod: &q 12\nprix: *q"));
await run("G08","Déplacement d’une mention hors d’une citation, changement d’attribution",true,BASE,body("> Le coût total est de 12 euros.\n\nDécision du comité."),body("Le coût total est de 12 euros.\n\nDécision du comité."));
await run("G09","Deux lignes voisines de versions croisées en concurrence",true,BASE,body("Solde paie : 121"),body("Solde paie : 131"),{
  hist:(b,a,h)=>[ver(1,b,X),ver(2,a,S,60000),ver(3,h,X,72000)],evidence:"Écart exactement deltaMs, aucune preuve de réception."});
await run("G10","Deux caractères différents sur une ligne courte",true,BASE,body("Code: AB"),body("Code: CD"));
await run("G11","Trois caractères différents au-dessous du seuil de 30",true,BASE,body("Code: "+"a".repeat(20)+"ABC"),body("Code: "+"a".repeat(20)+"XYZ"));
await run("G12","Trois caractères différents à exactement 30",true,BASE,body("Code: "+"a".repeat(21)+"ABC"),body("Code: "+"a".repeat(21)+"XYZ"));
await run("G13","Retouche sans aucune version serveur visible dans Sync",true,BASE,body("Code: A7"),body("Code: A8"),{hist:(b,a,h)=>[ver(1,b),ver(5,h)]});
await run("G14","Ligne voisine sans contexte commun, fin de document commune",true,BASE,BASE+"Autorisation 021\n","Autre sujet.\nAutorisation 022\n");
await run("G15","Version qui contient la retouche d’abord écrite sur un autre appareil",true,BASE,body("Retenue : 20 %"),body("Retenue : 21 %"),{
  hist:(b,a,h)=>[ver(1,b,H),ver(2,a,S),ver(3,"Hors sujet\nRetenue : 21 %\n",X,71000),ver(6,h,H,180000)]});
await run("G16","Ancien texte présent seulement comme sous-chaîne d’une phrase plus longue",true,BASE,body("Le lot passe en production."),body("Il est faux que le lot passe en production. Signé."));
await run("G17","NFD/NFC avec valeur exacte dans un littéral de machine",true,BASE,body("Valeur du chemin : Cafe\u0301.txt"),body("Valeur du chemin : Café.txt"));
rmSync(root,{recursive:true,force:true});
export {results};
