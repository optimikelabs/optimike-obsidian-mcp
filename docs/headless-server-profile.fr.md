# Profil serveur headless

Version anglaise : [headless-server-profile.md](headless-server-profile.md)

Documentation liée : [Pilote Linux headless multi-client](headless-multiclient-pilot.fr.md)

Docs liées : [README](../README.fr.md), [Guide d’exploitation](../OPERATIONS.fr.md), [Matrice des capacités runtime](runtime-capability-matrix.fr.md), [Guide de routage MCP](mcp-routing-guide.fr.md)

Ce profil sert à valider un serveur dédié ou une copie Sync. Il garde une posture stable : lecture seule d’abord, écritures guarded seulement après preuve du profil en lecture seule.

## Sélection Bases sur disque en option

Définir `OBSIDIAN_HEADLESS_BASES_SELECTION=true` avec
`OBSIDIAN_RUNTIME_MODE=headless-readonly`, un coffre configuré et le cache
partagé activé pour que `bases_query` sélectionne directement sur disque.
Le fichier Base et son inventaire sont relus dans le coffre. La sélection suit
le gestionnaire natif `base:query` utilisé par le Bridge Bases en mode live.
Seuls les fichiers Markdown, y compris les extensions `.MD` en majuscules,
peuvent figurer dans les résultats. L’interface Bases peut aussi afficher des
pièces jointes. Donner le chemin relatif exact du
fichier `.base` et, si nécessaire, le nom exact de la vue. Sans nom, la
première vue est utilisée. La liste et le schéma suivent leur parcours habituel.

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

La limite de vue accepte un entier positif ou nul représentable exactement en
JavaScript. Zéro laisse la vue sans limite. Une limite positive conserve les
premières lignes dans l’ordre natif vérifié, avant le filtre, le tri et la
pagination de la requête. Le tri numérique de la requête est alors prioritaire.
Ses égalités sont départagées par l’ordre natif lorsqu’il peut être établi. Le sélecteur vérifie l’ordre
naturel des chemins, puis le tri enregistré ou le tri par nom de fichier par
défaut. Les tris enregistrés pris en charge utilisent le nom, le chemin ou des
propriétés numériques, avec les valeurs manquantes à la fin. Lorsqu’il dépend
de cet ordre, le sélecteur exige des chemins ASCII qui se départagent de la
même manière dans les langues fournies avec Obsidian 1.15.1. Si l’ICU de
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
qui ont plusieurs liens physiques. Ces fichiers peuvent apparaître dans les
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
sceau dans un journal privé hors du coffre, avec `applyAllowed: false`. Les
réglages de Frontmatter Date Manager et le fuseau du coffre servent à préparer
les dates dans le contenu scellé. Chaque fichier du coffre reste intact. Un
reçu Sync absent, périmé ou en cours bloque tout nouveau plan et ne fournit
aucune référence. Un reçu de plan existant reste consultable par sa référence.
Chaque nouveau reçu Sync invalide tous les plans en attente, même si le pull
laisse le coffre intact. C’est voulu. Un sceau reste valide uniquement pour le
reçu Sync qu’il a enregistré.
L'argument `proposal` du plan texte permet aussi de vérifier l'empreinte du
coffre et la version de base d'une proposition de patch préparée hors ligne.

## Provenance des horodatages sur activation

Définir `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE=true` sur le serveur pour
activer les statistiques vérifiées sur disque dans `obsidian_read_note` en
mode `headless-*`. La valeur par défaut est `false`. Une lecture JSON ou
Markdown avec `includeStat: true` vérifie alors sur disque la note trouvée
dans le cache. Si la vérification échoue, le service renvoie une erreur.

`stats.modifiedTime` vient du mtime observé sur disque. Le champ numérique
`content.stat.ctime` donne la date de naissance locale du fichier, ou son ctime
en repli. `statProvenance` indique que cette valeur est locale, car deux
répliques Sync peuvent avoir des dates de naissance différentes.

`stats.createdTime` utilise une propriété de création admissible de
Frontmatter Date Manager, à la minute ou à la seconde. Régler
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
diagnostic désactivé. Le client reçoit la réponse habituelle : la mesure a lieu
après la livraison, sur une copie du résultat livré.

### Ce qui est mesuré

