# Patches texte gouvernés du corps Markdown (P4)

Un frontmatter réduit à `{}` est refusé avant toute préparation de date avec
`frontmatter_empty_mapping_date_management` : l’ajout de dates supprime ce
marqueur et ne peut pas être vérifié par la seule tolérance des lignes de date.

Optimike MCP expose une famille bornée pour modifier le corps d’une
note Markdown existante :

```text
obsidian_text_patch_plan → apply → status → recover
```

Cette famille projette l’intention vers le runtime durable existant
`obsidian.note.replace`. Elle ne crée ni second journal ni second CAS. Le plan
lit le binding Atomic Write live, compile la note suivante complète, scelle le
hash avant écriture et le contenu privé, puis ne retourne qu’un reçu opaque.

## Intentions admises

- `append_body` ajoute un texte littéral non vide à la fin du corps ;
- `prepend_body` l’ajoute au début du corps ;
- `replace_literal` remplace par défaut une occurrence exacte unique ;
- le remplacement de toutes les occurrences exige `occurrence: all` et
  l’intention explicite scellée `intent: replace_all` ;
- `complete_task` coche une case, ou la décoche avec `done: false`. Voir
  [Cocher une tâche](#cocher-une-tâche).

Les opérations sont ordonnées et bornées. Regex, cible active, création de
fichier, ressource non Markdown, frontmatter mal fermé et correspondance
ambiguë sont refusés avant la création du plan enfant. Un patch du corps
ne change pas un octet du frontmatter ; ce qu’un plugin de dates actif réécrira est nommé
dans [`frontmatterChanges`](governed-frontmatter-p1.fr.md#quand-autre-chose-doit-changer).
Les vraies lignes de tâches Markdown sont
protégées contre toute autre opération ; les exemples placés dans un bloc de code fenced restent du texte.

## Cocher une tâche

`complete_task` désigne la tâche par ses mots, tels qu’ils sont dans la note :

```json
{ "op": "complete_task", "text": "Arroser les plantes" }
```

Le plan renvoie `taskChanges` : la ligne de la tâche, et les lignes qui la
remplacent. Rien n’est écrit avant `apply`, et une note modifiée depuis le plan
est refusée.

| Tâche | Résultat |
| --- | --- |
| Case ordinaire, plugin Tasks inactif | Le clic d’Obsidian : `[ ]` devient `[x]`, aucun autre caractère ne change |
| Plugin Tasks actif | Le plugin calcule la ligne, avec les réglages de la personne : occurrence suivante, date de fin, action à la fin, états personnalisés, format emoji ou Dataview |
| Champs que seul le plugin Tasks traite (`🔁`, `📅 2026-01-31`, `⏫`, `[repeat:: …]`…), plugin inactif | Refus : `tasks_plugin_required` |
| Tâche Operon, en ligne ou dans sa propre note | Refus : `operon_task_refused`. Utiliser `operon_transition_task` |
| Case dans un bloc de code, un commentaire (`%%…%%` ou HTML), une formule (`$$`), un bloc HTML, décalée comme du code, ou trop décalée pour être dans la liste | Refus : `task_not_shown`. Obsidian n’y montre pas de case |

- Listes à puces et numérotées, sous-tâches, citations et callouts sont pris en
  charge. Une tâche et ses sous-tâches sont indépendantes, comme dans Obsidian.
- Une différence avec un clic : dans un callout, en Live Preview, un clic coche
  une tâche récurrente sans créer l’occurrence suivante. Cette opération la crée,
  comme le mode lecture et la commande `Tasks: Toggle task done`.
- Une sous-tâche décalée est une vraie tâche. Après une ligne vide, quatre
  colonnes ou plus au-delà du texte de sa tâche parente se lisent comme du code :
  c’est refusé, pas deviné.
- Avec un état personnalisé comme `[/]` ou `[-]`, un clic peut d’abord mener à
  un autre état. L’opération clique jusqu’à ce que la tâche soit faite, ou non
  faite avec `done: false`. Si les états n’y mènent jamais, elle renvoie
  `task_never_done`.
- Le texte peut être la ligne entière, ou les mots sans les champs, les dates et
  les étiquettes finales. Si plusieurs tâches encore à changer l’ont,
  `task_ambiguous` donne dans `taskCandidates` la ligne, le titre de section et
  l’état de chacune. Passer `line` pour choisir. `line` est la ligne dans la
  note telle qu’elle a été lue.
- La date de fin est celle du plan.
- Avec Obsidian, il faut un Atomic Write Bridge qui possède la route
  `/tasks/toggle-preview`. Un Bridge plus ancien donne
  `task_toggle_bridge_upgrade_required`.
- Sans Obsidian, seuls `[ ]` et `[x]` changent, sur une ligne sans champ de
  Tasks, dans un coffre qui ne liste pas ce plugin dans
  `.obsidian/community-plugins.json`. Sinon : `task_requires_obsidian`.

## Représentation du texte et protection des tâches

Les fins de ligne LF, CRLF et mixtes sont supportées. Dans une note dont
toutes les lignes finissent en CRLF, le texte de chaque opération envoyé avec de
simples LF est lu en CRLF : une recherche `replace_literal` de plusieurs lignes
trouve son passage, et aucun remplacement ni ajout ne mélange les fins de ligne
de la note. Le reçu garde l'opération telle qu'elle a été envoyée. Un CR nu est refusé avant
le plan. Le patch conserve un BOM UTF-8 existant et refuse d’en ajouter un.
Le plan exige Atomic Write Bridge 0.10.1 ou plus récent. Une note avec BOM qui
nécessite une date de création doit être datée dans Obsidian avant le plan.
Les offsets publics et les comptes de
caractères protégés utilisent des unités de code UTF-16 JavaScript ; les
limites d’admission en octets utilisent des octets UTF-8.

Les exemples en forme de tâche placés dans un bloc fenced ne sont éditables
que si le scanner CommonMark-like et le parsing Operon les classent tous deux
comme fenced. Tout désaccord reste protégé, y compris une ambiguïté de fence
dans une citation.

## Concurrence et recovery

Deux plans peuvent sceller le même état initial, mais seul le premier CAS
Atomic Write correspondant peut committer. L’autre reçu devient conflictuel
sans écraser le gagnant. Après timeout ou perte de réponse, appeler `status`,
puis `recover` uniquement avec le même `planRef` et la même clé. Ne jamais
recréer aveuglément un patch.

Les noms configurés des propriétés de création, modification et dernière vue
proviennent du statut du Bridge. P4 hérite du settlement existant : un unique
timestamp de modification valide dans la fenêtre scellée peut être réconcilié ;
toute autre dérive du corps ou du frontmatter reste fail-closed. Le cache est
rafraîchi après un commit prouvé et ne décide jamais du CAS.

## Confirmation facultative de l’apply (élicitation)

Désactivée par défaut. Activée, elle fait demander par `obsidian_text_patch_apply`
une confirmation native oui/non au client MCP avant d’écrire, à condition que
le client déclare l’élicitation par formulaire. Tout autre client, et tout autre
outil, garde le flux habituel : accord dans le chat, puis apply.

L’activer dans chaque processus qui sert le client, avec les deux valeurs :

```text
MCP_PROTOCOL_MODE=dual
MCP_APPLY_CONFIRMATION=elicit
```

`MCP_APPLY_CONFIRMATION` accepte `off` (défaut) ou `elicit` ; toute autre valeur
fait échouer le démarrage sans la recopier. Le service legacy
(`MCP_PROTOCOL_MODE=legacy`) ne la lit jamais. Derrière le proxy stdio, le proxy
et le backend HTTP partagé en ont tous deux besoin : le proxy ne déclare
l’élicitation au backend que si son propre client amont la déclare, et le
backend ne demande que s’il est lui-même activé. Un backend lancé par le proxy
hérite de l’environnement du proxy ; un backend partagé déjà lancé garde le
sien. En mode dual, `obsidian_runtime_status` indique le mode du processus qui
sert dans `capabilityManifest.applyConfirmation` ; les réponses legacy n’ont pas
ce champ.

La question arrive après la vérification de la référence de plan, de la clé
d’idempotence, de la preuve de projection scellée et de la politique
d’écriture, puis d’une lecture sans effet qui vérifie que la note a encore ses
octets initiaux scellés. Elle arrive avant toute transition du journal et tout
appel Atomic Write. Elle nomme la cible, les types d’opérations, les clés de
frontmatter modifiées, le `planRef` et un préfixe d’empreinte ; elle ne contient
jamais le texte scellé. Le formulaire n’a aucun champ : la réponse est
l’acceptation, le refus ou l’annulation du client. Comme le message nomme un
seul plan, un hôte qui mémorise un « toujours autoriser » par message
n’accepte de nouveau que ce même plan.

| Réponse | Résultat |
| --- | --- |
| accept | Le plan scellé exact est appliqué sous le CAS habituel ; le reçu ajoute `confirmation: "elicited"` |
| decline | `apply_confirmation_declined`, rien n’est écrit |
| cancel | `apply_confirmation_cancelled`, rien n’est écrit |
| réponse absente, expirée, altérée ou d’un autre plan, ou acceptation sans la capacité déclarée | `apply_confirmation_invalid`, rien n’est écrit |
| erreur du client, erreur de relais ou délai dépassé | `apply_confirmation_unavailable`, rien n’est écrit |
| note modifiée depuis le plan | `apply_confirmation_target_changed`, pas de question, rien n’est écrit |
| sans Obsidian, Sync en cours ou preuve Sync périmée | `headless_markdown_sync_running_retry` ou `upstream_sync_write_blocked`, pas de question, rien n’est écrit |

Les refus sont des erreurs avec `mutationMayHaveApplied: false`, jamais des
succès. Le plan reste `planned` : l’appliquer de nouveau repose la question.
Après `apply_confirmation_target_changed`, appeler `status` puis replanifier.
Un plan déjà commité ou en cours d’application n’est pas redemandé ; un refus
tardif pour ce plan reste refusé. Une requête qui porte une réponse n’est
jamais traitée comme un nouvel apply, même sans la capacité ou quand le saut
ne peut pas la transporter. Sans réponse du client, la question expire au bout
de dix minutes et rien n’est écrit.

`confirmation: "elicited"` signifie que le client a répondu accept. Un hook de
l’hôte ou une politique d’approbation automatique peut répondre sans rien
afficher : ce n’est donc pas la preuve qu’une personne a cliqué. La
confirmation ne remplace jamais le sceau, le CAS ni la politique d’écriture ;
elle confirme seulement le plan désigné par son empreinte.

En protocole `2026-07-28`, la question est un résultat `input_required` avec un
`requestState` protégé en intégrité ; en `2025-11-25`, le serveur envoie un
`elicitation/create` classique dans le même appel. Le proxy stdio relaie les
deux : son saut vers le backend est toujours en `2026-07-28` ; il transmet
l’échange tel quel à un client amont `2026-07-28` et pose lui-même la question
à un client amont `2025-11-25`. Dans les deux cas, une erreur devient un refus
fermé, jamais le texte propre de l’hôte.

Vérification manuelle dans un hôte (coffre de test synthétique uniquement,
jamais un vrai coffre) :

1. Lancer le proxy avec les deux valeurs ci-dessus et un backend neuf.
2. Planifier un `append_body` sur une note canari jetable.
3. L’appliquer : l’hôte affiche la question. Choisir Refuser. Attendu :
   `apply_confirmation_declined` et une note inchangée.
4. Appliquer de nouveau le même plan et choisir Accepter. Attendu :
   `committed`, `confirmation: "elicited"` et exactement le texte scellé ajouté.

## Outils directs de compatibilité

Quand le quartet P4 complet est disponible, les profils live curatés le
préfèrent et masquent `obsidian_update_note` et `obsidian_search_replace`.
Le profil explicite `full` et les fallbacks headless conservent ces outils
directs, sans leur attribuer de reçu durable ni de garantie CAS.

## Canary live dans Pilot 2

Exécuter le canary live uniquement sur une note Markdown jetable existante du
coffre Pilot 2 ouvert. La commande exige le nom du coffre, la clé Local REST
API, la confirmation explicite et le commit candidat exact sur 40 caractères :

```powershell
$env:OBSIDIAN_TEXT_PATCH_CANARY_PATH="Canary/modified-time-settlement.md"
$env:OBSIDIAN_TEXT_PATCH_CANARY_VAULT="operon-bridge-pilot-vault-2.5.0"
$env:OBSIDIAN_TEXT_PATCH_CANARY_CONFIRM="I_UNDERSTAND_THIS_NOTE_WILL_BE_TEMPORARILY_PATCHED"
$env:OBSIDIAN_TEXT_PATCH_CANARY_EXPECTED_COMMIT="<SHA exact du candidat>"
$env:OBSIDIAN_API_KEY="<clé Local REST API>"
$env:MCP_WRITE_MODE="full"
npm run smoke:governed-text-patch-live
```

Le canary vérifie les quatre outils, append/prepend/remplacement littéral du
corps, un conflit de plan périmé, le settlement dynamique de la date de
modification et une restauration octet pour octet. Le nom de propriété est lu
depuis le contrat Atomic Write live ; il n'est jamais codé en dur. Le plugin de
date supporté est désactivé seulement pendant une restauration CAS directe,
verrouillée par le binding backend Atomic Write déjà attesté, puis réactivé et
contrôlé. La restauration ne crée pas un nouveau plan gouverné après retrait du
rôle dynamique de settlement.

Le script affiche le répertoire exact de récupération avant la connexion. Le
backup privé et le journal vivent dans le dossier temporaire du système. Les
logs runtime vivent dans la frontière ignorée par Git
`logs/governed-text-patch-live/`, imposée par la configuration du serveur. En
cas de succès, ou d'échec géré avant toute mutation, ces répertoires privés
sont supprimés. Si la restauration exacte de la note ou de l'état du plugin ne
peut pas être prouvée, ils sont conservés et leurs chemins exacts sont
affichés. La preuve JSON expurgée est écrite dans le dossier temporaire du
système et son chemin exact est affiché. La perte de réponse est couverte par
les tests déterministes du runtime, car le canary stdio live n'expose pas
d'injecteur de perte de réponse.

## Retour rapide et certification

`apply` et `recover` acceptent `completionMode: deferred | verified` (défaut :
`deferred`). Un CAS avec dates automatiques peut rendre `applying`,
`postflight.status: pending` et `postflight.checkAfter` sans `afterProof`.
Appeler `status` à partir de cette échéance ; seul `committed` avec `verified`
certifie le résultat. Le mode `verified` attend la même fenêtre complète.
L’attente reste durable après redémarrage et ne provoque pas de second CAS.
Voir le [contrat commun des modes](governed-note-replacement.fr.md#modes-de-retour-pour-note-corps-et-frontmatter).


## Plan combiné corps et frontmatter

`obsidian_text_patch_plan` accepte désormais `frontmatterOperations` en option,
avec les mêmes `set` / `delete` structurés que la projection frontmatter. Le
compilateur applique le patch du corps, puis le patch YAML sur ce résultat,
et scelle UNE note suivante avec UN CAS et UNE observation des dates. Les
deux politiques d'écriture et la protection des dates s'appliquent. Un échec
YAML ou un conflit refuse l'ensemble ; aucune moitié du patch n'est appliquée.

La preuve distingue les plages du corps (coordonnées de chaque opération) et
celles du frontmatter (entrée = sortie du compilateur corps). `composition` lie les
hash intermédiaire et final. Hors de ces plages, les octets sont préservés. Les écarts
de type sont des avertissements.

## Taille des reçus et diagnostic

Les quatre outils acceptent `responseMode: compact | detailed`. Le défaut
`compact` conserve références/digests,
état, permissions, postflight et `checkAfter`, sans les longues preuves de
plages. `detailedReceipt` indique l'appel status permettant de relire toute
la preuve. Un reçu compact pending ne certifie jamais la réussite.

`diagnostics: true` ajoute des durées par appel serveur : statut du Bridge,
lecture de note, lecture préalable au CAS, CAS atomique et rafraîchissement du
cache. Les durées excluent le transport client et ne sont pas persistées dans
l'intention scellée. Les appels concurrents ont des compteurs isolés.

## Représentation exacte après FDM

Seule une ligne de date de modification qualifiée peut différer. Une dérive
de représentation, même sur une clé ciblée, ou du corps reste non vérifiée.
Le signal FDM ne remplace pas cette comparaison exacte.

## Préparation des notes sans date de création

Avant de sceller un nouveau plan, le runtime peut demander au Bridge de dater une note sans propriété de création. Le Bridge exige les écritures autorisées, FDM chargé et actif et sa commande `frontmatter-date-manager:update-timestamps-current-file`. Il ouvre uniquement la note ciblée dans un onglet temporaire, vérifie le hash et l’identité du coffre, puis appelle cette commande. FDM produit toutes les valeurs de `création` et `modification` ; le MCP n'écrit jamais de date dans la note. Il compare les valeurs écrites par FDM à la stat du fichier observée par le Bridge juste avant la commande.

Après datation, une nouvelle lecture sert de source au compilateur et au CAS. Le reçu durable, y compris en mode compact, contient `datePreparation` et « Note datée par le gestionnaire de dates avant le plan. ». La préservation du frontmatter et du corps annoncée par le patch se mesure à partir de cette source datée. Le patch demandé attend toujours `apply` ; la datation peut donc précéder son autorisation d’application.

### Preuve des dates écrites par FDM

FDM 1.6.0 écrit une création manquante à partir de la date de création du fichier (`file.stat.ctime`) et une modification manquante à partir de sa date de modification (`file.stat.mtime`), en heure locale du processus Obsidian. Une création est donc en général antérieure au plan, parfois de plusieurs années. Atomic Write Bridge 0.9.2 renvoie, avec le contenu daté, `datePreparation.fileStat` : `ctimeMs`, `mtimeMs`, le décalage UTC propre à chaque horodatage et `observedAtMs`, l'horloge du Bridge au moment de la capture. C'est la stat observée juste avant la commande, pas une copie de la valeur lue par FDM quelques millisecondes plus tard. Le Bridge refuse la préparation si `ctime` change entre la lecture de la source, la commande et la fin de l'observation.

Le MCP vérifie chaque date selon son rôle, pour les quatre outils de plan (patch de texte, patch de frontmatter, remplacement de note, lignes de Base) :

- une création ajoutée doit être exactement le rendu local de `ctimeMs` avec son propre décalage (`yyyy-MM-dd'T'HH:mm` ou `…:ss`), et `ctimeMs` ne doit pas dépasser `observedAtMs` ; aucune fenêtre temporelle n'est admise pour une création ;
- une création existante doit rester identique à l'octet près ;
- une modification ajoutée ou changée doit être le rendu local de `mtimeMs` (si `mtimeMs` ne dépasse pas `observedAtMs`) ou tomber dans la fenêtre de la requête, entre l'envoi et la relecture du MCP ; cette fenêtre, qui dépend de l'horloge du MCP et du décalage courant, qualifie le moment de l'écriture, pas sa provenance ;
- tous les autres octets, hors lignes de dates qualifiées et conversion de fins de ligne annoncée, restent inchangés.

Si le Bridge annonce `datePreparation.fileStatProvenance` mais que la preuve manque, porte une version inconnue, sort de la plage représentable (millisecondes à partir de 1973, années à quatre chiffres) ou a un décalage non entier ou au-delà de ±840 minutes, la préparation est refusée après envoi, le verrou reste et rien n'est rejoué ; le MCP ne revient jamais à l'ancien contrôle.

Un Bridge qui n'annonce pas `fileStatProvenance` (0.9.1 ou antérieur) ne peut pas prouver une création ajoutée. Une note qui a besoin d'une préparation est alors refusée avant tout verrou ou envoi, avec `date_preparation_bridge_upgrade_required` et `mutationMayHaveApplied: false` : rien n'a été modifié et la note n'est pas verrouillée. L'agent appelant demande au propriétaire du coffre de mettre à jour l'Atomic Write Bridge en 0.9.2 ou plus, puis relance le plan ; il ne réessaie pas avant. Les notes qui ont déjà leur date de création et les notes hors gestion des dates restent utilisables avec un Bridge plus ancien.

Quand le Bridge annonce qu’aucun plugin de dates n’est actif, aucune date n’est exigée, préparée ni promise : la note est modifiée telle quelle. Un plugin de dates actif qui ne peut pas dater la note, ou une commande absente, donne un refus `atomic_write_creation_property_missing`. Des réglages impossibles à vérifier après une écriture sont refusés avec `unsupported_date_property_configuration` avant que la note change, et `obsidian_runtime_status` annonce l’écriture de notes `blocked`. Un Bridge qui n’annonce pas les plugins de dates ne permet pas d’exclure une date ajoutée après l’écriture : une note sans date de création protégée est refusée avec `date_preparation_bridge_upgrade_required`. Après l’envoi à FDM, un échec ou une preuve insuffisante renvoie `date_preparation_unverified` et `mutationMayHaveApplied: true`. Quand le Bridge a répondu et qu'une vérification a échoué, l'erreur publique porte aussi `preparationCheck`, une sous-cause fermée sans chemin ni valeur : `fresh_read_mismatch`, `non_date_drift`, `created_drift`, `created_missing_or_duplicate`, `created_provenance_mismatch`, `modified_provenance_mismatch`, `provenance_missing_or_invalid`, `format_unqualified` ou `unclassified`. L'agent la signale à l'utilisateur et suit la [procédure pour les notes verrouillées par une préparation des dates](administrative-closure.fr.md#notes-verrouillées-par-une-préparation-des-dates) ; il ne relance jamais le plan en boucle. Le serveur journalise la même sous-cause en avertissement, sans chemin ni valeur. Un verrou durable empêche une autre préparation ou un autre plan sur cette cible, même après redémarrage, tant que cette préparation peut encore agir. Le premier plan envoyé une fois que le Bridge prouve qu'aucun effet ne peut encore arriver (une minute après la fin de l'effet, ou Obsidian relancé) lève ce verrou ; `obsidian_operation_close` avec `datePreparationPaths` fait de même dans les profils `operational` et `full`. Si la préparation a normalisé le frontmatter, le reçu nomme ce qui a changé dans `datePreparation.frontmatterNormalization` (`reformattedProperties`, `movedProperties`, `removedBlankLines`, `lineEndings`), avec les empreintes source et préparée. Si la datation devait supprimer des commentaires ou changer le texte d’une valeur, le plan est d’abord refusé avec `date_preparation_would_remove_comments` ou `date_preparation_would_change_values`, et la note reste intacte. Aucun patch n’est scellé sur un état incertain.

Le verrou reste tenu jusqu’au scellement du plan demandé. Si la préparation
vérifiée a réussi mais que la compilation ou l’admission échoue ensuite, la
réponse `date_preparation_completed_plan_unverified` annonce `datePreparation`
et invite à relire la note et les opérations en attente, sans exposer le
contenu ni les diagnostics du parseur.

Cette préparation exige le Bridge candidat et le MCP candidat ensemble. Les noms de dates viennent des réglages actifs du coffre. Les autres gestionnaires, les configurations multiples ou désactivées restent refusés pour la préparation automatique. Les notes déjà datées gardent leur protection et leur CAS. Un remplacement complet recopie uniquement les valeurs de dates observées après FDM ; il ne permet aucune modification des clés protégées demandée par le client.

### Modèles et dossiers hors gestion des dates

Aucune date n'est exigée ni préparée sous `X/Modèles/**`, dans le dossier `templates_folder` de Templater, ni dans un chemin exclu par `filterRules` de FDM. Les réglages chargés font foi ; si le plugin est déchargé, le Bridge lit son fichier de configuration dans le `configDir` du coffre. Les règles FDM 1.6.0 sont évaluées dans l'ordre avec Picomatch POSIX, commentaires, exclusions, exceptions `!` et limites de dossiers. Une note ordinaire reste soumise à la préparation par FDM.

Le reçu indique `datePreparation.kind: outside-date-management` et « Note hors gestion des dates. ». Le plan, le hash CAS et la relecture restent obligatoires. Aucune tolérance aux changements de dates après écriture n'est accordée à ces fichiers. Les clés protégées explicitement configurées restent immuables : cette exception n'autorise pas un agent à inventer une date.

FDM réagit aussi aux modifications du coffre après le CAS. Pour qu'un modèle Templater ne soit pas daté par cette réaction, même si son dossier manque dans `filterRules`, le Bridge ajoute une exclusion en mémoire autour de `shouldFileBeIgnored` de FDM. Elle ne change ni sa configuration ni ses fichiers, délègue les notes ordinaires à FDM et est retirée au déchargement du Bridge. Ce raccord est testé avec l'API de FDM 1.6.0 ; un autre gestionnaire n'est pas qualifié. Le reçu `verified` n'est émis que pour l'état relu, pas pour une garantie contre une modification ultérieure indépendante.

Pendant la datation et la fermeture de l'éditeur natif, la préparation accepte uniquement un corps identique après conversion CRLF → LF pour la comparaison. Cela couvre CRLF ↔ LF et les fichiers mixtes CRLF/LF ; les retours CR isolés, caractères, espaces et nombres de sauts de ligne restent significatifs. Toute autre différence du corps ou des propriétés hors dates reste un conflit. Si le corps final diffère seulement par ses fins de ligne, le reçu durable et compact porte `lineEndingsNormalized: true` et « fins de ligne normalisées par Obsidian pendant la datation ». Le MCP ne réécrit pas les fins de ligne : le plan se scelle sur la relecture fraîche exacte après datation et fermeture, et le CAS conserve son hash exact. Une requête expirée en file ne lance jamais FDM ; avant la commande, le Bridge exige aussi un budget restant pour sa stabilisation. L'onglet temporaire est toujours détaché, même si l'utilisateur a changé de focus ; seul le rétablissement du focus précédent reste conditionnel.
