# Projection Frontmatter gouvernée (P1)

Version anglaise : [governed-frontmatter-p1.md](governed-frontmatter-p1.md)

P1 ajoute un domaine de mutation Frontmatter au-dessus du runtime atomique P0.
Seules les lignes des propriétés demandées changent ; ce qu’un plugin de dates actif
réécrira est nommé dans le plan.
P1 n’ajoute pas un autre moteur transactionnel.

## Surface publique

Les quatre outils ne sont disponibles qu’en `live`, ou en `hybrid` avec un
service Obsidian REST et l’Atomic Write Bridge accessibles :

- `obsidian_frontmatter_patch_plan`
- `obsidian_frontmatter_patch_apply`
- `obsidian_frontmatter_patch_status`
- `obsidian_frontmatter_patch_recover`

Un plan P1 public correspond à une seule opération P0
`obsidian.note.replace`. Le `planRef` P1 est opaque. Apply et recover n’acceptent
aucun nouveau chemin, patch, valeur, hash ou Markdown compilé.

Les child plans projetés restent une autorité interne. Les outils P0 publics de
status, apply et recovery renvoient `NOT_FOUND` pour ces plans : un observateur
P1 ne peut donc pas contourner les gates d’idempotence et de politique courante
P1 en transformant une référence de plan.
Leurs clés d’idempotence de journal utilisent aussi un namespace de projection
réservé, refusé par le planning P0 public direct, afin de séparer les clés des
appelants P0 et P1.

Les clés d’idempotence publiques doivent être des chaînes Unicode bien formées,
non vides, sans espaces périphériques et longues d’au plus 256 unités de code
UTF-16. Un plan inconnu ou expiré par la rétention renvoie `NOT_FOUND`, et non
une erreur interne présentée comme transitoire.

P1 canonise les clés selon un ordre total des unités de code avant de calculer
les digests de l’intention et de la preuve de préservation de source. Ces
digests ne dépendent donc ni de la locale hôte ni de la configuration ICU ; les
digests P0 historiques restent inchangés.

## Intention V1 supportée

Une requête cible une note Markdown existante possédant un bloc Frontmatter
standard. Elle contient au maximum 64 opérations top-level uniques :

- `set` : ajouter ou remplacer une clé top-level par une valeur compatible JSON ;
- `delete` : supprimer une clé top-level existante. Les lignes de commentaire voisines restent.

Le compilateur refuse les clés dupliquées ou qui ne diffèrent que par la casse, les
merge keys, la syntaxe multi-document, le YAML invalide, une profondeur excessive, les
nombres non finis et les valeurs trop grandes.

## Garantie de préservation de la source

Le compilateur repère chaque propriété demandée dans le texte même de la note et ne
modifie que ses lignes. La valeur est écrite au format d’Obsidian, et un commentaire en
fin de ligne de la propriété est gardé :

```text
actualDiff(before, after) est inclus dans authorizedChangeSet(intent)
```

Lorsqu’ils ne sont pas ciblés, restent byte-identical :

- le corps Markdown ;
- les fins de ligne ;
- les commentaires ;
- l’ordre, l’écriture, le quoting, l’indentation et la représentation YAML des
  autres clés ;
- les lignes vides et chaque segment source hors des plages d’édition autorisées.

Le frontmatter écrit est relu avant le scellement : si autre chose que les valeurs
demandées devait changer, le plan est refusé.

### Quand autre chose doit changer

Le plan le nomme alors dans `frontmatterChanges`, avec le texte de la note, avant tout
accord : `removedComments`, `reformattedProperties` (`before` et `after`),
`removedBlankLines` et `movedProperties` (Obsidian place en tête les clés qui sont des
nombres entiers). Chaque liste est bornée, et `omitted` compte le reste. Il existe trois causes :

- `requested_property` : un commentaire situé dans la propriété remplacée ou supprimée,
  par exemple sur un élément d’une liste que la demande remplace ;
- `date_plugin_rewrite` : un plugin de dates est actif. Quand Frontmatter Date Manager,
  Update Time ou Update time on edit enregistre sa date, Obsidian réécrit tout le
  frontmatter : les commentaires et les lignes vides disparaissent, les guillemets et les
  listes prennent le format d’Obsidian. MCP écrit le frontmatter intact, scelle la forme
  qu’Obsidian lui donnerait et accepte l’une ou l’autre après l’écriture, à la ligne de
  date près. Dans une note CRLF, Obsidian écrit aussi en LF les lignes situées entre les
  deux `---` : `lineEndings: "LF"` l’annonce. Rien n’est perdu si le plugin n’a pas de
  date à enregistrer ;