Avec `MCP_SHADOW_TARGET_URL`, chaque lecture échantillonnée est envoyée, avec
les mêmes arguments, à la **cible en service**, et sa réponse est comparée à la
réponse live. Seul ce mode produit des compteurs qui décrivent la cible. Sans URL
de cible, le serveur rejoue la lecture dans un processus local isolé. Ce rejeu
est un diagnostic : sa campagne porte `measuredBy: "local-replay"`, n’est jamais
additionnée aux compteurs de la cible et ne doit pas être publiée comme le
chiffre de la cible.

Seuls les outils de lecture suivis (`obsidian_read_note`,
`obsidian_get_frontmatter`, `obsidian_note_links`, `obsidian_list_notes`,
`obsidian_global_search`, `bases_query` et les quatre lectures Operon) et
`obsidian_runtime_status`, en lecture seule, peuvent quitter l’instrument. Tout
autre outil est refusé avant l’envoi. `MCP_SHADOW_TARGET_TOKEN` n’est transmis
que dans l’en-tête d’authentification ; aucune ligne de journal, aucun fichier
de compteurs, rapport ou diagnostic ne le contient. La cible doit être en HTTPS
ou sur une adresse HTTP locale.

La cible de référence emploie la configuration Docker sous WSL, avec
`headless-guarded`, le profil `operational`, le cache activé et sa source
`filesystem` (`profiles/guarded-read-target.env`). Le profil peut aussi
déclarer `TZ`, `LANG`, `LC_ALL` ou `OPTIMIKE_VAULT_TIMEZONE`. Le profil cible ne
publie ni `obsidian_get_frontmatter` ni `obsidian_note_links`. Ces appels restent
dans `sampled` et dans `absentOnTarget`. Une liste de fichiers dont le périmètre
est incertain reste classée `scope`. Une lecture Operon qui exige un snapshot
absent ou le Bridge est un refus. Une cible guarded garde son snapshot Operon
dans sa base de cache : une cible démarrée avec un cache neuf refuse donc les
lectures Operon pendant toute la campagne. Une cible guarded évalue toujours
les Bases localement. Sa réponse `bases_query` diffère de celle de Desktop
(champs de l’instantané, `warnings`, propriétés des lignes) : ces échantillons
comptent dans `engine`, et le chiffre de la cible inclut cet écart.

### Identité de la cible

En mode `headless-guarded`, `obsidian_runtime_status` publie une
`shadowIdentity` : version du paquet, commit du build (`MCP_BUILD_COMMIT`),
empreinte du code compilé (fins de ligne normalisées), versions de Node, d’ICU,
d’Unicode et de la base des fuseaux, fuseau effectif avec deux décalages témoins,
fuseau du coffre, locale par défaut pour le formatage et le tri, nombre et
empreinte des chemins de fichiers du coffre (dossiers cachés exclus) et un
identifiant de démarrage. Au démarrage, l’instrument calcule les mêmes éléments
pour le processus live et refuse d’échantillonner, avec un motif sur stderr, dès
que l’un d’eux diffère :

| Motif | Ce qu’il faut aligner |
| --- | --- |
| `the target runs different code from the live build` | Construire l’image depuis le commit live, à partir d’un `dist/` propre. |
| `the target was built from a different commit` | Le même commit des deux côtés (`MCP_BUILD_COMMIT`). |
| `the target uses a different ICU version` (ou Unicode, base des fuseaux) | La même version de Node des deux côtés. |
| `time zones differ (live …, target …)` | Le `TZ` de la cible égal au fuseau live. |
| `vault time zones differ` | `OPTIMIKE_VAULT_TIMEZONE` (ou l’ancien `OPERON_TIMEZONE`) identique des deux côtés. |
| `locales differ (live …, target …)` | Le `LANG` de la cible égal à la locale live. |
| `the target reads a different vault or copy (file sets differ)` | Monter le coffre live, ou déclarer la copie avec `MCP_SHADOW_REPLICA`. |
| `the target does not match the qualified profile` | La configuration de lecture et le catalogue de la qualification. |

Un écart n’est jamais masqué : rien n’impose UTC ni une locale d’un côté ou de
l’autre. Plusieurs lectures trient selon la locale du processus, dont l’ordre
des Bases locales ; la locale fait donc partie de l’identité au lieu d’être
normalisée. Obsidian Desktop ordonne les lignes de Bases avec le collateur de sa
propre langue d’affichage (voir les notes de sélection plus haut), que
l’instrument ne peut pas lire : choisir la locale de la cible en conséquence.

