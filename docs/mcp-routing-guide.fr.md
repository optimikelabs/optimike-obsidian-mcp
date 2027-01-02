# Guide de routage MCP

Version anglaise : [mcp-routing-guide.md](mcp-routing-guide.md)

Docs liées : [README](../README.fr.md), [Profils de surface d’outils](tool-surface-profiles.fr.md),
[Guide d’exploitation](../OPERATIONS.fr.md), [Matrice des capacités runtime](runtime-capability-matrix.fr.md),
[Profil serveur headless](headless-server-profile.fr.md) et
[Racines documentaires externes](external-roots-setup.fr.md)

![Parcours de décision pour router le travail agentique dans Optimike Obsidian MCP](assets/readme/routing-guide.fr.svg)

Ce guide aide les agents à choisir la bonne couche et l’outil canonique pour travailler avec Obsidian.

## Choisir d’abord la surface exposée

Runtime et profil d’outils sont deux décisions indépendantes :

- le runtime (`live`, `hybrid`, `headless-*`) définit ce que le backend peut fournir en sécurité ;
- le profil (`standard`, `authoring`, `tasks`, `full`) définit ce que le client voit avant `tools/list`.

Pour une nouvelle intégration, préférer `standard` pour le travail général sur le
coffre, `authoring` pour Bases/Canvas/tags et `tasks` pour Operon. `full` reste la
surface complète et d’administration explicite. Voir
[Profils de surface d’outils](tool-surface-profiles.fr.md).

## Décision par défaut

| Besoin                                                                      | Utiliser                                        | Pourquoi                                                                |
| --------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------- |
| Lire, lister, rechercher, recherche sémantique                              | Profil `standard`                               | Petite surface généraliste avec routage canonique lecture/écriture.     |
| Workflows Operon ou Markdown Tasks                                          | Profil `tasks`                                  | Contrat Operon complet + outils Markdown compatibles Tasks.             |
| Filtres, tris, colonnes ou vues d’une Base existante | Profil `standard` | La famille gouvernée `bases_config_patch_*` est dans le profil par défaut. |
| Nouvelles Bases, lignes de Base, tags ou Canvas                             | Profil `authoring`                              | Ajoute les surfaces d’authoring sans toute l’administration.            |
| Lire un document explicitement configuré hors du coffre                     | `full` + outils external-roots                  | Les racines externes sont spécialisées et default-deny.                 |
| Diagnostiquer un move externe planifié sans casser les liens ÉLYSIA         | `full` en stdio local                           | Inventaire, plan durable et reçu redacted ; mutation désactivée.        |
| Comportement Obsidian complet, commandes, active file, Bases via plugin     | `live` ou `hybrid` avec Obsidian Desktop ouvert | Seul runtime avec sémantique Desktop/plugin.                            |
| Serveur backend sûr au-dessus d’un coffre synchronisé                       | `headless-readonly` d’abord                     | Pas besoin de Desktop et aucun risque d’écriture.                       |
| Écritures Markdown/frontmatter/tags/admin bornées sur copie ou coffre dédié | `headless-filesystem`                           | Sécurité de chemins, dry-run par défaut et préconditions.               |
| Édition fichier directe ponctuelle hors contrat MCP                         | Outils filesystem                               | L’agent porte alors tous les garde-fous.                                |
| Actions ou diagnostics app-native Obsidian                                  | Obsidian CLI                                    | Plan de contrôle Desktop/app, pas headless strict.                      |
| Savoir écrire Markdown, Bases ou Canvas Obsidian                            | Skills ou docs de format Obsidian               | Les skills enseignent les conventions sans exécuter les opérations MCP. |

## Couverture de la recherche textuelle

`obsidian_global_search` dispose de 40 secondes par appel en mode live et avec
le cache partagé.
Si la recherche en direct n’a pu examiner aucune note après 30 secondes,
elle utilise le temps restant pour interroger le cache partagé, quand
celui-ci est configuré. Le champ `source` indique quel moteur a fourni
les résultats.

