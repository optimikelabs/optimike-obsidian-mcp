# Profil serveur headless

Version anglaise : [headless-server-profile.md](headless-server-profile.md)

Documentation liée : [Pilote Linux headless multi-client](headless-multiclient-pilot.fr.md)

Docs liées : [README](../README.fr.md), [Guide d’exploitation](../OPERATIONS.fr.md), [Matrice des capacités runtime](runtime-capability-matrix.fr.md), [Guide de routage MCP](mcp-routing-guide.fr.md)

Ce profil sert à valider un serveur dédié ou une copie Sync. Il garde une posture stable : lecture seule d’abord, écritures guarded seulement après preuve du profil en lecture seule.

## Sélection Bases sur disque

Sans Obsidian, `bases_query` relit la Base et son inventaire directement dans
le coffre configuré en modes `headless-readonly`, `headless-guarded` et
`headless-filesystem`. La sélection suit le gestionnaire natif `base:query`
utilisé par le Bridge Bases en mode live. Seuls les fichiers Markdown, y compris
les extensions `.MD` en majuscules, peuvent figurer dans les résultats.
L’interface Bases peut aussi afficher des pièces jointes. Donner le chemin
relatif exact du fichier `.base` et, si nécessaire, le nom exact de la vue.
Sans nom, la première vue est utilisée. La liste et le schéma suivent leur
parcours habituel.

Le cache partagé ne sert jamais de lignes de Base. Une réponse porte la page,
le total et les valeurs exacts du sélecteur, ou un refus. Une requête que le
sélecteur ne peut pas prouver renvoie `base_query_requires_obsidian`. En
`headless-readonly`, définir `OBSIDIAN_HEADLESS_BASES_SELECTION=true` pour
recevoir à la place le refus propre au sélecteur,
`base_row_selection_requires_desktop`.

Le sélecteur accepte les vues de type table, les comparaisons de chemin et
d’extension, `file.inFolder()`, `file.path.startsWith("…")` et
`file.hasProperty("…")` avec un argument littéral, ainsi que les tests simples
d’égalité et d’inégalité sur des propriétés. Le test de présence respecte la
casse de la clé, même si sa valeur est vide ou nulle et que le frontmatter est
pris en charge. Les filtres acceptent les groupes `and`, `or` et `not` à un
seul opérande. L’opérateur `!` peut nier directement un appel de fichier pris
en charge, ou une expression prise en charge entre parenthèses. Les filtres de
requête peuvent utiliser les tables de propriétés JSON du Bridge sur les champs
de fichier et sur certaines valeurs YAML. Les comparaisons enregistrées
impliquant des dates ou des liens exigent Desktop.

Dans les filtres enregistrés, les séparateurs reconnus sont l’espace ASCII,
la tabulation et les sauts de ligne LF et CR. Les autres séparateurs Unicode,
caractères de format et caractères de contrôle hors des chaînes exigent
Desktop. Chaque opérateur reçoit les chaînes avec leur graphie littérale.
Les mots `true`, `false` et `null` sont réservés et ne peuvent pas servir de
noms de propriété nus, même après `note.`.

La limite de vue accepte un entier positif ou nul représentable exactement en
JavaScript. Zéro laisse la vue sans limite. Une limite positive conserve les
premières lignes dans l’ordre natif vérifié, avant le filtre, le tri et la
pagination de la requête. Le tri numérique de la requête est alors prioritaire.
Ses égalités sont départagées par l’ordre natif lorsqu’il peut être établi. Le sélecteur vérifie l’ordre
naturel des chemins, puis le tri enregistré ou le tri par nom de fichier par
défaut. Les tris enregistrés pris en charge utilisent le nom, le chemin ou des
propriétés numériques, avec les valeurs manquantes à la fin. Lorsqu’il dépend
de cet ordre, le sélecteur exige des chemins ASCII qui se départagent de la
même manière dans les langues fournies avec Obsidian 1.15.1. Des lignes à
égalité dont le chemin contient au moins quatre chiffres consécutifs sous leur
dossier commun exigent aussi Desktop. Si l’ICU de
Node.js ne fournit pas l’une de ces langues, le sélecteur renvoie
`base_order_locale_unavailable`. La pagination suit le tri. Sans taille de
page explicite, le service prend la limite de vue bornée entre 1 et 500,
ou 20 si la vue n’a pas de limite.

Desktop lit toutes les vues et refuse une vue mal formée. Les contrôles de
sélection portent sur la vue demandée. Quand l’évaluation est désactivée, les
options d’affichage des tables, cartes et listes et les colonnes de formules
inutilisées sont prises en charge. Le tri actif sur une formule, les groupes
qui filtrent les lignes, les valeurs de limite non prises en charge et les
identités ambiguës exigent Desktop.

Le sélecteur vérifie le réglage Fichiers exclus d’Obsidian dans
`.obsidian/app.json` avant et après la requête. Il applique les préfixes de
chemin et les expressions simples entre barres obliques. Un réglage illisible
(y compris un `app.json` avec un BOM UTF-8),
une expression hors périmètre ou un dossier de configuration alternatif
détecté exigent Desktop. Les exclusions MCP entraînent un refus si un fichier
peut encore entrer dans la sélection. Un fichier ordinaire dont le nom contient
un deux-points peut être écarté uniquement si un filtre positif et obligatoire
`file.inFolder()` ou `file.path.startsWith()` de la Base ou de la vue active
prouve que son dossier est hors de la sélection. Un préfixe doit désigner au
moins un composant de dossier complet. Un changement détecté pendant la lecture
est transitoire. Relancer la requête quand le coffre est stable.

Une réponse acceptée indique `source: filesystem-selection`,
`freshness: local-disk`, `upstreamSync: unknown`, `warnings` et un
`baseSnapshot` lié au coffre local. La réponse reflète une
observation vérifiée du disque local. La fraîcheur amont de Sync reste inconnue.
Le réglage est désactivé par défaut et reste sans effet dans les autres modes.

### Compilateur expérimental de configurations ciblées

`OBSIDIAN_HEADLESS_BASES_TARGET=true` active la compilation en
`headless-readonly` et prend la priorité sur la sélection stricte des Bases.
Cette option est désactivée par défaut. Cette étape ne renvoie aucune ligne.
Une configuration admise renvoie `target_execution_unavailable` tant que
l'exécution publique n'est pas activée.

Le compilateur relève les dépendances des filtres globaux et de la vue choisie,
des colonnes, tris, regroupements, propriétés configurées et formules renvoyées.
Il exige `evaluate:true` et refuse les filtres et tris ajoutés par la requête.
Les refus indiquent la position de la construction et, selon le cas, la
position dans l'expression. Ils omettent l'expression et le nom de la vue.
Une dépendance inconditionnelle à `file.ctime` ou `file.mtime` renvoie
`file_date_provenance` à la compilation. Dans une branche de résultat de
`if`, l'évaluateur refuse seulement si cette branche lit la date du fichier.
Le refus d'une ligne invalide toute la vue. Une clé de tri absente de
l'ordre des colonnes est relevée comme inactive.


L'évaluateur ciblé fonctionne en interne pour les filtres par ligne et les
formules calculées. Les requêtes publiques renvoient toujours un refus à
cette étape. L'ordre, la pagination, la projection des résultats et la
confirmation du snapshot restent nécessaires pour servir des lignes.
L'évaluateur suit le contrat `base:query` du Bridge. L'ancienne API
BasesView reste hors périmètre. Un contrôle natif dédié confirme qu'un
tri masqué sur `file.mtime` est ignoré sur les deux pages du Bridge.
Les dépendances actives aux dates et les dates utilisées par une formule
restent bloquées. Les clés de `columnSize` sont relevées pour l'affichage.

Les dates de formule acceptent les jours calendaires ISO validés. Les
propriétés de note admettent aussi les dates-heures ISO locales avec un
fuseau explicite Paris ou Los Angeles, lorsque l’heure locale correspond à un seul instant. Les
valeurs avec décalage restent refusées. Les chaînes qui dépendent de l'instant, comme `now` et `today`, sont refusées.
L'égalité des liens exige une cible prouvée dans le même inventaire
Markdown complet. Les cibles absentes, les alias utilisés comme cibles,
les suffixes ambigus et les contextes de formule non prouvés sont refusés.
Un alias d'affichage conserve l'identité de la cible.
La recherche `contains` dans le texte ignore la casse pour les caractères
qualifiés, et la recherche dans une liste la respecte. Les comparaisons
entre chaînes gardent l'ordre textuel. Une valeur vide reste vide pendant
l'évaluation et devient `null` à la sortie du Bridge.