Après **chaque** appel à la cible, l’instrument revérifie l’identité. Un nouvel
identifiant de démarrage, une cible injoignable ou une identité modifiée classe
cet échantillon en `target-incident` ou `target-mismatch` (dans
`otherInconclusiveReasons`). Un délai dépassé compte en `budget`. L’échantillon
suivant est mesuré normalement dès que l’identité est de nouveau vérifiée : un
incident ne contamine jamais le reste de la campagne. Si l’identité stable change
(code, fuseau, locale, réglages), tous les échantillons restent en
`target-mismatch` jusqu’au rétablissement de la cible.

### Preuve de révision

Pour un écart, l’instrument vérifie chaque fichier cité par l’une ou l’autre
réponse. Pour les résultats de recherche, il utilise le chemin physique fourni
quand son identité dans le coffre correspond au chemin affiché. Un fichier cité par le live, absent ou modifié après la livraison, donne
`temporal`. Quand la cible lit le coffre live, un fichier ordinaire dont le mtime
est antérieur ou égal à la livraison classe l’écart en `engine`, y compris si les
octets diffèrent à mtime identique ; un chemin inexistant cité seulement par la
cible compte aussi en `engine`. Quand `MCP_SHADOW_REPLICA` déclare une copie
séparée, l’instrument compare au moment de la mesure le SHA-256 de chaque fichier
cité dans le coffre live et dans la copie. Des fichiers identiques classent
l’écart en `engine` : une cible qui répond faux sur une copie identique compte
fausse. Un fichier différent ou présent d’un seul côté compte en
`unknownRevision`, raison `replica-revision`. Un fichier de la copie modifié après
le début de l’appel compte en `temporal`. Le mtime est un indice opérationnel :
un changement qui préserve la date peut échapper à cette vérification.

### Qualifier l’instrument avant la campagne

La qualification démarre un serveur MCP guarded en HTTP local sur un coffre
synthétique temporaire et fait tourner l’instrument contre lui ; les fautes sont
injectées dans les réponses de la cible à l’intérieur du seul processus de
qualification. Un essai complet doit classer correctement 750 témoins, 100
réponses fausses (25 contenus altérés, 25 résultats manquants, 25 chemins
inventés et 25 NOT_FOUND sur note stable), 100 refus Operon et 50 modifications
réelles de fichier. Chaque ligne du journal est vérifiée. Le rapport consigne les
empreintes de configuration de lecture et de catalogue de la cible, son identité
servie et l’empreinte de l’instrument. Il est authentifié par une clé privée
(`MCP_SHADOW_QUALIFICATION_KEY`, par défaut
`<état local>/optimike-obsidian-mcp/shadow-qualification.key`) : un rapport écrit
ou modifié à la main est refusé. Quiconque lit cette clé peut toutefois en
fabriquer un. Après un échec, le nouvel essai repart de zéro dans un nouveau
rapport. La lancer sur l’hôte live, dans son fuseau et sa locale.

### Campagne de sept jours sous Windows avec une cible Docker

Le service live, la qualification et l’image doivent venir du même commit.
Conserver la preuve, le jeton, l’échéance et les compteurs dans un dossier privé
hors du coffre et du dépôt ; les commandes ci-dessous l’appellent `$Private`.

1. Préparer le dossier privé et le build sur l’hôte Windows (PowerShell 7,
   Node 24.17.0 comme dans l’image) :

   ```powershell
   $Private = Join-Path $env:LOCALAPPDATA 'optimike-shadow-campaign'
   New-Item -ItemType Directory -Force -Path $Private | Out-Null
   icacls $Private /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null
   git switch --detach <commit>
   Remove-Item -Recurse -Force dist -ErrorAction SilentlyContinue
   npm ci
   npm run build
   $Commit = git rev-parse HEAD
   ```

2. Qualifier (un nouveau rapport à chaque essai) :

   ```powershell
   $env:MCP_SHADOW_QUALIFICATION_KEY = Join-Path $Private 'qualification.key'
   $Report = Join-Path $Private ("qualification-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')
   node scripts/qualify-shadow-parity.mjs --report $Report
   ```

3. Construire l’image cible depuis le même commit, dans WSL, à partir d’une
   copie propre de `$Commit` :

   ```sh
   docker build --build-arg MCP_BUILD_COMMIT="$(git rev-parse HEAD)" -t optimike-mcp-target:"$(git rev-parse --short HEAD)" .
   ```