- `server_rewrite` : le frontmatter ne peut pas être modifié sur place (table `{...}` sur
  une ligne, tag explicite, ancre modifiée mais utilisée ailleurs). Il est écrit au format
  d’Obsidian, et `frontmatterFormat.normalization.applied` vaut `true`.

Une note sans date de création est datée par le plugin avant le plan. Si cela devait
supprimer des commentaires, le plan est refusé avec
`date_preparation_would_remove_comments`. Si cela devait changer le texte d’une valeur
(`007` lu comme `7`, `1.50` comme `1.5`, un très grand nombre arrondi), il est refusé avec
`date_preparation_would_change_values`. Dans les deux cas, rien ne change.
Ajoutez la date de création dans Obsidian, en mode source, puis relancez le plan : il nomme
ce que le plugin de dates réécrira. Les guillemets transforment un nombre en texte : ne les
mettez que pour un code ou un numéro de téléphone, comme `007` ou `0612345678`. Les guillemets,
les espaces, le style des listes et l’ordre ne bloquent pas le plan :
`datePreparation.frontmatterNormalization` nomme ce qui a changé.

La capacité de contrôle de format du Bridge est obligatoire et liée à son identité. Les
CRLF uniformes et un BOM UTF-8 existant sont conservés. P1 exige Atomic Write Bridge
0.10.1 ou plus récent. Une note avec BOM qui nécessite une date de création doit être
datée dans Obsidian avant le plan. Les écarts de type, les propriétés sans type et les
widgets inconnus sont signalés sans refus.

La preuve durable de projection ne contient que des digests, opérations, clés,
fins de ligne et plages autorisées. Elle ne contient jamais les valeurs ni le
Markdown suivant.
Lorsque plusieurs clés sont ajoutées au même offset, leur unique plage autorisée
utilise un marqueur fixe et borné ; les noms individuels restent dans
`changedKeys`.

## Autorité et concurrence

P1 réutilise le journal SQLite P0, ses leases, son fencing par tentative, le CAS
de l’Atomic Write Bridge, ses reçus terminaux, sa réconciliation par status et
sa récupération du plan exact.

P1 hérite aussi du settlement borné des dates de modification de P0. Le CAS
continue de protéger la source complète. Après l’effet, une seule ligne de
timestamp protégée et réellement configurée peut être admise dans la fenêtre
durable d’apply, uniquement si restaurer cette ligne rend la note observée
byte-identical au résultat P1 compilé, ou à la forme qu’Obsidian lui donne,
scellée avec le plan. Frontmatter Date Manager, Update Time et
Update time on edit sont ainsi couverts sans autoriser une autre dérive du
frontmatter ou du corps.

Le Bridge `0.3.0` dérive les noms actifs de création, modification et dernière
vue depuis ces plugins. Tous sont protégés structurellement ; seule la
modification peut être admise en settlement. La création doit déjà exister, la
dernière vue ne reçoit jamais de tolérance et une configuration à effets
multiples non supportée rejette le plan avant toute écriture P1. Un nom actif
qui ne peut pas être représenté comme clé YAML plain source-stable est lui aussi
signalé par plugin et rôle, puis refusé avant CAS au lieu de disparaître de la
protection.

Le planning possède deux phases :

1. P1 lit la note live et compile le candidat source-preserving ;
2. P0 relit la même cible et n’admet le candidat que si le SHA-256 et le binding
   backend sont toujours ceux du snapshot du compilateur.

Une modification de la source ou du backend entre ces deux lectures ne crée
aucun plan durable.

La clé d’idempotence publique est hashée dans une clé P0 interne propre au
domaine. Un digest d’intention distinct lie le chemin et les opérations
canoniques :

- même clé publique + même intention retourne le premier gagnant durable, y
  compris lorsqu’un perdant concurrent a compilé un autre snapshot ;
- même clé publique + intention différente est refusée ;
- un drift source refusé avant admission ne réserve pas la clé ;
- l’idempotence directe de P0 reste inchangée.

Status P1 reste un observateur. Il peut déclencher la réconciliation P0 mais ne
peut ni emprunter ni effacer l’autorité d’un exécuteur actif. Un ancien
exécuteur ne peut pas terminaliser une tentative de recovery plus récente.
Après une réponse perdue, appeler status plutôt qu’une nouvelle mutation.
Recover réconcilie ou reprend le même child plan scellé ; ce n’est pas un undo.

Les reçus de status n’exposent ni la clé d’idempotence publique ni la clé
interne du child plan projeté. Un appelant qui possède seulement un `planRef`
peut observer l’état durable, mais ne peut pas transformer cette observation en
autorité d’apply. Plan, apply et recover peuvent retourner la clé publique, car
leurs appelants l’ont déjà fournie ; la clé interne n’est jamais publique.