## Liens filesystem facultatifs

Définir `OBSIDIAN_HEADLESS_LINK_INDEX=true` en mode `headless-readonly`
avec le cache filesystem partagé pour exposer `obsidian_note_links`. Le cache
conserve l'index dans sa base SQLite locale. Un worker le construit après le
premier rafraîchissement filesystem. Le reste du serveur continue de répondre.
Les rafraîchissements suivants analysent les notes nouvelles ou modifiées et
retirent les sources supprimées. Un redémarrage avec le même cache réutilise
l'index. Le réglage est désactivé par défaut. Il n'affecte ni l'outil Desktop
ni l'admission des écritures.

L'outil renvoie `link_index_building` pendant la construction de l'index au
schéma courant. En cas d'échec, `link_index_refresh_failed` invite à rafraîchir
le cache filesystem. `link_snapshot_corrupt` demande une nouvelle base de cache.
Des serveurs de versions différentes peuvent partager un cache. Un serveur ne
supprime jamais un index écrit sous un schéma plus récent : il le laisse
intact, écrit un avertissement et répond `link_index_version_newer` (non
réessayable) jusqu'à sa mise à jour ou son redémarrage sur la version courante.
Le serveur plus récent reconstruit une fois l'index plus ancien qu'il trouve.
Ensuite, `indexFreshness` indique `current` ou `lagging` avec `lagNotes`.
Cette fraîcheur est relative au cache, dont l'état est indiqué séparément.
La fraîcheur sur disque et la validation des ancres restent inconnues.
`incompleteSources` indique jusqu'à 100 chemins et leurs motifs.
`incompleteSourcesTotal` donne le total. Si une note épuise la mémoire du
parseur, l'index la marque `parse_failed` et poursuit avec les autres notes.
Une modification de la note permet de réessayer au prochain rafraîchissement.
Éviter les réparations de liens à partir d'une source incomplète.

`backlinksComplete` est prouvé pour la note interrogée, jamais estimé. Il vaut
`true` quand aucune source incomplète ne peut contenir un lien vers elle : les
lettres et chiffres ASCII de son nom de fichier, et de ses alias, sont absents de
chaque source incomplète, y compris après annulation du codage en pourcentage,
des références de caractères et des échappements YAML. Un nom plus long qui les
contient reste non prouvé. Il vaut `false` quand la preuve est impossible :
index `degraded`, nom sans lettre ni chiffre ASCII, source incomplète de plus de
4 Mio ou dont le texte en cache n'est pas le fichier entier, ou plus de 128
sources incomplètes.

L'index indique `degraded` si un scan est incomplet ou si le montage du coffre
ne peut pas être vérifié. Les liens en cache restent visibles comme observations
antérieures. Le cache attend un scan vérifié avant de retirer les notes absentes.
Si le coffre a été déplacé volontairement vers un autre répertoire, utiliser
une nouvelle base de cache pour ce coffre.

Une note Markdown du dossier source l'emporte sur les homonymes. La recherche
de pièces jointes par nom privilégie le dossier source, puis la racine et le
chemin le plus court. L'inventaire des pièces jointes suit le rafraîchissement
complet du cache. Il exclut les liens symboliques, les dossiers à point et les
exclusions configurées. Un point dans un nom ne suffit pas à en faire une
pièce jointe. Les liens ambigus, les recherches de pièces jointes incomplètes
et les liens cassés ont des états distincts.

L'inventaire des requêtes accepte 50 000 notes et 8 Mio de chemins. Au-delà,
réduire le périmètre du cache après `link_snapshot_capacity`. Le nombre total
de références n'est pas plafonné. Chaque note est limitée à 2 Mio de texte
UTF-8 et à 8 192 références. L'inventaire des pièces jointes lit jusqu'à 32 768
entrées et conserve jusqu'à 2 Mio de chemins. Chaque requête vérifie jusqu'à
256 pièces jointes. Le délai des requêtes est de huit secondes, sans nouvel
essai au même périmètre. Les requêtes identiques partagent leur résultat.
Huit requêtes distinctes peuvent être en cours ou en attente. Chaque worker
limite l'ancienne génération V8 à 96 Mio. Conserver le cache partagé dans un
dossier privé. L'index contient aussi les chemins relatifs et le texte des
liens extraits.

## Contrat

- Utiliser un vault dédié ou copié, pas le vault Desktop vivant.
- Garder Obsidian Headless Sync en `pull-only` pour la première validation serveur.
- Garder Optimike MCP en `headless-readonly` tant que list/read/search/tasks/Bases/status ne sont pas verts.
- Garder le cache MCP hors du vault synchronisé.
- Utiliser les exclusions pour le bruit opérationnel, sans prétendre qu’elles bloquent les téléchargements Obsidian Sync.
- Ne pas promettre la parité Desktop. Move/delete, tags frontmatter ou inline, batch frontmatter, écritures Bases minimales, validation de format et helpers Canvas minimaux existent comme fonctions filesystem/locales bornées, pas comme comportement Obsidian Desktop.

## Lecture directe facultative des notes

Définir `OBSIDIAN_HEADLESS_DIRECT_READS=true` en mode `headless-readonly` pour
que `obsidian_read_note` et `obsidian_list_notes` lisent les notes Markdown et
les dossiers sur le disque, même avant que le cache partagé soit prêt. La
recherche, Tasks et Bases gardent leurs sources actuelles.

La résolution applique Unicode NFC et ramène NBSP et NNBSP à l'espace
ordinaire. La lecture cherche d'abord le chemin complet avec sa casse exacte,
puis essaie sans tenir compte de la casse. Plusieurs correspondances donnent
un conflit qui invite à utiliser le chemin avec sa casse exacte. Le cache
partagé choisit silencieusement la première correspondance dans son index.
Les listes incluent les dossiers vides et ignorent les liens symboliques,
les entrées cachées et les exclusions. `omittedAmbiguousEntries` compte les entrées écartées pour
collision de normalisation dans les dossiers parcourus, avant les filtres de
réponse et la pagination.

Les lectures directes, les listes et le statut indiquent `headlessRead.source`
à `filesystem-direct` et `freshness` à `local-disk`. Le disque local peut
être en retard sur Sync. Le reçu Sync facultatif décrit plus bas fournit la
dernière synchronisation observée. Sans preuve valide, `upstreamSync` vaut
`unknown`.

La lecture accepte le Markdown UTF-8 sans octet NUL et conserve le BOM UTF-8
et les fins de ligne. Elle refuse les notes de plus de 16 Mio et les fichiers
qui ont plusieurs liens physiques. Avec la lecture directe, `obsidian_read_note`
renvoie aussi le texte d'un fichier `.base`, comme Desktop, jusqu'à 256 Kio, avec
la même recherche insensible à la casse que pour les notes. La correspondance
avec Desktop porte sur le texte. Les autres fichiers non Markdown sont signalés
comme introuvables, et la route du cache continue de refuser les fichiers `.base`.
La lecture directe refuse `format: "json"` avec `note_json_requires_obsidian` :
le JSON de Desktop ajoute des listes de liens, des rétroliens et des métadonnées
que le disque seul ne reproduit pas encore. Avec `includeStat: true`,
`stats.createdTime` est la date de naissance du fichier, comme Desktop la donne
sur le même disque, ou la date de changement si le système de fichiers n'en
fournit pas. Une autre copie Sync a ses propres dates de naissance.
Sous Windows, la date de naissance donnée par le système sert même quand elle
vaut l'origine des temps (1970). La route du cache continue de donner la date de
changement. Avec `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE=true`,
`stats.createdTime` vient plutôt de la propriété de Frontmatter Date Manager,
y compris en lecture directe (voir plus bas).
Les fichiers à liens multiples peuvent apparaître dans les
listes. Si la note change pendant la lecture, le lecteur réessaie une fois et
renvoie un conflit si le changement persiste. Un fichier partiellement écrit
peut sembler stable si l'écriture marque une pause. Les listes récursives
réessaient aussi une fois par dossier qui change. Un deuxième changement
détecté fait échouer toute la liste avec un conflit. Les dossiers sont
observés séparément pendant le parcours.

Le réglage est désactivé par défaut. Les modes live, hybride et headless avec
écriture l'ignorent.

## Provenance des lectures en option