4. Démarrer la cible avec un volume de cache neuf, le profil guarded, le fuseau
   et la locale du live, le coffre monté en lecture seule et un secret JWT gardé
   hors du dépôt. Supprimer le volume de cache avant chaque nouvelle campagne pour
   que la cible démarre vide :

   ```sh
   docker volume rm optimike-shadow-cache 2>/dev/null; docker volume create optimike-shadow-cache
   docker run -d --name optimike-shadow-target --restart unless-stopped \
     --env-file profiles/guarded-read-target.env \
     -e TZ=Europe/Paris -e LANG=fr_FR.UTF-8 \
     -e OBSIDIAN_VAULT=/vault -e OBSIDIAN_SHARED_CACHE_DB_PATH=/cache/shared-cache.sqlite \
     -e MCP_TRANSPORT_TYPE=http -e MCP_HTTP_HOST=0.0.0.0 -e MCP_HTTP_PORT=3010 \
     -e MCP_AUTH_MODE=jwt -e MCP_AUTH_SECRET_KEY="$SHADOW_JWT_SECRET" -e MCP_WRITE_MODE=readonly \
     -e MCP_HTTP_IDENTITY_RATE_LIMIT_MAX=5000 -e MCP_HTTP_PREAUTH_RATE_LIMIT_MAX=5000 \
     -v <coffre-ou-copie>:/vault:ro -v optimike-shadow-cache:/cache \
     -p 127.0.0.1:3010:3010 optimike-mcp-target:<commit-court>
   ```

   Remplacer `Europe/Paris` et `fr_FR.UTF-8` par les valeurs du live. Le
   contrôle de démarrage refuse toute autre combinaison. Chaque échantillon coûte
   trois requêtes authentifiées (la lecture, `tools/list` et
   `obsidian_runtime_status`) ; la limite par défaut de 100 requêtes par identité
   et par 15 minutes transformerait des échantillons en `target-incident`, d’où
   les limites relevées.

5. Créer un jeton pour l’instrument sur l’hôte Windows (HS256, même secret,
   valide au-delà de l’échéance) et le ranger dans `$Private` :

   ```powershell
   $env:SHADOW_JWT_SECRET = Read-Host -MaskInput 'JWT secret'
   node -e "import('jose').then(async ({SignJWT})=>process.stdout.write(await new SignJWT({cid:'shadow-instrument',scp:['vault:read']}).setProtectedHeader({alg:'HS256'}).setIssuedAt().setExpirationTime('9d').sign(new TextEncoder().encode(process.env.SHADOW_JWT_SECRET))))" | Set-Content -NoNewline (Join-Path $Private 'target.token')
   Remove-Item Env:SHADOW_JWT_SECRET
   ```

6. Fixer l’échéance une seule fois et la réutiliser à chaque redémarrage :

   ```powershell
   if (-not (Test-Path (Join-Path $Private 'end-at.txt'))) {
     (Get-Date).ToUniversalTime().AddDays(7).ToString('o') | Set-Content -NoNewline (Join-Path $Private 'end-at.txt')
   }
   ```

7. Ajouter ces variables au service live, puis le redémarrer :

   | Variable | Valeur |
   | --- | --- |
   | `MCP_SHADOW_PARITY` | `true` |
   | `MCP_SHADOW_SAMPLE_RATE` | `0.1` |
   | `MCP_SHADOW_QUALIFICATION` | le chemin du rapport (`$Report`) |
   | `MCP_SHADOW_QUALIFICATION_KEY` | `$Private\qualification.key` |
   | `MCP_SHADOW_STATE_DIR` | un dossier neuf, par exemple `$Private\state` |
   | `MCP_SHADOW_END_AT` | le contenu de `end-at.txt` |
   | `MCP_SHADOW_TARGET_URL` | `http://127.0.0.1:3010/mcp/operational` |
   | `MCP_SHADOW_TARGET_TOKEN` | le contenu de `target.token` |
   | `MCP_SHADOW_TARGET_INITIAL_CACHE` | `empty` (volume neuf à l’étape 4) |
   | `MCP_BUILD_COMMIT` | `$Commit` |
   | `MCP_SHADOW_REPLICA` | seulement si la cible lit une copie séparée lisible depuis Windows |

   Vérifier ensuite que le stderr du service ne contient aucune ligne
   `Shadow parity could not start`. Un refus donne l’un des motifs du tableau
   ci-dessus.

   **Décision du propriétaire, facultative :** le service live peut aussi passer
   en lecture seule pendant les sept jours (`MCP_WRITE_MODE=readonly`,
   `OPERON_MUTATIONS_ENABLED=false`, `MCP_ASSET_IMPORT_ENABLED=false`). Moins
   d’écritures donne moins d’échantillons `temporal`, mais la campagne mesure
   alors un trafic sans écriture. L’instrument fonctionne dans les deux cas.