Si le délai expire avant l’examen du premier candidat, l’outil renvoie
`TIMEOUT`. Si tous les candidats sont illisibles, il renvoie
`SERVICE_UNAVAILABLE`. Réessayer plus tard ou limiter la recherche à un dossier.
Une recherche complète sans correspondance reste un succès. Si
`coverage.partial` vaut `true`, une page vide ne permet pas de conclure
que le coffre ne contient aucune correspondance.

Dans une regex, `^` et `$` désignent le début et la fin de chaque ligne, en
live, avec le cache partagé comme en mode headless. Pour viser seulement le
début ou la fin de la note, écrire `(?<![\s\S])` ou `(?![\s\S])`.

En live, la recherche lit les notes dans le dossier du coffre quand le serveur
tourne sur la même machine qu’Obsidian, que `OBSIDIAN_VAULT` désigne le coffre
ouvert et que le pont Atomic Write est activé. Le pont prouve alors que ce
dossier est bien le coffre ouvert. La recherche relit à chaque appel toutes les
notes du périmètre, sans index : elle renvoie donc le texte présent sur le
disque. Dans tous les autres cas, y compris un coffre qui contient des liens
symboliques, ou dont le chemin passe par un lien ou par un nom court de Windows
(`DOCUME~1`), la recherche passe par Obsidian. Dans les deux cas, un texte tapé
dans Obsidian est trouvé une fois la note enregistrée par Obsidian, quelques
secondes plus tard.

Quand la recherche en live lit le dossier du coffre, elle examine toutes les
notes Markdown du périmètre, sans limite de nombre. Au bout de 20 secondes, ou
si les extraits de la page demandée prenaient trop de mémoire, elle s’arrête et
renvoie ce qu’elle a trouvé comme résultat partiel. Le serveur lit le dossier
pour deux recherches à la fois ; les autres attendent leur tour.

Quand la recherche en live passe par Obsidian, elle examine au plus 1 000
candidats dans le périmètre.
Avec le cache partagé, elle examine les candidats dans le temps imparti et
conserve au plus 1 000 notes correspondantes. Un cache vide ou en erreur peut
relancer une actualisation partagée pendant la recherche. Cette actualisation
peut se terminer après l’échéance de la requête.

Si une limite est atteinte ou si un candidat est illisible,
`coverage.partial` vaut `true`. `coverage` indique
la raison, la phase et le nombre de candidats découverts et examinés. Les
totaux, le tri et les pages portent alors sur les seuls résultats collectés.
Si une limite est atteinte, préciser `searchInPath` ou la requête. L’inventaire
d’un déplacement externe refuse les résultats partiels.

## Outils directs, de compatibilité et gouvernés

Quand plusieurs outils touchent le même domaine, ils ne sont pas
interchangeables. Appliquer cette priorité :

