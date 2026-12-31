# Remplacement atomique gouverné d’une note

Version anglaise : [governed-note-replacement.md](governed-note-replacement.md)

Les plans non envoyés expirent après `MCP_OBSIDIAN_PLANNED_RETENTION_DAYS` jours
(30 par défaut ; de 1 à 3650). La valeur `0` désactive leur expiration et
conserve leur contenu privé jusqu'à modification explicite de ce réglage ; elle
ne désactive pas la purge des reçus terminaux ni celle des baux expirés.

Optimike Obsidian MCP 2.6.0 expose la première mutation publique non-Operon appuyée sur le
vocabulaire du runtime commun. Elle remplace le contenu complet d’une note
Markdown existante sans publier d’API générique `operation_*`.

## Disponibilité et cycle de vie

Les quatre outils sont enregistrés uniquement en `live`, ou en `hybrid` quand
un service Obsidian REST partagé est configuré. Ils sont absents de tous les
modes headless et du mode hybrid dégradé sans identifiants API.

Un seul `RestAtomicWriteBackend`, `ObsidianNoteReplaceJournal` et
`ObsidianNoteReplaceOperationAdapter` est construit dans le cycle de vie de
l’application. Le même runtime est transmis au serveur stdio ou à toutes les
instances MCP créées par session HTTP, puis fermé au shutdown. Une session HTTP
n’ouvre jamais un journal SQLite concurrent.

Le journal utilise par défaut l’état Optimike MCP local à la machine. Un
opérateur peut définir `MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH` avec un chemin
absolu. Il doit rester hors du coffre, des dépôts, dossiers synchronisés,
artefacts publiés et diagnostics publics.

## Contrat des outils

### `obsidian_note_replace_plan`

Fournir `path`, le `nextContent` complet, l’`idempotencyKey` et, en option,
`expectedBeforeSha256`. Pour un remplacement préparé à partir d’une note
existante, reprendre le champ `sha256` de la réponse `obsidian_read_note`
utilisée. C’est le SHA-256 du Markdown renvoyé, encodé en UTF-8, sur 64
caractères hexadécimaux minuscules dans les deux formats Markdown et JSON.
Il inclut le BOM UTF-8 initial et les fins de ligne d’origine. Le remplacement
en mode live exige Atomic Write Bridge 0.10.1 ou plus récent. Un Bridge plus
ancien renvoie `note_write_bridge_upgrade_required` avant la lecture de la source
par le plan. Pour lire une note avec BOM en mode live, utiliser une version de
Local REST qui sert les octets bruts du coffre (vérifié avec la 5.5.2).

Le serveur compare cette empreinte à la lecture en direct du Bridge avant toute
préparation de date ou tout scellement. Si la note a changé, le plan renvoie
`CONFLICT` avec `error.details.reasonCode: note_replace_base_changed` et
`error.details.observedSha256`. Relire la note puis reconstruire le remplacement
depuis cette version. Si une date de création doit être ajoutée, un plan avec
une empreinte attendue renvoie `CONFLICT` avec
`note_replace_date_preparation_required`. Ouvrir et enregistrer la note dans
Obsidian, attendre le gestionnaire de dates, puis la relire avant de reconstruire
le remplacement. Dans les deux cas, le refus laisse la note intacte.

Si une préparation précédente conserve un verrou, le plan avec empreinte
renvoie `note_replace_date_preparation_locked` et
`mutationMayHaveApplied: false` pour la requête en cours. Après une minute de
calme, un plan de texte ou de propriétés sur la note lève ce verrou ;
`obsidian_operation_close` et `datePreparationPaths` aussi, dans les profils
`operational` et `full`. L’appelant relit ensuite la note avant de reconstruire
le remplacement.

Sans `expectedBeforeSha256`, la lecture du Bridge fournit la base du plan et
FDM peut d’abord dater une note non datée, comme décrit dans le contrat de patch
de texte. Le serveur valide le remplacement et le frontmatter protégé, scelle
la cible, l’identité du backend, les empreintes avant/après, le condensat de
requête, la clé et le contenu privé de récupération, puis renvoie un `planRef`
opaque.