8. Contrôle quotidien (PowerShell, lecture seule) :

   ```powershell
   $env:MCP_SHADOW_STATE_DIR = Join-Path $Private 'state'
   $r = node dist/shadow-parity.js report | ConvertFrom-Json
   $r.campaigns | ForEach-Object { [pscustomobject]@{ measuredBy = $_.target.measuredBy; eligible = $_.campaign.totals.eligible; delivered = $_.campaign.totals.delivered; sampled = $_.campaign.totals.sampled; exact = $_.campaign.totals.exact; engine = $_.campaign.totals.engine; reasons = ($_.campaign.totals.otherInconclusiveReasons | ConvertTo-Json -Compress) } }
   Get-PSDrive -Name (Split-Path $Private -Qualifier).TrimEnd(':') | Select-Object Used, Free
   Get-ChildItem $env:MCP_SHADOW_STATE_DIR | Measure-Object Length -Sum
   ```

   À vérifier : une seule campagne, `measuredBy` = `target`, `sampled` égal à
   `delivered` ; `sampled` augmente chaque jour (comparer avec la veille) ; `cache-unverified` et
   `snapshot-unverified` restent à 0 en mode cible ; `budget`, `target-incident`
   et `target-mismatch` restent faibles (un `target-mismatch` qui grimpe signale
   une cible modifiée : arrêter et corriger) ; l’espace disque libre reste
   au-dessus de quelques centaines de Mo (le journal tourne à 4 Mio, les fichiers
   de compteurs restent petits). Une deuxième entrée de campagne signale une
   cible redéployée avec une autre identité. `campaign.publishable` reste faux
   tant que le service tourne (son coordinateur est ouvert) ; après l’échéance,
   arrêter proprement le service : le chiffre n’est publiable qu’une fois tous
   les coordinateurs fermés proprement.

### Champs comparés

En rejeu local, le processus lit le coffre live sur disque. Un chemin absolu
`MCP_SHADOW_REPLICA` peut désigner une copie séparée. Dans ce cas, il faut un
reçu `OBSIDIAN_SYNC_HEARTBEAT_FILE` courant, lié à la copie et stable pendant
le rejeu. Le serveur lit le reçu en dehors du processus de rejeu. Un pull en
cours ou un reçu modifié rend l’échantillon non concluant.
La mesure décrit un rejeu borné, pas un instantané atomique de Desktop et du
disque. La comparaison part de la réponse entière servie au client, objets et
tableaux imbriqués compris : un champ ajouté plus tard à un outil est donc
comparé par défaut. Seuls les champs ci-dessous sont écartés. La liste, avec
une raison par champ, est `shadowComparisonExclusions` dans
`src/services/shadowParity/compare.ts`. Un test échoue si un outil rejoué sert
un champ ni comparé ni listé.

| Outil | Champs écartés | Raison |
| --- | --- | --- |
| `obsidian_read_note` | `headlessRead`, `provenance` | Source de lecture et heure d’observation émises par le seul lecteur filesystem. Les lectures partielles sont refusées avant comparaison. |
| `obsidian_get_frontmatter` | `message` | Texte de confirmation émis par le seul chemin Desktop. Il répète la clé demandée. |
| `obsidian_note_links` | `backend`, `provenance`, `outgoing[].provenance`, `cache.freshness.observedAt`, `cache.freshness.reason`, `indexFreshness`, `indexCoverage` | Moteur servant, heure d’observation et avis de l’index de liens filesystem. Un index en retard ou incomplet est refusé avant comparaison. |
| `obsidian_global_search` | `message`, `headlessRead`, `provenance`, `scanStartedAt`, `mode`, `hybridSearch`, `results[].diskPath`, `results[].score` | Texte de stratégie, avis filesystem et détails du classement. Les comptes, les pages, l’ordre et chaque champ des résultats sont comparés. La vérification de révision utilise `diskPath`. |
| `bases_query` | `source`, `freshness`, `upstreamSync`, `baseSnapshot.bindingFingerprint` | Moteur servant et sa liaison. Le chemin, l’empreinte et la version de contrat de l’instantané sont comparés. |
| Liste, requête et filtre enregistré Operon | `source`, `capabilities`, `limitations`, `settingsSignature`, `generation`, `snapshotSchemaVersion`, versions, heures d’instantané et de rafraîchissement, `freshness`, `cacheStatus`, `partial`, avis de fuseau horaire et, par tâche, `revision`, `sourceKind`, `sourceMtime`, `operonVersion`, `bridgeVersion` | Autorité de lecture et fraîcheur de chaque moteur, comme dans la vérification de parité headless d’Operon. Les champs et dates des tâches sont comparés. Les réponses partielles sont refusées avant comparaison. |