Activez `OBSIDIAN_HEADLESS_READ_PROVENANCE=true` dans un mode headless pour
ajouter `provenance` à `obsidian_read_note`, `obsidian_list_notes` et
`obsidian_global_search`, y compris aux réponses compactes, aux erreurs
d’indisponibilité du cache et aux collisions de normalisation des chemins.
Les modes live et hybrid ignorent ce réglage.

- `source: "filesystem"` décrit une observation du disque local. La lecture
  d’une note vérifie l’identité et la version du fichier. Avec ce réglage, la
  voie cache lit le fichier sur disque sans attendre le scan de l’inventaire.
  Le lecteur refuse les fichiers à liens physiques multiples, les fichiers de
  plus de 16 Mio, le Markdown avec un encodage UTF-8 invalide ou des octets
  nuls, et les chemins ambigus. Une note absente renvoie `SERVICE_UNAVAILABLE`
  sur la voie cache et `NOT_FOUND` en lecture directe. Une lecture réussie indique
  `observedAt` et `mtime` en millisecondes depuis l’époque Unix et conserve
  le `sha256` du Markdown UTF-8 renvoyé. Les listes directes
  décrivent un parcours local et signalent les entrées ambiguës omises.
- `source: "shared-cache"` décrit l’inventaire ou le contenu servi par le
  cache. `lastRefreshAt` est le dernier scan réussi connu avant la lecture.
  `lastSuccessfulRefreshStartedAt` indique son début, ou `null` pour les
  anciennes bases. `refreshSource` vaut `filesystem` ou `rest` si la source
  est connue. `refreshOrigin` distingue `startup-snapshot` de
  `process-refresh`. `partial: true` signifie que la lecture en cours manque
  d’un point de référence stable, par exemple si un scan a chevauché la demande,
  si une autre connexion a modifié l’inventaire partagé des notes ou si le scan
  a précédé un pull Sync connu. Les écritures limitées à un cache dérivé, comme
  celui des tâches, laissent cette preuve intacte. Un scan local réussi
  rétablit la preuve après une modification de l’inventaire. `refreshing: true`
  signale un rafraîchissement observé. Un scan complet décrit une observation
  passée du cache local.
- Si un reçu Sync est configuré, la réponse calcule l’âge du reçu échantillonné
  **avant** la lecture. `syncRunning: true` indique un pull observé en cours.
  Un pull récent renseigne sur Sync indépendamment du dernier scan du cache.

### Lecture Operon depuis le coffre local

Activer `OBSIDIAN_HEADLESS_OPERON_READS=true` dans un mode `headless-*` avec
le cache partagé activé et `OBSIDIAN_CACHE_SOURCE=filesystem`. Les profils
`tasks`, `full` et `operational` peuvent lire le statut, la configuration, les
tâches, la validation, les filtres enregistrés pris en charge et les relations
stockées ou dérivées. Les réponses indiquent l’origine filesystem, la fraîcheur
et les éventuelles lacunes du cache. La copie synchronisée peut être en retard
sur Desktop. Les réglages et correspondances de champs proviennent des données
du plugin dans la copie. Si ces réglages manquent, la couverture est signalée
comme partielle et les requêtes qui en dépendent sont refusées.

L’évaluation locale des filtres enregistrés cible Operon 4.6.0. Elle refuse les champs, opérateurs, tris
et expressions propres à Desktop qui ne sont pas pris en charge. Une condition
d’arbre de projet peut retrouver les tâches et leurs descendants sur l’inventaire
complet du coffre. Si la requête précise un chemin, cette condition exige le
Bridge Desktop. Les ex æquo
sont départagés par chemin NFC, ligne source et identifiant. Leur ordre peut
différer de l’ordre Desktop. L’API renvoie des pages de tâches à plat. Les
réglages de regroupement s’appliquent dans l’interface Operon. Les rendez-vous
stockés utilisent l’heure locale.
Les filtres relatifs exigent un `OPERON_TIMEZONE` explicite. La réponse indique le
fuseau de repli pour les autres lectures. Un rendez-vous mal formé reste
visible tel qu’il est stocké. Les filtres qui en dépendent sont refusés,
ainsi que les requêtes qui dépendent des dates de tâches-fichiers issues
de la copie synchronisée.
La recherche texte peut être refusée si son périmètre contient une tâche-fichier
dont une date vient du système de fichiers. Les filtres de chemin ou de source
limitent ce périmètre. Les listes et les filtres enregistrés passent par le
Bridge Desktop en cas d’identifiant dupliqué. Un lien Markdown ambigu dont la
destination est entre chevrons entraîne un refus s’il peut affecter les tâches demandées
(`operon_filesystem_task_link_unsupported`). Les critères d’identifiant, de chemin ou
de source peuvent exclure les tâches concernées. Pour un filtre enregistré,
utiliser un périmètre de chemin qui les exclut. Les lectures du cache
annoncent `stale: true` et `freshness: "uncertain"` car elles peuvent manquer des
changements survenus depuis `snapshotAt`. `forceRefresh: true` relance le scan,
y compris pour un filtre enregistré.
Le classement natif, les relations inférées, les minuteurs et les écritures
Operon exigent le Bridge live. L’activation est ignorée en live et hybride.

## Environnement

Un exemple prêt à adapter est fourni dans `.env.server.example`.

```bash
OBSIDIAN_RUNTIME_MODE=headless-readonly
OBSIDIAN_VAULT=/chemin/vers/vault-dedie-ou-copie
OBSIDIAN_CACHE_SOURCE=filesystem
OBSIDIAN_SHARED_CACHE_DB_PATH=/chemin/hors/vault/shared-cache.sqlite
OBSIDIAN_ENABLE_CACHE=true
MCP_WRITE_MODE=readonly
OBSIDIAN_VAULT_EXCLUDE_PATTERNS="tmp/**,**/tmp/**,**/screenshots/**,**/*screenshots*/**"
SEMANTIC_SEARCH_PREWARM=false
```

### Preuve Sync facultative

Définir `OBSIDIAN_SYNC_HEARTBEAT_FILE` avec le chemin absolu du reçu JSON
produit localement, en dehors du coffre. En mode headless,
`obsidian_runtime_status.headlessRead` expose alors la preuve du dernier pull.
Les reçus v2 et v3 doivent être liés au coffre configuré. L'âge maximal affiché
part du début du pull (180 secondes pour `current`). Un reçu datant de plus
de 600 secondes donne `stalled`. Un pull en cours conserve le dernier succès.
Un reçu illisible, invalide ou trop lent donne `unknown`.

Sans cette variable, l'observation est absente. Les modes live et hybride
l'ignorent. Ce réglage ajoute uniquement un diagnostic au statut du serveur.
La politique d'écriture, la disponibilité des outils et les réponses HTTP
de santé gardent leur fonctionnement actuel.

### Seuil d'admission des écritures Sync

`OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` fixe l'âge maximal pour le contrôle
interne d'admission des écritures Sync, mesuré depuis le début du dernier pull
réussi. Il n'a pas de valeur par défaut et n'est lu qu'avec
`OBSIDIAN_RUNTIME_MODE=headless-filesystem` et une politique d'écriture
différente de `MCP_WRITE_MODE=readonly`. Indiquer un nombre entier de secondes
de 1 à 600 (par exemple 60). Toute autre valeur, y compris une valeur vide,
empêche le démarrage du serveur dans ce mode. Dans les autres modes, la
variable est ignorée, même invalide. L'admission exige aussi un reçu v3 avec
les deux liaisons, stocké comme fichier ordinaire hors du coffre. Un lien
symbolique, une jonction Windows, un lien dans un dossier parent et un fichier à
plusieurs liens physiques sont refusés. Le planificateur Markdown vérifie ce
reçu avant de sceller chaque nouveau plan.

### Plans Markdown scellés en option

En mode `headless-filesystem` avec `MCP_WRITE_MODE=guarded`, renseignez
`OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES` avec une liste séparée par des virgules
parmi `note-replace`, `text-patch`, `frontmatter-patch` et `note-create`.
Renseignez aussi `OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS` avec les chemins
relatifs des fichiers ou dossiers autorisés, séparés par des virgules. Une
permission de dossier couvre ses descendants. Un plan combinant texte et
frontmatter exige les deux familles. Respectez le nom et la casse du chemin sur
le disque.