| Intention                                          | Outil préféré                                             | Limite de la voie directe ou de compatibilité                                                                                  |
| -------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Similarité sémantique                              | `smart_semantic_search`                                   | C’est le seul nom enseigné aux nouveaux agents et exposé dans les profils modernes.                                            |
| Lecture de tâches gérées par Operon                | `operon_list_tasks`, `operon_query_tasks`                 | `list_all_tasks` et `query_tasks` inspectent le Markdown compatible Obsidian Tasks.                                            |
| Remplacement complet d’une note Markdown existante | `obsidian_read_note`, puis `obsidian_note_replace_plan` avec le `sha256` lu dans `expectedBeforeSha256`, puis apply/status/recover | L’overwrite de `obsidian_update_note` ne fournit ni reçu durable ni récupération du plan exact. |
| Cocher ou décocher une case ordinaire | `obsidian_text_patch_plan` avec `complete_task` | Une tâche Operon passe par `operon_transition_task`. |
| Append, prepend ou remplacement littéral du corps  | `obsidian_text_patch_plan`, puis son cycle associé        | L’update/search-replace direct reste un fallback de compatibilité ou création sans reçu durable.                               |
| Set/delete du Frontmatter de premier niveau        | `obsidian_frontmatter_patch_plan`, puis son cycle associé | `obsidian_manage_frontmatter` reste utile pour la lecture, la compatibilité ou quand la projection gouvernée live est absente. |
| Set/delete d’une formule Base nommée               | `bases_formula_patch_plan`, puis son cycle associé        | `bases_upsert_config` reste une voie whole-config de compatibilité.                                                            |
| Santé des formules Base ou fonctions disponibles   | `bases_check`, `bases_functions` (moteur d’Obsidian, live seulement) | `obsidian_validate_format` vérifie la structure d’une Base, pas l’évaluation des formules.                          |
| Mutation d’un graphe JSON Canvas existant          | `obsidian_canvas_patch_plan`, puis son cycle associé      | `obsidian_manage_canvas` est un helper filesystem headless direct sans recovery durable.                                       |
| Filtres, propriétés, résumés ou vues d’une Base     | `bases_config_patch_plan`, puis son cycle associé         | `bases_upsert_config` reste une voie whole-config de compatibilité désactivée par défaut.                                      |
| Nouvelle Base (`.base`) dans un coffre live         | `bases_create_plan`, puis apply/status                    | `bases_create` n’écrit que par l’interrupteur historique désactivé par défaut ; il reste pour la validation et le headless.    |
| Nouveau Canvas JSON dans un coffre live             | `obsidian_canvas_create_plan`, puis apply/status          | `obsidian_manage_canvas` ne crée qu’en `headless-filesystem`.                                                                  |

Les voies directes update note et search/replace restent disponibles dans
`full`, dans les fallbacks headless et tant que le quartet gouverné est
incomplet. Les profils live curatés les masquent dès que le quartet text-patch
complet est enregistré. Les mutations directes de tags restent séparées et ne
produisent pas de reçu durable. Les mutations filesystem headless sont des
fallbacks bornés pour une copie ou un coffre dédié ; elles ne garantissent pas
la sémantique Desktop/plugins.

Le serveur expose la même priorité concise via la ressource MCP
`optimike://guides/tool-routing`. Un client peut la lister et la lire sans
ajouter un nouvel outil de mutation appelable.

## Séquence gouvernée

Pour chaque famille gouvernée :

1. Appeler une seule fois le `*_plan` du domaine avec une clé d’idempotence contrôlée par l’appelant.
2. Examiner le reçu et conserver son `planRef` opaque.
3. Appeler le `*_apply` correspondant avec la même clé.
4. Après timeout ou perte de transport, appeler `*_status` en premier.
5. Appeler `*_recover` uniquement lorsque le reçu autorise la récupération de ce plan exact.

Si le client a perdu la référence opaque elle-même, appeler
`obsidian_list_pending_operations`. Router les champs `operationKind` et
`nextAction` retournés vers la famille métier correspondante ; le cockpit
n'exécute pas l'action et n'est pas une API générique d'opération.

Un profil expose toujours la famille complète `plan → apply → status → recover`
ou aucune de ses opérations. Le profil qui a créé le plan ne devient jamais son
autorité de récupération.

## Après un refus

Un appel d’outil refusé avec `isError: true` dit quoi faire ensuite, dans
`error.details`, à côté de `reasonCode` (exceptions plus bas) :

| Champ                    | Sens                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `nextAction`             | Ce qu’il faut faire maintenant, dans la liste fermée ci-dessous.                                                                     |
| `retryable`              | Indique si la même requête, renvoyée, peut réussir.                                                                                  |
| `mutationMayHaveApplied` | `true` si cet appel a pu modifier le coffre, ou si rien ne prouve le contraire. Une récupération refusée répond toujours `true`. |

| `nextAction`   | À faire                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `retry`        | Renvoyer la même requête après une courte attente.                                                                                   |
| `fix_request`  | Corriger la requête. La même serait refusée de nouveau.                                                                              |
| `reread_state` | Relire d’abord le statut de l’opération, puis la cible. Replanifier seulement si ce statut montre que rien n’a été appliqué : jamais après `committed`, ni tant que le résultat reste incertain. |
| `ask_person`   | S’arrêter et demander à une personne : il faut un réglage, un accord, Obsidian Desktop ou une réparation.                            |
| `stop`         | Ni un nouvel essai ni une correction ne feront aboutir cette requête. Signaler le refus.                                             |