Deux normalisations demeurent : le chemin d’une note est comparé dans sa forme
NFC relative au coffre, et ses tags comme un ensemble. Les résultats de
recherche, les lignes Bases et les tâches Operon sont appariés ligne à ligne :
un écart nomme la ligne absente, en trop, modifiée ou déplacée.
`obsidian_list_notes` et `operon_find_tasks` ne sont jamais comparés.

### Taux et compteurs

L’intervalle minimal est de 15 secondes (`MCP_SHADOW_MIN_INTERVAL_MS`). S’il
vaut zéro, `MCP_SHADOW_QUEUE_SIZE` borne la file (4 par défaut). L’appel à la
cible est borné par `MCP_SHADOW_BUDGET_MS` (5 secondes par défaut) et chaque
contrôle d’identité par `MCP_SHADOW_COLD_BUDGET_MS` (30 secondes par défaut). Le taux s’applique aux requêtes pour lesquelles une
place est disponible. La fraction effectivement comparée peut baisser sous
charge. L’échantillon n’est pas uniforme dans le temps : avec l’intervalle
minimal, le premier appel éligible après un temps calme a le plus de chances
d’être retenu, et les rafales sont sous-représentées.

Après compilation, `node dist/shadow-parity.js report` affiche les accords,
les écarts et les cas non concluants. L’état reste dans le répertoire local
de l’application ou dans `MCP_SHADOW_STATE_DIR`, hors coffre, copie et dépôt.
Démarrer chaque campagne, par exemple de sept jours, dans un dossier privé neuf
et vide, puis le conserver entre les redémarrages.

Avant de pouvoir échantillonner, un coordinateur écrit le manifeste de campagne
`campaign.json` (identifiant et date de début) si le dossier n’en a pas, puis
son propre enregistrement `coordinator-<id>.json`. Les deux fichiers sont
écrits durablement sur disque avant que le serveur serve du trafic. Un
coordinateur qui ne peut pas les écrire, par exemple dans un dossier en lecture
seule, n’échantillonne rien. Il affiche `shadow-campaign-unavailable` avec son
identifiant sur stderr au démarrage, puis de nouveau à l’arrêt avec le nombre
d’appels non mesurés. Le rapport existant décrit alors toujours sa propre
campagne. Chaque coordinateur enregistré remplace son fichier de compteurs
`coordinator-<id>.counts.json` après chaque changement et le marque fermé lors
d’un arrêt propre. Les compteurs survivent à la rotation du journal détaillé.
Lire `campaign.id`, `campaign.startedAt` et `campaign.coordinators`, qui liste
les coordinateurs enregistrés (`registered`) avec leurs heures de début et
d’arrêt propre, et ceux arrêtés proprement (`closedCleanly`). Lire
`campaign.totals` pour toute la période et `campaign.tools` pour le détail par
outil. Un dossier vide ou contenant uniquement un ancien journal JSONL renvoie
`campaign: null`, car le trafic éligible y est inconnu. Un fichier de
coordinateur illisible ou appartenant à une autre campagne fait échouer le
rapport.

Chaque rapport de campagne appartient à une seule cible mesurée. En présence de
plusieurs cohortes (un rejeu local et une campagne cible, ou une cible
redéployée avec une autre identité), `campaign` vaut null ; lire chaque entrée
de `campaigns`, qui porte son `fingerprint`, sa `target` et son propre rapport
de campagne.