Les familles activées exposent le plan et son statut. Le plan enregistre son
sceau dans un journal privé hors du coffre. Sans la publication en option
ci-dessous, chaque reçu porte `applyAllowed: false`. Les
réglages de Frontmatter Date Manager et le fuseau du coffre servent à préparer
les dates dans le contenu scellé. Chaque fichier du coffre reste intact. Un
reçu Sync absent, périmé ou en cours bloque tout nouveau plan et ne fournit
aucune référence. Un reçu de plan existant reste consultable par sa référence.
Le sceau enregistre le reçu Sync, sa liaison au coffre, sa liaison au client
et le début de son pull. Un reçu plus récent garde un plan valide seulement si
tout ceci tient au moment de l’application : même coffre et même client Sync,
état `ok` (jamais `running` ni `error`), un dernier pull réussi dans la limite
de `OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` et commencé au plus tôt avec celui du
sceau, et une note de base, une politique, des permissions et une racine du
coffre inchangées. Tout autre reçu refuse le plan avec
`headless_markdown_seal_sync_receipt`. Un reçu qui montre Sync `running` au
moment de l'application n'est pas définitif : la note reste intacte, le plan
reste `planned`, et le reçu renvoie `headless_markdown_sync_running_retry` avec
`retryable: true`. Renvoyez le même apply plus tard, sans nouveau plan ni
nouvelle validation. Cela vaut tant que le processus n'a pas inscrit son
intention de publication ; un Sync vu seulement juste avant l'échange ou le
lien termine la tentative en `not_published`.
L'argument `proposal` du plan texte permet aussi de vérifier l'empreinte du
coffre et la version de base d'une proposition de patch préparée hors ligne.

### Publication Markdown en option

Activez `note-create` dans `OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES` et
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES`. Réservez des dossiers existants du
coffre aux agents avec, par exemple,
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES=Agents/Inbox,Agents/Drafts`.
Le périmètre des plans s’applique aussi. Une liste absente ou vide interdit
toute création, y compris pour un plan scellé avant redémarrage. Séparez les
dossiers par des virgules ou des sauts de ligne. Le contrôle compare les noms
de dossiers entiers selon l’identité Unicode du coffre et la casse du volume.
Chaque contrôle refuse les dossiers cachés et les liens déjà présents dans le chemin. Dans cette session,
les notes existantes se modifient dans Obsidian et les outils d’écriture directe
sur disque sont désactivés. L’appel direct à un outil d’écriture désactivé
renvoie `headless_publication_create_only`. Un dossier hors périmètre donne
`headless_markdown_publish_path_forbidden` au plan ou
`headless_markdown_seal_publish_path_forbidden` à l’application. Accorder la
racine (`/`) invalide la configuration. Demander uniquement une ancienne
famille d’application ferme aussi les écritures directes.

L'application vérifie d'abord le sceau et nomme la première raison pour
laquelle il ne tient plus, sous la forme `headless_markdown_seal_<raison>`. Un
processus dédié prend ensuite le verrou du coffre. Il vérifie la racine du
coffre, relit le reçu Sync selon la règle ci-dessus, la politique de dates,
l'identité de la note et son SHA-256. Il prépare les octets scellés à côté de la base de récupération privée, hors
du coffre et du périmètre d’Obsidian Sync. Placez cet état privé sur le même
système de fichiers que le coffre. La seule opération dans le coffre crée un
lien physique sous un nom neuf. Un nom déjà pris ou un lien entre volumes
entraîne un refus sans remplacement. Le lien exclusif empêche l’écrasement d’une note existante. Le nettoyage utilise le nom privé.
Le processus vérifie la chaîne de dossiers et la version du fichier de façon
synchrone dans la transaction du journal, juste avant d’inscrire la
confirmation. Un renommage concurrent peut encore se produire après le
dernier contrôle d’identité et avant la validation de la transaction du journal.
Le reçu peut alors indiquer `committed` pour une note déplacée. C’est la seule
fenêtre dans laquelle l’application ou le statut peut confirmer une note sortie
du périmètre de publication. Sur APFS sous macOS, un processus qui renommait le
dossier de la note hors du périmètre dès que le processus de publication
passait son dernier contrôle a obtenu `committed` dans 500 essais sur 500 ; il
voyait la validation en 2,1 ms médianes (13,7 ms au 95e centile) après ce
contrôle. Sur 1 000 essais qui lançaient le déplacement plus tôt, les 988
déplacements achevés avant le début du dernier contrôle sont tous restés non
confirmés. Les 12 autres sont tombés dans la fenêtre, et 5 d’entre eux ont
donné `committed`. Sous Windows, sur 200 courses par point de déclenchement,
le délai entre le dernier contrôle et la validation du journal était de
9,8 ms en médiane et de 13,3 ms au 95e centile.

L’application et le statut ne lisent jamais une note du coffre. Chaque décision
repose sur un seul `fstat` d’un descripteur ouvert sans suivre les liens,
comparé à la version que le processus a inscrite pour son fichier temporaire
avant le lien. Un dossier sorti du périmètre entre un contrôle de dossier et ce
`fstat` n’expose donc aucun octet de la note. La version réunit l’appareil,
l’inode et la date de création du fichier temporaire (appareil et inode sous
Windows), sa taille et sa date de modification en nanosecondes. Un lien, un
renommage ou une suppression de nom ne modifie que la date de changement : une
note déplacée avec son dossier garde sa version. Toute écriture fixe une
nouvelle date de modification, même si elle rétablit les mêmes octets. Avant
le lien, le processus attend que l’horloge du système de fichiers ait dépassé
la date de modification du fichier temporaire, pour qu’une écriture ultérieure
ne puisse pas la reprendre là où les dates sont grossières. Sous Linux et
macOS, il réapplique les droits du fichier jusqu’à ce que la date de changement
dépasse la date de modification. Sous Windows, il attend 32 ms au-delà sur
l’horloge du système. La garantie de version exclut les coffres situés sur
un partage réseau dont les dates de modification ont une résolution grossière.
Un système de fichiers dont l’horloge n’avance pas en
200 essais environ refuse la publication avec
`headless_stage_clock_unavailable`, avant toute modification du coffre. Les
métadonnées ne distinguent pas le fichier du MCP d’une réécriture sur place de
même taille dont l’auteur rétablit ensuite la date de modification exacte, par
exemple avec `touch -r`. Cette falsification des dates suppose un processus
local hostile, hors du modèle. Sous Windows, tout processus qui écrit peut
régler les dates, et l’identité ne comprend pas de date de création.

Sur NTFS, une variante Unicode distincte pour le système de fichiers peut
aussi apparaître après le contrôle des noms voisins. Ces fenêtres sont
acceptées pour le laboratoire. La protection par le système de fichiers sera
étudiée séparément avant toute écriture dans un coffre personnel.

Sync peut appliquer le déplacement d’un dossier effectué sur un autre appareil.
Il ne crée pas de liens symboliques. Un déplacement détecté laisse l’opération
non confirmée. Le statut vérifie d’abord le chemin scellé, puis cherche le
fichier préparé, à sa version inscrite, dans les dossiers actuellement
autorisés pour la publication, y compris sous un autre nom. Ailleurs dans le
coffre, il recherche le nom d’origine en vérifiant uniquement les noms et
l’identité du fichier. Toutes les recherches respectent les exclusions de
lecture headless, notamment les dossiers cachés, `.obsidian` et les exclusions
configurées. Une note réécrite après la publication, même avec les mêmes
octets, n’a plus cette version et n’est pas retrouvée dans le périmètre. Une
intention inscrite par une version antérieure n’a pas de version : le statut
ne la confirme jamais et ne la retrouve pas dans le périmètre ; elle reste non
confirmée.

Un emplacement vérifié dans le périmètre donne `observedVaultPath` et le
motif `published_at_sealed_path` ou `published_at_displaced_path`. Un inode
retrouvé hors périmètre donne `observedVaultPath` avec le motif
`publication_outside_scope_content_unverified` et reste non confirmé. Chaque
appel de statut actualise l’observation. Si la recherche atteint sa limite de
dossiers, `publication_displacement_search_incomplete` invite à rappeler le
statut. L’appel suivant reprend le parcours enregistré, même après un
redémarrage. Si un déplacement ramène le fichier dans une partie déjà
parcourue, un nouveau parcours peut le découvrir après la fin du premier.
Si le parcours s’achève sans emplacement, `publication_displacement_unresolved`
efface l’ancienne observation. Le nettoyage reste en attente tant qu’un lien
privé attribué subsiste. Si le statut retrouve l’inode hors périmètre pendant
le nettoyage, `publication_private_cleanup_pending_outside_scope` indique
l’emplacement dont seul l’inode a été vérifié et invite à rappeler le statut.