Suivre `nextAction` quand il diffère de `retryable`. Par exemple,
`revision_conflict` peut porter `retryable: true` et `nextAction: reread_state` :
l’écriture peut réussir, mais seulement après une nouvelle lecture. Quand
`mutationMayHaveApplied` vaut `true`, `nextAction` vaut toujours `reread_state`
ou `ask_person`.

Une récupération refusée (`*_recover`, `operon_recover_mutation`) ne prouve rien
sur l’écriture qu’elle devait régler. Elle répond toujours
`mutationMayHaveApplied: true`, même quand le refus précède tout travail de
récupération. `false` sur un statut ou une lecture ne concerne que cet appel, pas
une écriture antérieure.

Un refus sans `reasonCode` public porte aussi ces trois champs. Quelques refus
n’ont pas d’objet `details` et les portent à côté du code d’erreur.

Exceptions :

- `OUTCOME_UNKNOWN`, renvoyé par le proxy stdio après une connexion perdue, garde
  son propre `nextAction` : le nom de l’outil de statut à appeler.
- Les reçus (`plan`, `apply`, `status`, `recover`) et les résultats de clôture
  gardent leurs propres valeurs de `nextAction`.
- Les reçus de mutation Operon avec `ok: false` (`conflict`, `outcome-unknown`)
  arrivent avec `isError: false` et n’ont pas de `nextAction`. Suivre leurs champs
  `status`, `retryable` et `mutationMayHaveApplied`. Après `outcome-unknown`, relire
  la tâche et les récupérations en attente avant toute autre écriture.
- Les erreurs HTTP renvoyées avant l’exécution d’un outil ne portent pas
  `nextAction`.

## Validation de format

Utiliser `obsidian_validate_format` avant une écriture risquée ou du contenu généré :

- `kind: markdown` vérifie frontmatter YAML, tags, wikilinks, embeds, callouts et code fences ;
- `kind: base` vérifie YAML `.base`, views, références de formules et formes courantes ;
- `kind: canvas` vérifie JSON Canvas, nodes, edges, IDs, géométrie et références d’edges ;
- `kind: auto` infère depuis l’extension de `filePath`.

Quand Obsidian est ouvert avec Atomic Write Bridge 0.10.0 ou plus récent, le
Markdown est aussi vérifié dans le coffre, à l’intérieur d’Obsidian :

- liens et embeds qui ne mènent à aucun fichier (`link-unresolved` en
  avertissement : la note peut être créée plus tard ; `embed-unresolved` en
  erreur), et liens vers un titre ou un identifiant de bloc absent de la cible
  (`link-heading-missing`, `link-block-missing`, erreurs) ;
- types de callout : ceux d’Obsidian et ceux que définissent le thème et les
  snippets CSS (sélecteurs `data-callout`, partiels compris). Un type inconnu
  reste un avertissement, car Obsidian l’affiche comme une note, avec au plus
  trois suggestions proches. Il remplace l’avertissement fondé sur la liste
  fixe, qui signalait les callouts des thèmes ;
- valeurs des propriétés selon les types déclarés dans le coffre (date,
  datetime, nombre, case à cocher, liste) : `property-type-mismatch`, erreur.

Avec `content` et un `filePath`, seuls les problèmes que le contenu ajoute au
fichier actuel sont signalés ; avec `filePath` seul, tout le fichier est
vérifié. Les constats du coffre portent `line`, `target` (le lien, le type de
callout ou le nom de propriété, jamais la valeur d’une propriété) et, pour une
propriété, `declaredType`. `vaultCheck` indique si la vérification a eu lieu
(`checked`) ou non (`not_checked` avec une raison) ; sinon, les vérifications
statiques restent et `limitations` indique `not checked against the vault`.
Les liens Markdown standard (texte entre crochets, cible entre parenthèses) ne sont pas vérifiés.