| Compteur de campagne | Ce qu’il mesure |
| --- | --- |
| `eligible` | Appels aux outils suivis observés par le diagnostic actif, y compris les appels écartés au tirage, par saturation ou par l’intervalle minimal, et les réservations annulées avant livraison. |
| `delivered` | Résultats live échantillonnés et livrés au client. Chacun est compté à la livraison, avant tout rejeu, pause, arrêt ou erreur. |
| `sampled` | Résultats livrés dont la mesure est terminée ou inachevée, y compris les rejeux ou appels à la cible en erreur, refusés ou mis en pause. Égal à `delivered` pour chaque coordinateur aux comptes cohérents. |
| `comparable` | Projections exactes et divergences établies sur la même révision du contenu. |
| `exact` | Projections publiques complètes, identiques sur tous les champs comparés. |
| `headlessRefused` | Refus explicites reconnus dans la réponse de la cible. Les exclusions du coordinateur, erreurs live et réponses incomplètes sont comptées ailleurs. |
| `inconclusive` | Autres résultats échantillonnés, dont les mesures inachevées, les incidents, les écarts temporels et les écarts de révision inconnue. |

Publier seulement si le rapport indique `campaign.publishable: true`. Il faut
que chaque coordinateur enregistré se soit arrêté proprement, qu’aucune
sauvegarde n’ait échoué et que `sampled` égale `delivered` pour chaque
coordinateur. `campaign.unpublishableReasons` nomme chaque condition manquante :
`no-coordinators`, `unclosed-coordinators`, `save-failures` ou
`uncounted-deliveries`. Un coordinateur s’enregistre avant de pouvoir
échantillonner : un coordinateur actif rend donc le rapport provisoire dès son
démarrage, avant même son premier échantillon. Un coordinateur tué ou privé
d’alimentation ne s’arrête jamais proprement, et sa campagne reste non
publiable. Après une telle interruption, démarrer une nouvelle campagne dans un
nouveau dossier.

Publier `agreementLowerBound = exact / sampled`. Sur les mêmes appels échantillonnés,
publier les parts refusée (`headlessRefusedRate`), fausse (`engineRate`) et indéterminée
(`indeterminateRate`), avec les comptes par raison. Une erreur de la cible, y compris
NOT_FOUND sur une note stable, compte dans `engine`. Les fichiers souvent modifiés
peuvent masquer un défaut dans `temporal`. Le taux secondaire
`agreementRateAmongComparable = exact / (exact + engine)` se calcule parmi les
seules réponses comparables. Refus, délais dépassés, plantages, données
manquantes, pauses et autres non-concluants en sont exclus, mais restent dans
le dénominateur `sampled` de `agreementLowerBound`. Chaque taux vaut null si son
dénominateur est nul.

Pour les lectures de notes, `sha256` protège les préconditions d’écriture
fondées sur l’empreinte. Le chemin identifie le fichier renvoyé et utilise la
forme NFC relative au coffre. Le `stat` brut inclut la taille en octets, la
date de modification et celle de création. Les `stats` formatées incluent les
dates affichées et l’estimation de jetons. La provenance qualifie la date de
création annoncée. Une date locale ou indisponible ne peut remplacer une date
live de provenance différente, même si les chaînes ou les nombres coïncident.
Pour la recherche, les champs de page, `hasMore`, `nextPage`, les fichiers hors
page `alsoFoundInFiles` et leur total pilotent la navigation. Pour Bases, `page`
identifie la tranche demandée, `evaluate` indique si les formules ont été
calculées et `baseSnapshot` lie les lignes au chemin et à l’empreinte du
fichier Base. Un champ servi manquant ou différent constitue un écart de
valeur. À révision identique, cet écart compte dans `engine`.

Pour un écart, le worker vérifie sur le montage live les fichiers référencés par
l’une ou l’autre réponse. Pour les résultats de recherche, il utilise le chemin
physique fourni quand son identité dans le coffre correspond au chemin affiché.
Un fichier cité par le live, absent ou modifié après livraison, donne
`temporal`. Un chemin inexistant cité seulement au rejeu compte dans `engine`. Si tous sont ordinaires et ont un mtime antérieur ou égal à la livraison,
l’écart compte dans `engine`, y compris si les octets diffèrent à mtime identique.
Le mtime est un indice opérationnel : un changement qui préserve la date peut
échapper à cette vérification. Les chemins hors page de `alsoFoundInFiles`
n’ont pas d’orthographe disque vérifiée : la vérification les ignore, et un
écart limité à eux compte dans `engine`. `unknownRevisionReasons` ventile les
cas sans preuve (copie séparée, heure de livraison absente, chemin absent ou
dangereux, échec du stat, anciens compteurs).