Le frontmatter fourni est écrit exactement comme il est envoyé, commentaires, guillemets
et listes compris. Un YAML invalide ou ambigu, comme une clé en double, est refusé. Un
contenu qui porte une moitié d’emoji aussi (`note_content_not_well_formed`) : il ne pourrait pas être écrit tel quel. La
capacité de contrôle du Bridge est obligatoire et liée à l’identité du coffre. Avec un
plugin de dates actif, le plan nomme dans
[`frontmatterChanges`](governed-frontmatter-p1.fr.md#quand-autre-chose-doit-changer) ce que
le plugin réécrira, et la forme scellée est revérifiée avant le CAS. Les écarts de type
sont signalés sans refus.

La même clé et la même requête canonique retournent le même plan. Changer
l’empreinte attendue ou le remplacement exige une nouvelle clé dès qu’un plan
existe. La planification crée une intention durable de mutation et est bloquée par
`MCP_WRITE_MODE=readonly`.

### `obsidian_note_replace_apply`

Entrée : `planRef`, l’`idempotencyKey` correspondante et `completionMode` optionnel. Le caller ne
peut plus substituer cible, contenu, binding ou hash après le planning.

Avant chaque effet possible, le serveur revalide la politique d’écriture MCP
courante, relit la cible pour vérifier frontmatter protégé et hash scellé,
contrôle le binding et le write gate du Bridge, puis délègue le plan exact au
compare-and-replace SHA-256 `Vault.process` d’Obsidian. Rejouer le même plan ne
peut pas produire une seconde écriture commitée.

Les reçus terminaux stables restent rejouables après un redémarrage même si le
MCP est désormais en lecture seule, car ce rejeu ne peut produire aucun effet.
Un plan encore exécutable doit respecter la politique d’écriture courante ; le
backend la revalide de nouveau juste avant chaque tentative de
compare-and-replace.

### `obsidian_note_replace_status`

Entrée : `planRef` uniquement. Status lit et réconcilie l’autorité durable. Il
peut classer une opération auparavant incertaine depuis les preuves actuelles,
mais n’exécute jamais une nouvelle mutation.

Après timeout, interruption du processus ou réponse perdue, appeler d’abord
`status`. Ne pas créer une nouvelle mutation ni retry aveuglément avec une
nouvelle clé d’idempotence.

### `obsidian_note_replace_recover`

Entrée : `planRef`, l’`idempotencyKey` correspondante et `completionMode` optionnel. Recover
réconcilie ou, si les preuves démontrent que c’est sûr, reprend exactement le
même plan scellé. Il n’accepte aucun payload de remplacement et ne peut pas
réactiver un plan terminal stable.

`recover` n’est pas `undo`. Il ne promet jamais de remettre automatiquement la
note dans son état précédent.
La même règle vaut pour le rejeu terminal : le mode lecture seule ne masque pas
un reçu terminal existant, mais bloque toute récupération susceptible d’écrire.

## Sécurité et autorité durable

La politique d’écriture MCP courante s’applique en plus du write gate désactivé
par défaut de l’Atomic Write Bridge. En guarded, la cible reste explicite et
relative au coffre, et le contenu respecte les limites configurées.
`MCP_PROTECTED_FRONTMATTER_KEYS` ne peut pas être contourné par un remplacement
de fichier complet : le frontmatter est parsé comme YAML et comparé
structurellement, jamais par regexp. Le corps Markdown est transmis au Bridge
exactement comme fourni.
La note courante peut commencer par un BOM UTF-8, inclus dans l’empreinte
scellée avant écriture. Garder le BOM initial renvoyé par la lecture dans
`nextContent` pour le conserver, ou l’omettre pour le retirer. L’ajout d’un BOM à
une source qui en est dépourvue est refusé. Une note
avec BOM qui nécessite une préparation automatique de date doit être datée
dans Obsidian puis relue avant de planifier. Les fins de ligne CR seules
entraînent toujours un refus sur les deux entrées.
LF, CRLF et le mélange LF/CRLF restent supportés.

Le journal note-replace est l’unique autorité durable de cette opération. Les
plans non terminaux conservent `nextContent` scellé uniquement pour la
récupération du plan exact. Les transitions terminales stables expurgent ce
contenu et checkpointent les frames WAL sensibles ; les reçus terminaux restent
soumis à la politique de rétention bornée existante. Reçus et logs n’exposent ni
`nextContent` ni le chemin physique du journal.

### Settlement borné de la date de modification

Atomic Write Bridge 0.3.0 lit les réglages actifs de Frontmatter Date Manager,
Update Time et Update time on edit. Son contrat de protection annonce les vrais
noms configurés des propriétés de création, modification et dernière vue. Le
MCP ajoute automatiquement ces noms à sa protection structurelle ;
`MCP_PROTECTED_FRONTMATTER_KEYS` reste additif pour les champs personnalisés et
les anciens Bridges. Ce réglage ne rend jamais une date obligatoire : un coffre
sans plugin de dates actif modifie des notes sans date. La propriété de création
d’un plugin actif doit déjà exister dans la note cible, sinon le planning échoue
fermé car le plugin pourrait insérer une seconde ligne après le CAS. La dernière vue est protégée mais jamais admise en
settlement : ouvrir une note est un événement utilisateur distinct, pas une
conséquence attendue de l’écriture.

Seule une propriété de modification compatible entre dans le contrat de
settlement. Le Bridge annonce aussi le délai d’observation borné issu du
debounce/rate-limit de chaque plugin. Le MCP ne démarre cette fenêtre durable
qu’après le retour du CAS — réussi ou en échec après envoi — puis attend avant
sa relecture postflight même lorsque la réponse CAS réussit normalement. Un
observateur `status` ou `recover` concurrent ne peut terminaliser ni le hash
scellé ni un premier settlement de timestamp pendant cette attente. Valeurs
numériques, fuseaux forcés, formats non supportés ou délais supérieurs à quatre
minutes ne sont pas admis. Une annonce legacy sans délai — notamment Bridge
0.2.0 avec une intégration de date active — échoue fermé et exige Bridge 0.3.0
ou ultérieur. Un reçu legacy non terminal déjà scellé sans ce délai reste
`outcome_unknown` et doit être replanifié ; le recovery ne suppose jamais un
délai nul. Frontmatter Date Manager reste également en
protection seule si le compteur d’updates, une commande post-update ou la
réparation d’inversion est actif, car ces réglages peuvent modifier plus que la
seule ligne de modification. Une propriété de modification active sans entrée
de settlement correspondante fait échouer le planning fermé.

Le Bridge exige des clés YAML plain source-stable composées de lettres, marques
ou chiffres Unicode, de `_`, `.`, `-` et d’espaces internes. Il n’annonce jamais
une propriété dont le nom contient une virgule. Les formes quotées comme
`#modified`, booléens/null YAML, débuts numériques, deux-points, sauts de ligne,
espaces périphériques ou plus de 128 unités de code de chaîne JavaScript sont
rejetés à la même frontière. Si une propriété active de création, modification
ou dernière vue n’est pas représentable à cette frontière, le Bridge annonce
le plugin et le rôle concernés sans renvoyer le nom brut dangereux. Le MCP
refuse le planning avant CAS au lieu de traiter silencieusement cette propriété
active comme absente. Ce signal est revalidé à l’apply/recover comme les autres
réglages des plugins de date.

La précondition d’écriture reste un CAS SHA-256 exact sur le fichier complet :
le settlement n’affaiblit pas le CAS pré-effet. Aucun timestamp n’est ignoré
avant l’effet. Pendant le postflight, la réconciliation d’une réponse perdue ou
un status après interruption, l’adaptateur peut accepter une seule ligne
top-level du frontmatter supplémentaire uniquement si toutes ces preuves sont
réunies :

- il s’agit d’une propriété de modification configurée annoncée par le
  Bridge ;
- la preuve provient toujours de l’identité backend et de la cible logique
  scellées ;
- les deux valeurs sont des dates locales canoniques et la valeur observée
  avance ;
- le timestamp observé appartient à la vraie fenêtre apply-settlement, durable
  et bornée à cinq minutes maximum ;
- remplacer cette seule ligne observée par sa valeur scellée rend la note
  byte-identical au contenu after scellé.

Le reçu conserve le SHA-256 cible scellé et le SHA-256 réellement observé après
settlement. Toute dérive du corps, du YAML, d’une seconde ligne, non monotone,
hors fenêtre, non protégée ou non configurée reste non vérifiée. Un Bridge qui
n’annonce pas ce contrat additif conserve le comportement historique par hash
exact.

## Frontière d’effet

La garantie atomique couvre une ressource contrôlée : le contenu de la note
cible modifié par `Vault.process` sous précondition CAS SHA-256 exacte. Elle ne
forme pas une transaction distribuée et n’annule pas les effets transmis à
Sync, watchers, plugins tiers, indexeurs ou automatisations externes.

## Preuves et gate de release

La gate déterministe permanente traverse le serveur MCP compilé avec le vrai
client stdio du SDK et ne simule que la frontière HTTP Obsidian/Atomic Write.
Elle prouve schémas et annotations, convergence nominale, replay, réponse
perdue, redémarrage processus, récupération exacte, apply/recover concurrents,
compétition CAS entre deux plans, binding backend, changement de policy,
frontmatter protégé et absence de fuite du contenu scellé. Elle couvre aussi une
réponse perdue suivie d’un timestamp Frontmatter Date Manager borné, la
réconciliation après redémarrage et le refus d’un timestamp accompagné d’une
vraie dérive concurrente.

La fixture de concurrence force aussi deux connexions au journal à observer la
même opération planifiée. Le perdant de la transition conditionnelle
`planned → applying` recharge et retourne le reçu durable gagnant, sans exposer
d’erreur interne ni tenter une seconde écriture.

Le rafraîchissement du cache après commit traite une note Markdown vide comme
un contenu valide. La gate d’intégration commite un remplacement vide, vérifie
la ligne SQLite partagée, puis désactive les lectures REST et prouve que le
fallback cache retourne la note vide plutôt que l’ancien contenu.

La fixture de recovery couvre aussi un ancien exécuteur qui commite avant
qu’une édition tierce fasse correspondre la note à aucun des deux hash scellés.
Le conflit CAS suivant reste `outcome_unknown` ; il ne devient pas un conflit
terminal au seul motif que la tentative de recovery n’a elle-même rien écrit.

Une seconde gate démarre le vrai serveur Streamable HTTP et transporte un plan
scellé entre trois sessions MCP indépendantes. Elle prouve que les factories de
serveur par session partagent un seul runtime applicatif et un seul journal,
commitent un unique CAS backend et ferment proprement cette autorité au shutdown.

Chaque ligne `applying` enregistre aussi l'instance runtime qui l'exécute. Un
bail durable avec heartbeat prouve que cette instance précise reste active,
sans faire confiance à un PID réutilisable. Un autre processus MCP laisse
intact un bail frais ; son expiration ou l'arrêt explicite du propriétaire
autorise le recovery du plan exact. Un client lancé séparément ne peut donc pas
fabriquer une interruption pendant que le premier exécute encore le CAS.
Toute transition quittant `applying` doit aussi présenter l’identifiant de
tentative distinct observé par cet exécuteur et correspondre au payload durable
courant. L’instance runtime reste propriétaire du bail, mais chaque recovery
reçoit un nouveau fence de tentative. Un exécuteur qui reprend après expiration
de son bail ne peut donc pas terminer un plan déjà récupéré, même dans le même
processus.
Le nom du journal par défaut est en plus séparé par une empreinte stable et non
secrète du mode runtime, de l’URL REST et du chemin de coffre configurés ;
l’opérateur peut fournir un identifiant de profil stable explicite. Plans et
clés d’idempotence ne peuvent donc pas traverser deux profils backend, sauf si
l’opérateur impose volontairement le même chemin de journal.

La politique de contention SQLite est installée avant la négociation WAL, la
création du schéma, une migration, un bail ou une écriture de journal. Le
démarrage ne réessaie que les contentions transitoires dans une durée bornée et
ferme sa connexion si l’initialisation échoue définitivement. Un timeout du
heartbeat d’un processus déjà actif est contenu puis réessayé ; il n’arrête pas
le serveur MCP.

`npm run smoke:atomic-note-mcp-live` est un canary opérateur séparé qui échoue
fermé. Il exige une note jetable existante explicitement nommée et une chaîne de
confirmation, sauvegarde le contenu initial avant mutation, prouve un vrai
refus CAS du Bridge et les quatre outils MCP publics, restaure la fixture et
écrit une preuve expurgée directement sous la racine temporaire du système. Le
`evidenceFile` exact est affiché. Un succès ou un échec géré sans mutation
supprime le dossier privé journal/logs/sauvegarde ; une interruption brutale ou
une restauration non vérifiée le conserve au chemin de récupération affiché
avant le démarrage du MCP. Cette gate Desktop live a réussi le 2026-08-14,
avec un SHA-256 final identique au SHA-256 avant mutation. Ces garanties sont
publiées dans Optimike Obsidian MCP 2.6.0 ; les paliers de capacités suivants
restent des décisions séparées de l’autorité du dépôt.

### Modes de retour pour note, corps et frontmatter

`obsidian_note_replace_*`, `obsidian_text_patch_*` et
`obsidian_frontmatter_patch_*` acceptent `completionMode` optionnel sur `apply`
et `recover`. Le défaut est `deferred`. Le plan reste scellé et chaque CAS
conserve les contrôles de politique, dates protégées, binding et hash.

Avec une intégration de dates bornée, le CAS réussi rend
`phase: applying`, `outcome: null`, `postflight.status: pending`,
`postflight.reason: modified_time_settlement` et `postflight.checkAfter` (UTC).
Ce reçu ne certifie pas le succès et ne contient pas d’`afterProof`. Appeler le
`status` correspondant à partir de `checkAfter`. Seul `committed` avec
`verified` certifie le résultat final. Avant cette échéance, status rend les
métadonnées durables sans relire le backend et sans écrire.

La fenêtre commence après la tentative de CAS et conserve tout le délai annoncé
par le Bridge. Une réponse perdue laisse `outcome_unknown` ; status/recovery
respectent aussi cette fenêtre. `completionMode: verified` attend la vérification
finale, y compris pour rejoindre une tentative déjà différée. Ce mode peut
dépasser le timeout client : appeler status après une réponse perdue.

L’attente est enregistrée dans SQLite avec le verrou de tentative. Aucun
exécuteur en arrière-plan ne doit rester actif : fermeture et redémarrage
préservent le suivi sans autoriser un second CAS. Le prochain status vérifie le
hash exact ou la seule variation de date admissible ; conflit et vraie dérive
restent distincts. Le cache est rafraîchi après la tentative de CAS puis après
certification. Les API Base-row, Canvas et Base-formula conservent leurs défauts.
`obsidian_note_create_apply` accepte le même contrat `completionMode` et
`postflight.checkAfter` ; voir
[création durable](durable-note-create-m4.md#completion-modes).

#### Opérations que personne n’est venu relire

Tant qu’Obsidian répond, le serveur appelle lui-même le `status` correspondant
pour les écritures différées et les opérations `outcome_unknown` qu’aucun
appelant n’a réglées : 10 opérations au plus toutes les 30 secondes, la moitié
parmi les plus récentes, le reste parmi les moins récemment lues. La première
passe vient 30 à 150 secondes après le démarrage,
au hasard, pour que plusieurs serveurs ne lisent pas ensemble. C’est la même
observation en lecture seule que pour un appelant. Elle n’inscrit `committed`
que sur la preuve scellée et laisse sinon `outcome_unknown` ; elle n’écrit
jamais dans le coffre, ne rejoue, ne récupère et ne clôt aucune opération. Une
opération scellée pour un autre coffre que celui qui répond reste inchangée. Une
opération incertaine lue après son délai scellé n’est plus relue pendant la même
exécution du serveur, sauf si sa ligne de journal change ; une lecture en échec
ou trop précoce ne compte pas. Après 20 lectures de ce type sur une ligne
inchangée, le serveur attend de plus en plus longtemps avant la suivante,
jusqu’à deux heures environ, ou dix minutes tant que l’écriture est
`applying`. L’observateur reste actif avec
`MCP_WRITE_MODE=readonly` et n’y met à jour, là aussi, que le journal des
opérations. L’appelant doit toujours appeler `status` pour obtenir son propre
reçu. Les journaux des modifications de configuration de Base, de formules de
Base et de Canvas, ainsi que les serveurs sans Obsidian, ne sont pas couverts.

Passé cinq minutes, le signal de fin du gestionnaire de dates a expiré : status
compare alors la note à la preuve scellée. Pour un remplacement, seuls les
octets exacts donnent encore `committed` : une simple variation de date n’est
admise que dans les cinq minutes qui suivent le début de l’écriture, puis donne
`outcome_unknown`. Une création accepte toujours ses dates automatiques après ce
délai, car leur fenêtre est ancrée à l’écriture. Tout le reste donne
`outcome_unknown`.

Un refus confirmé par les contrôles internes avant tout envoi CAS reste immédiat : il ne démarre pas une fenêtre de dates pour une écriture non envoyée. Une erreur réseau ou une indication fournie par un client ne prouve pas cette absence d’envoi.

## Reçus et mesures

Les quatre outils acceptent `responseMode: compact | detailed` (défaut compact) et `diagnostics: true`. Le reçu compact conserve l’état, les permissions et le délai de postflight ; `detailedReceipt` indique la lecture status de la preuve complète. Les durées couvrent uniquement l’appel serveur courant et ne modifient pas le plan scellé.

## Compatibilité de l’intégration audit

L’inspection native du frontmatter exige Atomic Write Bridge 0.8.4 ou ultérieur. Basculer et restaurer le MCP et le Bridge ensemble, après contrôle des opérations planned, applying ou outcome-unknown et des verrous de préparation ; vérifier les empreintes des artefacts, pas seulement les versions.