## Politique d’écriture

Plan n’est pas read-only : il crée une intention durable. Plan, apply et recover
respectent le mode d’écriture MCP courant. Les clés Frontmatter protégées sont
contrôlées à partir de l’intention P1 explicite, puis de nouveau par P0 sur le
Markdown complet before/after juste avant tout effet possible.

Le cache n’est jamais une autorité d’admission, de CAS, de commit ou de
recovery.

## Frontière d’effet

La garantie atomique couvre une transition de note cible exécutée par
`Vault.process` sous CAS SHA-256 exact. Sync, watchers filesystem, plugins tiers,
indexeurs et automatisations externes restent hors de cette frontière de
récupération.

## Preuves déterministes

Les gates permanentes couvrent :

- un modèle exécutable pur de l’autorité et de l’admission ;
- des fixtures du compilateur en LF et CRLF ;
- le drift source et backend entre compilation et admission ;
- le gagnant same-key et le conflit d’intention ;
- les clés protégées et le changement de politique ;
- plan/apply/recover concurrents avec un seul effet backend ;
- réponse perdue, redémarrage, status et recovery exact ;
- réponse perdue suivie d’un unique settlement de date configuré, tandis qu’une
  seconde ligne modifiée reste incertaine ;
- un plan et une preuve de projection partagés par trois sessions HTTP MCP
  indépendantes ;
- l’expurgation des valeurs, du contenu suivant et des chemins privés ;
- Linux et Windows.

## Canary Obsidian live

Utiliser uniquement une note Markdown existante et explicitement jetable. Les
deux clés réservées au canary doivent être absentes au départ :

- `_optimike_p1_canary`
- `_optimike_p1_canary_delete`

PowerShell :

```powershell
$env:OBSIDIAN_FRONTMATTER_CANARY_PATH = "Canary/Frontmatter P1.md"
$env:OBSIDIAN_FRONTMATTER_CANARY_CONFIRM = "I_UNDERSTAND_THIS_NOTE_WILL_BE_TEMPORARILY_PATCHED"
$env:OBSIDIAN_API_KEY = "<cle-local-rest-api>"
$env:MCP_WRITE_MODE = "guarded"
npm run smoke:governed-frontmatter-live
```

Le script sauvegarde le contenu initial avant sa première mutation, prouve
add/set/delete, la relecture exacte, replay, status, le conflit d’un plan périmé
et la restauration du SHA-256 initial. Il échoue fermé et conserve le dossier de
récupération si la restauration ne peut pas être vérifiée.

Aucun PASS live ne doit être annoncé sans une exécution réelle dans Obsidian
Desktop avec l’Atomic Write Bridge.

L’admission live a réussi le 2026-08-14 dans le coffre pilote jetable sous le
run `445a4ebc-fce6-4199-b0e8-5f93dcfeac9d`. Le canary a prouvé add, update,
delete, replay, l’expurgation de la clé d’exécution dans status, le conflit d’un
plan périmé et la restauration exacte ; les SHA-256 initial et final étaient
tous deux
`5492f80849812193137d8ef66b4349982d8a443503e555f8cd188efe99980912`.

## Retour rapide et certification

`apply` et `recover` acceptent `completionMode: deferred | verified` (défaut :
`deferred`). Un CAS avec dates automatiques peut rendre `applying`,
`postflight.status: pending` et `postflight.checkAfter` sans `afterProof`.
Appeler `status` à partir de cette échéance ; seul `committed` avec `verified`
certifie le résultat. Le mode `verified` attend la même fenêtre complète.
L’attente reste durable après redémarrage et ne provoque pas de second CAS.
Voir le [contrat commun des modes](governed-note-replacement.fr.md#modes-de-retour-pour-note-corps-et-frontmatter).

## Reçus et mesures

Les quatre outils acceptent `responseMode: compact | detailed` (défaut compact) et `diagnostics: true`. Le reçu compact conserve l’état, les permissions et le délai de postflight ; `detailedReceipt` indique la lecture status de la preuve complète. Les durées couvrent uniquement l’appel serveur courant et ne modifient pas le plan scellé.

## Représentation exacte après FDM

La postflight ne tolère plus une autre représentation, même pour une clé ciblée,
sauf celle scellée avec le plan et annoncée dans `frontmatterChanges`. Seule une ligne
de modification qualifiée peut différer : sa restauration doit rendre tous les autres
octets identiques au contenu scellé ou à cette forme annoncée. Le signal FDM ne
remplace pas cette comparaison et n’autorise aucune seconde écriture.