Sur un coffre de test APFS sous macOS, six appels ont pris de 0,43 à 0,58 ms
entre le début du lien et la fin du contrôle suivant. Cette mesure ne fixe
aucune borne de durée. Sur douze déplacements coordonnés, les six créations
déplacées ont été signalées et aucun reçu n’a confirmé à tort.

Vérifiez la note avant de réessayer.
Un processus local hostile pouvant écrire dans le coffre ou l’état privé sort
du modèle. Sur le serveur, limitez les droits du compte aux dossiers agents
et à son état privé.

Le statut règle une publication interrompue à partir du journal et des
fichiers, sans réécrire et sans lire la note. Pour confirmer une publication,
le processus relève l’identité et la version par un seul `fstat` de la note
ouverte, les compare à la version inscrite du fichier temporaire et vérifie,
dans la transaction du journal, que le chemin désigne toujours cette version de
l’inode préparé. Tout autre fichier ou toute autre version sous le nom de la
note se termine en `failed` avec le motif `aborted_external_change`, même s’il
porte les octets scellés : un autre processus, Sync par exemple, les a
apportés, ou le MCP a publié puis un autre processus a réécrit la note. Traitez
ce cas comme peut-être publié. Les versions antérieures signalaient les octets
scellés dans un autre fichier par `matching_bytes_unattributed`. Le statut
retire le fichier temporaire du processus, même partiel, reconnu à son identité
inscrite. Ce fichier privé, hors du coffre, est le seul dont le statut lit le
contenu. Le processus conserve le fichier temporaire privé si son identité
manque, même s’il est vide. Les plans de remplacement et de patch sont
indisponibles en session de publication. L’implémentation conservée du
remplacement compare encore les octets de la note à l’application ; sa
réouverture exige une décision du mainteneur. Si la permission est retirée avant le renommage, le fichier privé `.tmp` reste en place. Après le renommage, le lien restant porte le nom de quarantaine. Avant de supprimer un fichier, le processus le déplace sous le nom de
quarantaine situé à côté du fichier temporaire privé par un seul renommage natif qui ne remplace jamais un nom existant :
`renameat2(RENAME_NOREPLACE)` sous Linux, `renamex_np(RENAME_EXCL)` sous macOS,
`MoveFileExW` sans `MOVEFILE_REPLACE_EXISTING` sous Windows, avec des chemins
préfixés pour que les chemins de plus de 259 caractères fonctionnent. Il le
revérifie ensuite sous ce nom : identité, nombre de liens, et taille ou
SHA-256. Il ne le supprime que s'il correspond encore, et seulement tant que le
nom de quarantaine désigne encore le fichier vérifié. Sous Windows, le
processus tient d'abord le fichier par un handle qui n'admet que des lecteurs :
tant qu'il le tient, aucun autre processus ne peut renommer un fichier sur le
nom de quarantaine, ni renommer ou supprimer ce fichier, ni l'ouvrir en
écriture, et le processus supprime le fichier par ce même handle, attribut
lecture seule compris. Un processus qui tenait déjà le fichier ouvert en
écriture fait échouer cette prise. Sous Linux, un bail de lecture, que le noyau
refuse tant qu'un processus tient le fichier ouvert en écriture, détecte cet
écrivain de la même façon ; un processus qui ouvre le fichier en écriture
pendant le bail attend, et la dernière étape voit qu'il attend et garde le
fichier. Dans ces deux cas, et pour toute erreur pendant le passage d'un fichier
en quarantaine ou sa suppression (accès refusé, dossier ou système de fichiers
en lecture seule, fichier occupé, disque plein, erreur d'entrée-sortie), le
fichier reste sous son nom ou en quarantaine et la publication reste non réglée :
`outcome_unknown` avec `headless_transient_filesystem_error`, à l'application
comme au statut. Le statut suivant réessaie et juge le fichier avec les mêmes
règles, si bien qu'un fichier modifié par un écrivain est gardé et signalé. Un
seul classement sert à tous les chemins de suppression : seul un changement vu
sur les noms (un autre fichier sous le nom de quarantaine, un nom changé pendant
le déplacement contrôlé, un fichier disparu de son nom) fait juger qu'un fichier
n'est pas le nôtre. Le noyau n'accorde le bail qu'au
propriétaire du fichier ou à un processus qui a `CAP_LEASE` ; sinon, la
suppression continue sans détection d'écrivain, et sans erreur. Lancez le
serveur sous le même uid que le propriétaire des notes, ou accordez-lui
`CAP_LEASE` (Docker : `--cap-add LEASE` ; le root d'un conteneur ne l'a pas par
défaut). `obsidian_runtime_status` l'indique sous
`headlessMarkdownPlans.removalWriterDetection` quand la publication est activée
(`available: false` avec un motif quand le serveur n'est pas propriétaire de la
racine du coffre et n'a pas `CAP_LEASE`) ; une note qui appartient à un autre
uid que la racine du coffre n'a pas non plus de détection. Linux n'offre aucun
appel qui supprime un nom
seulement s'il désigne encore un fichier donné : le dernier contrôle
d'identité et la suppression s'enchaînent donc sans attente, en appels
synchrones. Un fichier renommé sur le nom de quarantaine entre ces deux appels
est supprimé à la place du nôtre : Linux n'offre aucun moyen de l'empêcher,
car une suppression passe toujours par le nom et exige le droit d'écrire dans
le dossier, si bien qu'un autre processus du même utilisateur peut toujours
renommer un fichier sur ce nom entre les deux. Le processus le détecte à la
place. Il arme une surveillance inotify du dossier avant le dernier contrôle et
la lit juste après la suppression ; le noyau met l'événement en file pendant le
renommage lui-même. La suppression ne compte que si le seul changement de ce nom
est la suppression ; tout autre changement de ce nom (un renommage dessus, une
création), un dossier déplacé ou supprimé, ou un événement perdu signifie que la
suppression a pu toucher un autre fichier. La publication se termine alors en
`failed` avec `removal_raced_external_change` et `mutationMayHaveApplied: true`,
jamais en `committed`, que la suppression ait eu lieu à l'application ou au
statut, et même quand la note elle-même n'a jamais été publiée. Le déplacement
de secours contrôlé (plus bas) supprime aussi des noms : l'annulation de son
lien et la remise d'un fichier hors de la quarantaine signalent une course de
la même façon. Le fichier écrit par notre
publication est en place ; le fichier étranger peut être perdu. Un renommage
arrivé juste après la suppression est signalé de la même façon, sans perte.
Contrôler le nombre de liens de notre propre fichier ne le verrait pas : le
renommage étranger retire ce lien exactement comme la suppression.
`obsidian_runtime_status` indique le mécanisme sous
`headlessMarkdownPlans.removalRaceDetection` (`windows_exclusive_hold`,
`linux_inotify`, ou `available: false` avec un motif). inotify ne voit que les
changements faits par ce noyau, pas ceux qu'une autre machine fait sur un
système de fichiers réseau. macOS, et Linux ou Windows sans le runtime FFI,
n'ont pas de détection : la publication y est donc refusée avant toute
intention, en `rejected` avec `headless_removal_race_detection_unavailable`,
`mutationMayHaveApplied: false`, sans nouvel essai possible. La note n'est pas
modifiée. Pour publier sans Obsidian, lancez le serveur sous Linux ou Windows
avec la dépendance optionnelle `koffi` installée (`obsidian_runtime_status`
indique alors `removalRaceDetection.available: true`), ou appliquez la
modification par Obsidian Desktop. Une
surveillance impossible à armer (par exemple quand la limite d'instances inotify
est atteinte) est une erreur comme une autre : `outcome_unknown` avec
`headless_transient_filesystem_error`, et le statut réessaie. Un fichier qui ne
correspond plus est remis sous son nom si ce nom est libre, ou laissé sous le
nom de quarantaine, et signalé par `displaced_external_change` ; une telle
publication n'est jamais `committed`. Un fichier impossible à déplacer est
gardé. Le statut juge aussi, avec les mêmes règles, un fichier laissé
sous le nom de quarantaine par une interruption. Tout autre fichier trouvé sous
le nom du fichier temporaire est gardé et signalé de la même façon. Quand le
processus s'arrête avant son échange ou son lien (par exemple parce que la note
a changé au dernier contrôle) et qu'une erreur interrompt la suppression de son
fichier temporaire, la même règle s'applique : `outcome_unknown` avec
`headless_transient_filesystem_error`, puis le statut suivant supprime le
fichier temporaire et règle la publication comme non publiée, avec le motif
d'origine et `mutationMayHaveApplied: false`. Il en va de même pour une erreur
pendant qu'un échange annulé supprime le fichier préparé : le statut le
supprime. Sur un système de fichiers Linux qui refuse les baux (par
exemple un montage réseau ou 9p), le cas de l'écrivain reste ouvert de la même
façon. Sans le renommage natif (pas de module FFI, ou un système de fichiers
qui ne le permet pas), le processus relève l'identité du fichier, crée un lien
vers le nouveau nom et ne supprime l'ancien que s'il désigne encore ce fichier,
par la même suppression contrôlée ; si un autre fichier a pris le nouveau nom
après le lien, il n'y touche pas, et il ne retire que son propre lien quand ce
nom le désigne encore. Le serveur conserve tout fichier étranger qui occupe le nom de quarantaine privé.
Si un second lien attribué subsiste, le statut indique `publication_private_cleanup_pending`
et reprend le nettoyage une fois le nom libéré. Sur un système de fichiers sans liens
physiques, la création est impossible, et une suppression qui passe par le lien
laisse le fichier temporaire caché en place.
Sous Linux et macOS, l'identité inclut la date de création du fichier ; un
système de fichiers qui n'en fournit pas refuse la publication avec
`headless_stage_identity_unavailable`. Sous Docker, placez le coffre sur un
volume nommé ou sur le disque Linux : un montage depuis un chemin Windows ne
fournit pas de date de création et il est refusé. C'est voulu. Une
publication impossible à confirmer se termine en `failed` avec
`mutationMayHaveApplied: true`. Les intentions restent lisibles dans l'ordre
pour un futur réconciliateur Sync, avec l'identité du fichier temporaire, le
reçu admis et le motif du règlement. `not_published` n'est inscrit que si le
processus s'est arrêté avant son échange ou son lien.

Si la base privée de reprise est bloquée, le statut indique `outcome_unknown`
avec `headless_recovery_database_blocked` et `retryable: false`. Redemandez le
statut une fois que l'opérateur a rétabli l'accès au journal privé.

## Provenance des horodatages sur activation

Définir `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE=true` sur le serveur pour
activer les statistiques vérifiées sur disque dans `obsidian_read_note` en
mode `headless-*`. La valeur par défaut est `false`. Une lecture JSON (route du
cache seulement) ou Markdown avec `includeStat: true` vérifie alors sur disque
la note trouvée dans le cache. Si la vérification échoue, le service renvoie une erreur.

`stats.modifiedTime` vient du mtime observé sur disque. Le champ numérique
`content.stat.ctime` donne la date de naissance locale du fichier, ou son ctime
en repli quand la date de naissance vaut zéro, Windows compris : seule la
lecture directe garde une naissance Windows à l'origine des temps.
`statProvenance` indique que cette valeur est locale, car deux
répliques Sync peuvent avoir des dates de naissance différentes.

`stats.createdTime` utilise une propriété de création admissible de
Frontmatter Date Manager, à la minute ou à la seconde, en lecture directe comme
sur la route du cache. Régler
`OPTIMIKE_VAULT_TIMEZONE` sur le fuseau du processus. Un réglage manquant,
un suivi désactivé, une note exclue ou une date invalide ou ambiguë donne
`N/A` avec un motif. Les réglages de lecture sont relus après deux secondes.

L’option couvre la lecture complète de note avec statistiques. La recherche
du chemin passe par le cache existant. La représentation du frontmatter et des
étiquettes est identique avec ou sans l’option. La lecture d’une clé seule, la recherche
de notes, Bases et les écritures conservent leur contrat.

## Recherche locale optionnelle

Définir `OBSIDIAN_HEADLESS_SEARCH=true` en mode `headless-readonly` pour
rechercher dans les notes Markdown UTF-8 du disque avec
`obsidian_global_search`. Le cache partagé et l’option de lecture directe
des notes sont facultatifs. Sans cette option, la recherche historique
s’applique. Les modes live, hybrid et headless en écriture ignorent cette
option.

- Le mode `mode: "exact"` recherche par défaut une chaîne littérale. Avec
  `useRegex: true`, les expressions JavaScript utilisent les ancres de ligne
  `^` et `$`, sans le drapeau `u`. Un saut de ligne explicite ou une classe
  comme `[\s\S]` permet de traverser plusieurs lignes. Activer
  `caseSensitive: true` pour respecter la casse. Les résultats sont triés
  par modification, puis par chemin.
- Le mode `mode: "ranked"` applique BM25F au texte, au nom de fichier sans
  extension, aux alias YAML et aux titres Markdown. Il normalise la casse et les
  accents et rapproche certains pluriels. Ce mode refuse les regex, la casse
  stricte et les requêtes composées uniquement de mots vides ou de lettres
  isolées. À score égal, le chemin départage les résultats. Le nombre de
  correspondances inclut les métadonnées indexées et peut dépasser le nombre
  d’extraits.
- Les opérateurs Obsidian, les expressions entre guillemets et les regex entre
  barres obliques sont refusés. La ponctuation de chaînes comme `10:30`,
  `https://…`, `[[Lien]]`, `(note)` et `a/b` l’est également. Pour chercher
  ces chaînes, passer un motif échappé directement avec `useRegex`.
- La recherche ignore les chemins masqués ou exclus, ainsi que les liens
  symboliques. `headlessRead.source` indique l’origine filesystem. Si
  l’orthographe physique diffère du chemin normalisé, `diskPath` indique
  le chemin relatif sur disque. À chaque appel, la recherche vérifie sur disque
  l’inventaire et les versions des fichiers. Une version identique peut
  réutiliser le texte jusqu’à 60 secondes après la lecture. Si l’heure de
  modification ou de changement était à moins de deux secondes de la lecture,
  le fichier est relu et son contenu est comparé. Un outil qui conserve la
  taille et les deux dates d’une version plus ancienne (c’est possible sous
  Windows) peut laisser un texte périmé réutilisable jusqu’à 60 secondes après
  sa lecture. Si une nouvelle vérification
  échoue après un changement, la recherche renvoie
  `headless_search_snapshot_changed`. Les notes sont observées individuellement
  et peuvent être en retard sur Obsidian Sync. La pagination est stable si les
  contenus, chemins et filtres de date restent identiques.
- Quand la recherche réutilise du texte en cache, même pour les totaux ou
  un résultat vide, `headlessRead.freshness` vaut `"cached"`.
  `maxCacheAgeSeconds` donne l’âge maximal au moment de la réutilisation,
  arrondi à la seconde supérieure. Avec
  `OBSIDIAN_HEADLESS_READ_PROVENANCE=true`, `provenance.observedAt` indique
  la plus ancienne lecture réutilisée en millisecondes depuis l’époque Unix
  et `provenance.partial` vaut `true`. Une recherche qui lit toutes les
  notes sélectionnées pendant la requête garde
  `headlessRead.freshness: "local-disk"`. Passer `freshRead: true` pour
  relire les notes sélectionnées sur le disque local en mode exact ou classé.
- Avant toute lecture, la recherche vérifie les limites de 12 000 entrées
  visibles, 128 Mio de Markdown par périmètre et 16 Mio par note. Une page
  contient jusqu’à 500 résultats et les extraits détaillés sont limités à
  262 144 caractères. La recherche expire au bout de 30 secondes et
  l’évaluation des regex dispose d’une seconde pour tous les lots. Un lot
  contient jusqu’à 4 M d’unités UTF-16, ou une note entière si elle dépasse ce
  seuil. Deux recherches peuvent tourner en parallèle. Chaque worker conserve
  jusqu’à 128 Mio de Markdown (taille sur disque) et 16 Mio estimés d’index
  réutilisables pour la recherche classée. Les recherches en cours et les
  regex utilisent aussi de la mémoire de travail. Les demandes excédentaires
  reçoivent `headless_search_busy`. Un délai dépassé, une annulation MCP ou une
  déconnexion HTTP arrête la recherche et conserve les lectures terminées
  pour un nouvel essai immédiat. Si le worker ne s’arrête pas en 1,5 seconde,
  il est arrêté de force. Après 10 secondes d’inactivité, le worker libère
  son cache.

### Classement hybride facultatif

Activer `OBSIDIAN_HEADLESS_HYBRID_SEARCH=true` en plus de la recherche sur
disque, en mode `headless-readonly`. Ce réglage s’applique aux requêtes
`ranked`. Configurer `SMART_ENV_GENERATION_POINTER`,
`SMART_ENV_QUERY_FINGERPRINT` et l’encodeur correspondant selon le
[producteur d’index sémantique](semantic-index-producer.fr.md).

La recherche sur cache partagé, y compris en mode hybride sans API, refuse `mode: ranked`
avec `headless_search_ranked_unavailable`. Le mode exact sert les résultats lexicaux. Une lecture disque demandée avec `freshRead: true` exige la recherche directe et renvoie sinon `headless_search_fresh_read_unavailable`.

Le classement fusionne les 100 premiers rangs de chaque liste (lexicale,
vecteurs de notes, meilleure section par note), puis pagine jusqu’à 100
résultats. En mode hybride, `totalFilesFound` compte les résultats fusionnés et
`hybridSearch.lexicalTotal` compte toutes les notes qui correspondent en lexical
dans la portée. `hybridSearch.lexicalTruncated` indique qu’au moins une de ces
notes manque dans les résultats fusionnés. Un résultat purement sémantique compte zéro
occurrence lexicale. `hybridSearch` indique la génération utilisée ou le
motif du repli lexical. Un index ou un encodeur en chargement indique `slow`.
Les preuves sémantiques sont vérifiées sur le texte observé, qui peut provenir
du cache selon `headlessRead`. Si la génération change pendant la requête,
ses résultats sémantiques sont écartés. Un worker séparé conserve une génération
validée jusqu’à 60 secondes d’inactivité hybride. Le chargement de l’index
s’exécute en parallèle du balayage lexical. Si l’index charge encore à la fin
du balayage, la recherche renvoie les résultats lexicaux avec `slow` ou le dernier
motif d’échec connu. La vérification
de disponibilité et l’encodeur disposent d’un délai supplémentaire de 150 ms. Le chargement accepte au
plus 160 Mio de vecteurs, 48 Mio de métadonnées et 60 000 lignes de vecteurs
(jusqu’à 4 096 dimensions). Une génération invalide reste refusée jusqu’à ce que
son identité change. Un worker ou un encodeur en panne indique `unavailable`
avec le motif, puis attend 30 secondes avant qu’une nouvelle requête hybride
puisse réessayer. Le worker dispose de 30 secondes pour préparer l’index et de
10 secondes pour l’encodage et le calcul des scores. Il est arrêté en cas de
dépassement, même si les requêtes continuent.

`hybridSearch.freshness` indique `sha256` quand l’empreinte des octets publiée
par le producteur correspond au texte observé. Les anciennes générations et les
vecteurs importés sur la base de l’empreinte 32 bits de Smart Connections
donnent `approximate`, avec le statut `partial` et un motif. Les vecteurs dont
le SHA-256 diffère sont écartés. Le statut `partial` signale aussi une
couverture incomplète ou l’absence de sections vérifiées. `headlessRead`
indique quand le texte Markdown a été observé.

## Validation

```bash
npm run build
npm run test:runtime
npm run test:http-headless-multiclient
HEADLESS_SERVER_VAULT=/chemin/vers/vault-dedie-ou-copie \
HEADLESS_SERVER_CACHE_DIR=.tmp/headless-server-profile-cache \
npm run smoke:headless-server-profile
```

Pour une validation longue :

```bash
HEADLESS_SERVER_VAULT=/chemin/vers/vault-dedie-ou-copie \
HEADLESS_SERVER_CACHE_DIR=/chemin/hors/vault/cache \
HEADLESS_LONG_RUN_MINUTES=120 \
HEADLESS_LONG_RUN_INTERVAL_SECONDS=60 \
npm run test:headless-long-run
```

Le rapport est écrit dans `.tmp/headless-long-run` par défaut, ou dans `HEADLESS_LONG_RUN_OUTPUT_DIR`.

Le smoke serveur vérifie que :

- le serveur démarre en `headless-readonly` ;
- les tools live/write ne sont pas enregistrées ;
- `obsidian_runtime_maintenance refresh_all` fonctionne ;
- le status runtime confirme la politique `readonly` ;
- list/read/tasks passent sur le vault ;
- le fallback local Bases est disponible.

## Écritures guarded

Seulement après validation du profil serveur en lecture seule :

1. Passer une copie ou un vault dédié en `OBSIDIAN_RUNTIME_MODE=headless-guarded`.
2. Garder `MCP_WRITE_MODE=guarded`.
3. Créer uniquement un nouveau brouillon sandbox.
4. Exiger `expectedHash` ou `expectedMtime` pour les modifications suivantes.
5. Confirmer que hash périmé et path traversal sont bloqués.

Avant un test d'écriture, créer un snapshot du vault dédié :

```bash
HEADLESS_SERVER_VAULT=/chemin/vers/vault-dedie-ou-copie npm run snapshot:vault
```

Le snapshot ne remplace pas une vraie sauvegarde, mais donne un rollback local rapide pour les tests serveur.

### Primitives d'écriture filesystem

Le planificateur Markdown utilise cette bibliothèque pour l'admission Sync. Pour chaque coffre
physique, le verrou et le journal utilisent un dossier d'état local commun aux
profils et extérieur au coffre. Le dossier par défaut est
`optimike-mcp/headless` sous `LOCALAPPDATA`, `XDG_STATE_HOME` ou
`~/.local/state`. Tous les processus qui gouvernent un même coffre doivent
utiliser le même dossier d'autorité physique, même si leurs profils ont des
dossiers d'état distincts. Utiliser un dossier local privé et non synchronisé.
Un consommateur qui fournit un dossier explicite doit le partager entre profils.

Un processus dédié détient le verrou. Après 60 secondes par défaut, le
superviseur demande une annulation coopérative. Le worker s'arrête entre deux
étapes. Les nouvelles écritures reçoivent `headless_vault_lock_overdue` tant que
le détenteur en retard conserve le verrou. Un changement vérifié reste annoncé
comme validé si l'échéance survient pendant sa validation. Le journal permet
de retrouver l'état en cas de réponse perdue.

Par défaut, aucun processus n'est arrêté de force à l'échéance. Un consommateur
peut définir `forceAfterMs` après l'échéance coopérative, jusqu'à 30 minutes
après la prise du verrou. L'arrêt forcé exige un reçu préalable durable. Le
verrou reste détenu jusqu'à l'arrêt effectif du processus. Les commandes du
worker couvrent le remplacement d'une note Markdown et sa reprise. Elles
n'exécutent aucun handler, plugin ni sous-processus. Après vérification de
l'empreinte observée, la reprise peut terminer ou abandonner une opération en
cours. Une édition externe est préservée et l'opération se termine en conflit.
Si elle est détectée avant le renommage, le worker retire le fichier temporaire
et enregistre `aborted_external_change`. Le bref intervalle entre vérification
et renommage reste sujet aux écritures externes. Sous Windows, la sortie du
serveur peut arrêter le worker de force. À l'activation, l'adaptateur appelle
`recoverOnStartup()` sous verrou. Un nouveau remplacement traite aussi une
réservation héritée. La reprise conserve le fichier publié et vérifié,
abandonne si l'original est intact ou clôt en conflit après une édition externe.

Si l'image privée a disparu ou échoue à la vérification, la reprise libère
le coffre avec l'état `conflict` et le motif `recovery_image_unavailable`.
Elle ne touche à aucun fichier du coffre. Un temporaire peut rester, faute
de chemin vérifié. Inspecter les fichiers `.optimike-*.tmp` puis reprendre
les écritures. En cas de lien physique, de dossier ou de jonction bloquante,
`headless_recovery_path_blocked` indique le chemin relatif et la correction à
appliquer avant de relancer la reprise.

Si `images.sqlite` est corrompu et qu'aucune réservation n'est en attente, la
prochaine écriture vérifie que SQLite signale une corruption dans la sauvegarde
elle-même. Sous verrou, elle supprime le fichier privé et ses fichiers annexes
ordinaires, date la dernière suppression dans le journal de métadonnées et
relance la préparation une fois. Une sauvegarde verrouillée ou temporairement
inaccessible est conservée. Si l'état privé bloque encore la reprise, l'erreur
indique le fichier concerné et la correction à apporter.

Le journal de métadonnées est limité à 8 Mio. Il purge les résultats définitifs
après 30 jours et conserve les réservations en attente. Il exclut les chemins
et le texte des notes. Un fichier SQLite local distinct garde le chemin relatif
et les images avant/après, dans la limite de 2 Mio par image et 5 Mio pour le
fichier, plus les fichiers temporaires de rollback SQLite. La réservation et
les images sont enregistrées avant la préparation du fichier temporaire ou
le remplacement. La validation ou l'abandon vérifié efface les images.
Le dossier sauvegarde doit rester privé et hors synchronisation. Les chemins
connus de OneDrive, Dropbox, Google Drive et iCloud sont refusés. Les racines
personnalisées d'autres clients de synchronisation doivent être vérifiées par
l'opérateur.

L'exclusion s'applique à un seul utilisateur et espace d'état OS. Elle ne
couvre pas deux écritures depuis Windows et WSL. WSL refuse les montages
Windows habituels sous `/mnt/<lecteur>`. Avec un autre montage, un conteneur
ou plusieurs comptes OS, désigner un seul processus d'écriture.

## Fonctions filesystem

Seulement après le palier `headless-guarded`, passer une copie ou un vault dédié en `OBSIDIAN_RUNTIME_MODE=headless-filesystem`.

1. Pour move/delete, exiger `expectedHash` ou `expectedMtime`.
2. Pour tags, limiter le contrat au texte Markdown : `tags` dans le frontmatter YAML, `#tags` inline et index local depuis le cache.
3. Pour batch frontmatter, garder le dry-run par défaut et n’autoriser que `set`.
4. Pour Bases, limiter le contrat aux fichiers `.base` YAML et aux propriétés frontmatter des notes.
   `bases_query.filter` accepte les tables de propriétés comme `{"status":"open"}`
   et les groupes `and`, `or` et `not` contenant des tables ou des expressions
   simples. Un nœud non pris en charge ou une chaîne à la racine renvoie
   `VALIDATION_ERROR`. [Voir la syntaxe du filtre](../plugins/obsidian-bases-bridge/README.md#requêtes-query).
5. Pour Canvas, limiter le contrat à la structure JSON Canvas : create, ajout de nœud texte, connexion de nœuds, validation.
6. Valider avec `npm run smoke:headless-filesystem`.

Ne jamais utiliser cette phase pour modifier des notes de production existantes tant que le profil serveur n’a pas son propre rollback et monitoring.

## Décision go/no-go serveur

Go si `test:runtime`, `smoke:headless-server-profile`, une validation longue courte puis longue, et `npm pack --dry-run` sont verts. No-go si le vault serveur synchronise encore dans le même emplacement que le Desktop vivant, si le cache est dans le vault, ou si les écritures sont activées avant snapshot/rollback.

## Échantillonner les lectures live au laboratoire

La garde SQLite de ce diagnostic exige Node 24.10 ou plus récent. Sur un
**serveur live de laboratoire** avec `OBSIDIAN_VAULT` renseigné, définir
`MCP_SHADOW_PARITY=true` et `MCP_SHADOW_SAMPLE_RATE` à un nombre strictement
positif et inférieur ou égal à 1. Un taux nul, absent ou invalide laisse le
diagnostic désactivé. Le serveur échantillonne les résultats MCP transmis
puis rejoue les requêtes admissibles dans un processus en lecture seule. Le
client reçoit la réponse habituelle. Le lanceur donne au processus un accès
en lecture au coffre ou à la copie choisie et à `dist/`, `node_modules/` et
`package.json`. Il ne lui donne aucun droit d’écriture. Le processus ignore
dotenv et ne reçoit ni les paramètres REST ni la clé du journal. La connexion
SQLite live reste dans le serveur. Le cache et l’index de liens du processus
utilisent la même connexion SQLite en mémoire, avec une garde chargée au
démarrage. Garder les secrets hors des emplacements lisibles et des cibles de
liens symboliques accessibles depuis ces emplacements. Le
[modèle de permissions de Node 24](https://nodejs.org/docs/latest-v24.x/api/permissions.html)
ne restreint pas le réseau et ne transmet pas les permissions du processus
aux threads de recherche. Le processus de rejeu et ses threads exécutent du
code et des dépendances de confiance.

Les notes sont lues directement et le processus extrait les propriétés typées
du Markdown. Les échantillons de `obsidian_list_notes` sont non concluants
(`scope`). Le lecteur live peut inclure des fichiers et des dossiers écartés
du rejeu Markdown. Filtrer sur l’extension Markdown ne suffit pas à prouver
que les deux lecteurs parcourent les mêmes dossiers. Les rapports excluent
aussi les anciennes comparaisons de listes. Pour les liens et les requêtes Operon list,
query et filtres enregistrés pris en charge, il rafraîchit son cache avant
chaque rejeu. Bases utilise la sélection stricte sur disque. La recherche
lexicale relit les fichiers. Pour un essai hybride hors ligne, ajouter
`OBSIDIAN_HEADLESS_HYBRID_SEARCH=true`, `SMART_ENV_GENERATION_POINTER`,
`SMART_ENV_QUERY_FINGERPRINT` et le chemin absolu `MCP_SHADOW_MODEL_ROOT` vers
un modèle Transformers déjà installé et compatible avec l’index. Le modèle,
l’index sémantique et son pointeur de génération doivent se trouver dans le
coffre ou la copie choisie. Installer le paquet Transformers facultatif et sa
dépendance native depuis une source de confiance. Le chargement désactive les modèles distants et le cache disque.
Un repli lexical d’une recherche hybride reste non concluant, comme le finder
Operon et les curseurs opaques.

Par défaut, le processus lit le coffre live sur disque. Un chemin absolu
`MCP_SHADOW_REPLICA` peut désigner une copie séparée. Dans ce cas, il faut un
reçu `OBSIDIAN_SYNC_HEARTBEAT_FILE` courant, lié à la copie et stable pendant
le rejeu. Le serveur lit le reçu en dehors du processus de rejeu. Un pull en
cours ou un reçu modifié rend l’échantillon non concluant.
La mesure décrit un rejeu borné et les champs comparés comprennent le texte,
les propriétés, les voisinages de liens, les éléments et leur ordre. Les reçus,
horodatages et autres champs de provenance propres au moteur sont exclus de
la comparaison. Les données manquantes, refus, plantages et délais dépassés
sont exclus du taux d’accord.

L’intervalle minimal est de 15 secondes (`MCP_SHADOW_MIN_INTERVAL_MS`). S’il
vaut zéro, `MCP_SHADOW_QUEUE_SIZE` borne la file (4 par défaut). Le délai est
de 30 secondes au démarrage, puis de 5 secondes (`MCP_SHADOW_COLD_BUDGET_MS` et
`MCP_SHADOW_BUDGET_MS`). Le taux s’applique aux requêtes pour lesquelles une
place est disponible. La fraction effectivement comparée peut baisser sous
charge. Le processus est réutilisé entre les échantillons et s’arrête après
cinq minutes d’inactivité.

Lors d’une mesure indépendante d’une heure sous Windows sur 8 800 notes
synthétiques, à 10 % et avec l’intervalle par défaut, l’ancienne limite
d’inactivité de 30 secondes a entraîné 33 démarrages pour 139 échantillons.
Les processus de rejeu ont consommé au moins 74 secondes de CPU, avec une
médiane de 2,0 secondes par processus et un pic de mémoire résidente de
155 Mio. Le serveur live a consommé environ 1,1 seconde de CPU supplémentaire
sur l’heure. La limite de cinq minutes garde la mémoire allouée plus longtemps
entre les échantillons et réduit les démarrages à froid. Le coût CPU dépend de
l’espacement des échantillons, des outils sollicités et de la taille du coffre.

Après compilation, `node dist/shadow-parity.js report` affiche les accords,
les écarts et les cas non concluants. L’état reste dans le répertoire local
de l’application ou dans `MCP_SHADOW_STATE_DIR`, hors coffre, copie et dépôt.
Utiliser un dossier privé. Le journal contient des formes bornées, des codes
et des empreintes à clé pour les requêtes et les chemins. Si un partage est
nécessaire, transmettre seulement `shadow.jsonl`. Le dossier contient aussi
`fingerprint.key`, qui reste privée. Les commandes `pause` et `resume`
utilisent le même dossier et exigent `OBSIDIAN_VAULT` dans leur environnement.
Le [juge natif planifié](../scripts/native-oracle/host-judge/README.fr.md)
reste disponible pour le banc Sync synthétique.