`unknownRevisionReasons` nomme aussi les copies différentes (`replica-revision`)
et les copies séparées du rejeu local (`replica`).

La commande `pause` arrête les rejeux, pas le comptage. Une réponse livrée
pendant la pause reste dans `sampled` comme non concluante, avec la raison
`paused`, et ouvre l’intervalle minimal comme tout échantillon. Un échec de
préparation après l’enregistrement (coffre, copie ou dossier d’état
indisponible) est compté dans `setupFailures` pour l’échantillon livré et
affiche `shadow-setup-failure` avec l’identifiant du coordinateur. Une erreur
inattendue du coordinateur laisse l’échantillon non concluant avec la raison
`coordinator-error` et affiche `shadow-coordinator-error`. Chaque sauvegarde
échouée, y compris un ajout au journal détaillé, affiche `shadow-save-failure`
avec l’étape et l’identifiant du coordinateur, et incrémente son
`saveFailures`. Les compteurs restent en mémoire, et la sauvegarde réussie
suivante les écrit avec le nombre d’échecs. Toute sauvegarde échouée rend la
campagne non publiable. Si la sauvegarde finale de l’arrêt échoue, le
coordinateur affiche `shadow-campaign-unpublishable` et n’enregistre jamais
d’arrêt propre. Un arrêt qui dépasse son délai affiche `shadow-shutdown-timeout`
et laisse lui aussi le coordinateur non fermé. Tant que les sauvegardes
échouent, le rapport peut montrer des comptes plus anciens sans échec de
sauvegarde, mais le coordinateur reste non fermé. Conserver stderr pour la
campagne.

À la racine du rapport, `tools`, `differences`, `inconclusive` et `replicaLagMs`
décrivent les lignes JSONL conservées, y compris les anciennes. Les non-concluants
de ce diagnostic incluent les refus. L’ancien champ `agreementRate` s’appelle
désormais `agreementRateAmongComparable`. Pour partager les résultats de campagne,
transmettre `campaign.id`, `campaign.publishable`,
`campaign.unpublishableReasons`, `campaign.saveFailures` et les comptes
pertinents dans `campaign.totals` ou `campaign.tools`. Pour un diagnostic détaillé,
`shadow.jsonl` contient des formes bornées, des codes et des empreintes à clé
pour les requêtes et les chemins. Le dossier contient aussi
`fingerprint.key`, qui reste privée. Les commandes `pause` et `resume`
utilisent le même dossier et exigent `OBSIDIAN_VAULT` dans leur environnement.
Une campagne en pause ne mesure rien ; ses appels restent comptés dans `eligible`.

### Diagnostic par rejeu local

Sans URL de cible, le serveur rejoue les requêtes admissibles dans un processus
séparé en lecture seule. Le lanceur lui donne un accès en lecture au coffre ou à
la copie choisie et à `dist/`, `node_modules/` et `package.json`, sans aucun
droit d’écriture. Le processus ignore dotenv et ne reçoit ni les paramètres REST
ni la clé du journal. Il utilise SQLite en mémoire sous garde et tourne dans le
fuseau live, sauf si le profil cible déclare `TZ`. Le
[modèle de permissions de Node 24](https://nodejs.org/docs/latest-v24.x/api/permissions.html)
ne restreint pas le réseau. Pour simuler un cache cible vide, déclarer
`MCP_SHADOW_TARGET_INITIAL_CACHE=empty` (et `MCP_SHADOW_TARGET_INITIAL_SNAPSHOT=empty`) ;
sinon les appels dépendants comptent dans `stateUnreproduced`. Après la perte du
processus de rejeu, les lectures qui dépendent de son ancien cache restent
indéterminées : c’est l’une des raisons pour lesquelles le rejeu ne peut pas
remplacer la cible. Une copie séparée exige un reçu
`OBSIDIAN_SYNC_HEARTBEAT_FILE` courant et lié à la copie, et ses écarts comptent
en `unknownRevision` (`replica`).

Le [juge natif planifié](../scripts/native-oracle/host-judge/README.fr.md)
reste disponible pour le banc Sync synthétique.