Pour un Canvas existant en live/hybrid, préférer
`obsidian_canvas_patch_plan → apply → status/recover`. Le compilateur gouverné
borne les intentions, préserve les valeurs inconnues, valide le graphe final et
applique via le gate CAS Canvas séparé d’Atomic Write Bridge 0.4.0.

Utiliser `obsidian_manage_canvas` seulement comme helper direct en
`headless-filesystem` pour valider, créer, ajouter un nœud texte ou connecter des
nœuds. Le dry-run reste le défaut pour les opérations d’écriture.

## Routage documentaire externe

Un lien Obsidian vers un fichier local n’autorise pas l’accès à ce fichier.
Employer les outils external-roots uniquement lorsque l’opérateur a explicitement
configuré un identifiant logique et choisi la surface spécialisée `full`.

Workflow agent :

1. Appeler `external_runtime_status` ou `external_roots_list` ; ne jamais déduire une racine depuis un chemin physique trouvé dans une note.
2. Employer `external_list` et `external_stat` avec l’identifiant et un chemin relatif à la racine.
3. Employer `external_read` uniquement pour du texte UTF-8 borné.
4. Pour un PDF ou un document Office, demander explicitement `external_handoff` :
   - le stdio local retourne un `local_path` temporaire vérifié ;
   - le HTTP direct authentifié peut retourner un `http_ticket` opt-in, réclamé une seule fois avec la même identité bearer.
5. Conserver comme provenance l’identifiant logique, le chemin relatif, la taille et le SHA-256. Ne jamais persister le chemin temporaire ni le ticket.

Pour un move gouverné par ÉLYSIA :

1. vérifier que le lien `file:///` cliquable possède l’identité canonique adjacente `external-ref:<rootId>::<chemin-relatif-encode>` ;
2. employer `external_references_scan`, puis `external_move_plan` ;
3. s’arrêter si `manualReview` n’est pas vide ; ne jamais réparer automatiquement une occurrence historique ou ambiguë ;
4. examiner `external_move_status` comme diagnostic ; tant que la frontière
   fail-closed est active, il retourne `readyToApply: false` et
   `native_handle_relative_mutation_unavailable` ;
5. ne pas appeler `external_move_apply` ni `external_move_rollback` : apply,
   rollback et récupération mutante automatique sont désactivés sur toutes les
   plateformes jusqu’à l’existence d’une primitive native handle-relative
   auditée.

Ce workflow diagnostique est réservé au stdio local. Il planifie un fichier
régulier et une cible absente dans un dossier parent existant. Une future
primitive auditée devra établir ses propres garanties de move sans écrasement et
de réparation de note par hash exact ; le design hard-link/unlink retiré n’est
pas exécutable. Les remplacements de note complète via Local REST n’imposent pas
`If-Match` et ne peuvent pas autoriser une mutation externe.

Toute opération external-root en HTTP direct exige `external:read`. Le HTTP
distant reste pilote derrière un proxy TLS et des contrôles réseau revus. Le
HTTP direct refuse scan de références, plan/status de move, apply et rollback ;
un ticket d’artefact autorise uniquement le téléchargement.

## Ce que le headless valide mais ne garantit pas

La validation headless attrape les erreurs locales de format. Elle ne rend pas
Obsidian, ne charge pas les plugins communautaires, n’évalue pas le comportement
exact de l’UI Bases, n’exécute pas les formules, ne résout pas les backlinks via
l’index interne Obsidian et ne confirme pas le layout visuel Canvas.

## Règle pratique pour agents

1. Choisir le profil serveur le plus étroit qui contient le domaine nécessaire.
2. Valider le contenu généré avec `obsidian_validate_format`.
3. Si le comportement Desktop/plugin compte, utiliser `live` ou `hybrid` avec Obsidian ouvert.
4. Sur backend, commencer par `headless-readonly`.
5. Activer `headless-filesystem` seulement sur copie ou coffre dédié avec rollback.

Il n’existe volontairement aucune surface publique générique `operation_*`.
