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
Sans nom, la première vue est utilisée. `bases_list` garde sa liste habituelle.

`bases_get_schema` n’est servi que par le Bridge Bases. Dans tous les modes
headless, il renvoie `base_schema_requires_obsidian` (`SERVICE_UNAVAILABLE`,
`retryable: false`) pour toute Base, sans lire le fichier : un schéma
reconstruit depuis le YAML du `.base` différerait de la réponse de Desktop.
Ouvrir Obsidian Desktop avec le runtime live pour lire un schéma.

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

`props` contient aussi les colonnes de la vue, comme avec Obsidian. Elles sont
lues pour la page rendue seulement et ne causent jamais de refus : `warnings`
nomme les colonnes qui ne sont pas rendues (taille et dates du fichier, noms de
propriété inhabituels) et compte les notes dont l’en-tête ne peut pas être lu
exactement comme Obsidian le lit.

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
`freshness: local-disk`, `upstreamSync`, `warnings` et un
`baseSnapshot` lié au coffre local. La réponse reflète une
observation vérifiée du disque local. `upstreamSync` vaut `unknown` sauf si le reçu
Sync facultatif décrit plus bas est configuré ; la réponse porte alors la même
preuve Sync que les lectures directes.
Le réglage est désactivé par défaut et reste sans effet dans les autres modes.

### Palier déclaré des Bases

`OBSIDIAN_HEADLESS_BASES_DECLARED=true` permet à `bases_query` de répondre, en
`headless-readonly`, `headless-guarded` et `headless-filesystem`, aux Bases que
le sélecteur strict refuse. Le réglage est désactivé par défaut : la route par
défaut renvoie toujours la page exacte du sélecteur strict ou un refus. Le
sélecteur strict reste prioritaire : quand il prouve une page, la réponse ne
change pas. Le compilateur de configurations ciblées, s'il est activé, passe
avant et ne sert toujours aucune ligne.

Le palier déclaré lit le filtre global de la Base et celui de la vue active
dans une grammaire fermée : groupes `and`, `or` et `not` (`not` est vrai quand
aucun élément ne l'est), `!`, `&&`, `||`, parenthèses, `==`, `!=`, `<`, `<=`,
`>`, `>=`, `.contains()`, `.startsWith()`, `.endsWith()`, `file.inFolder()`,
`file.hasProperty()`, `file.name` (sans son extension, comme dans Obsidian), `file.basename`,
`file.path`, `file.folder`, `file.ext`, `link()`, `list()` et propriétés de
note, nues ou sous la forme `note.<nom>`, noms accentués compris. Les valeurs
viennent du frontmatter YAML brut. Les liens sont comparés par nom de note :
un `#` ou un `[` dans un nom de fichier ne gêne pas ; un élément `- [[X]]` non
guillemeté, que YAML lit comme une liste imbriquée, est un lien vers `X`.
`contains` sur un texte ignore la casse ; l'appartenance à une liste et les
autres comparaisons de texte la respectent.

Ces constructions refusent avec `base_row_selection_requires_desktop` (ou
`base_query_requires_obsidian` sans `OBSIDIAN_HEADLESS_BASES_SELECTION`), en
indiquant `declaredBaseFeature` et une position structurelle
`declaredBaseConstruction`, sans l'expression ni le nom de vue : `formula.*`
dans un filtre, `this`, `file.links`, `file.backlinks`, `file.hasLink()`,
`file.hasTag()`, `file.tags`, `file.ctime`, `file.mtime`, `today()`, `now()`,
`date()`, expressions régulières, `.map()`, `.filter()`, `.isType()`,
`.split()`, `.replace()`, l'indexation et un regroupement qui sélectionne des
lignes (`groupOrder`). Les formules présentes seulement dans `formulas`,
`order`, `sort` ou `properties` sont omises et listées. `bases_get_schema`
renvoie toujours `base_schema_requires_obsidian`.

Une réponse indique `source: filesystem-declared`, `selectionTier: declared`,
`freshness: local-disk`, la même preuve `upstreamSync` que les lectures
directes et `evaluate: false`, même si la requête gardait `evaluate: true`.
Son objet `declared` dit ce qui n'est ni prouvé ni appliqué :
`desktopIdentical: false`, `order` (`path`, ou le tri de la requête puis le
chemin ; le tri enregistré de la vue n'est pas appliqué), `omittedFormulas`,
`omittedColumns`, `viewLimitIgnored` (le `limit` et la `page` de la requête
s'appliquent), `groupingIgnored`, et des compteurs quand ils ne sont pas nuls.
Une note dont les filtres ne peuvent pas comparer la valeur (un dictionnaire
YAML, un frontmatter illisible, une valeur d'un autre type) ne correspond pas,
ne fait pas échouer la vue et est comptée dans `atypicalNotes`
(`malformedFrontmatter` pour un frontmatter qui ne s'analyse pas). Les notes exclues par le réglage Fichiers exclus d'Obsidian ne sont pas listées. Les entrées cachées (comme `.obsidian`) sont ignorées comme dans Obsidian ; les chemins exclus par `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`, les liens symboliques et les jonctions ne sont jamais lus ni suivis et sont comptés. `warnings` reprend ces étiquettes en phrases.

Le palier n'a pas de plafond de 500 notes. Il décide chaque note d'abord sur
ses valeurs de fichier et ne lit ses propriétés que si le résultat en dépend
encore. Les propriétés sont gardées dans un index borné en mémoire ; une entrée
n'est réutilisée que tant que la note garde la même taille, la même date de
modification, la même date de changement et le même inode : une note modifiée
est relue à la requête suivante. Sous Windows 11 avec Node 24, sur un coffre
d'environ 9 000 notes, 49 vues de 8 Bases ont été servies :
48 ont renvoyé les mêmes ensembles de lignes qu'Obsidian Desktop et la vue à
limite enregistrée un sur-ensemble, comme décrit plus haut. Les 21 autres vues
ont refusé. La première requête a pris de 2 à 3,3 secondes et les suivantes de
0,23 à 1,5 seconde, contre 0,05 à 0,8 seconde pour Desktop.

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
que `obsidian_read_note`, `obsidian_get_frontmatter` et `obsidian_list_notes`
lisent sur le disque, même avant que le cache partagé soit prêt.

La résolution applique Unicode NFC et ramène NBSP et NNBSP à l'espace
ordinaire. La lecture cherche d'abord le chemin complet avec sa casse exacte,
puis essaie sans tenir compte de la casse. Plusieurs correspondances donnent
un conflit qui invite à utiliser le chemin avec sa casse exacte. Le cache
partagé choisit silencieusement la première correspondance dans son index.
Local REST liste les chemins renvoyés par `Vault.getFiles()`, pièces jointes de
toute extension et fichiers sans extension compris. Les dossiers de la liste
viennent des chemins de leurs fichiers : un dossier sans fichier, à quelque
profondeur que ce soit, est écarté, même à la profondeur zéro. La liste directe
applique la même règle. Les entrées dont le nom commence par un point, dont
`.obsidian`, sont cachées des deux côtés.

La liste directe n'est servie que pour un chemin de dossier écrit exactement
comme la clé de l'index de fichiers de Desktop : aucun segment vide, `.` ou
`..`, pas d'espace ni de point en tête ou en fin de segment, aucun caractère de
contrôle, `:` ou `\`, et la casse et la forme Unicode exactes du dossier (NFC,
NBSP ramené à l'espace). Une barre oblique finale est acceptée, et la racine
s'écrit `""` ou `"/"`. Toute autre écriture, comme `" Space"`, `"Space "`,
`"/Space"`, `"Scope/."` ou `"../vault"`, renvoie `listing_requires_obsidian` :
la voie live liste les descendants à partir de la saisie brute, et seul un
chemin canonique liste les mêmes dossiers des deux côtés. Un chemin canonique
absent du disque renvoie `NOT_FOUND`, l'erreur qui correspond au 404 HTTP de
Local REST ; la voie MCP live transforme ce 404 en liste vide.

La liste directe refuse la liste entière avec `listing_requires_obsidian`,
quels que soient les filtres, quand la portée demandée, jusqu'à la profondeur
demandée, contient une entrée qu'elle ne sait pas montrer comme Desktop :

- un lien symbolique ou une jonction ;
- un nom contenant `:`, `\` ou un caractère de contrôle (U+0000 à U+001F,
  U+007F à U+009F) ;
- un chemin visé par un motif ajouté dans `OBSIDIAN_VAULT_EXCLUDE_PATTERNS` ;
- deux noms qui ne diffèrent que par la casse (comparés en minuscules, donc
  `ẞ` et `ß` aussi), la forme NFC/NFD ou un NBSP, dans un dossier listé ou le
  long du chemin demandé : Desktop peut n'en indexer qu'un ;
- un dossier, dans la portée ou juste en dessous, où le lecteur ne trouve
  aucun fichier, à aucune profondeur, mais trouve de telles entrées : Desktop
  peut le lister ou non.

Les noms visés par les exclusions MCP par défaut (`tmp`, `dist`, `build`,
`*screenshots*`, `*.log`, `*.db`, `*.sqlite` et les autres motifs par défaut)
sont listés, comme Local REST les liste. Une liste ne lit que des noms. Les
motifs ajoutés par l'utilisateur gardent le refus, car ils peuvent exprimer
une attente de confidentialité. Les entrées dont le nom commence par un point
restent cachées des deux côtés.

Pour savoir si Desktop liste un dossier situé sous la profondeur demandée, le
lecteur y cherche un fichier. Cette vérification dispose d'un budget de
65 536 entrées de dossier par requête. Chaque lecture de dossier compte, y
compris celles qui résolvent un dossier depuis la racine du coffre. Un dossier
est lu en entier avant que ses entrées comptent : la dernière lecture peut donc
dépasser le budget de la taille de ce dossier, et la liste renvoie alors
`listing_requires_obsidian`. Les dossiers situés dans la profondeur demandée
sont listés, pas sondés, et ne comptent pas.

Les réglages d'Obsidian **Fichiers exclus** et **Afficher tous les
types de fichiers** concernent l'interface et la recherche. Local REST ne les
applique pas à sa liste.

`obsidian_read_note`, `obsidian_list_notes` et le statut indiquent `headlessRead.source`
à `filesystem-direct` et `freshness` à `local-disk`. Le disque local peut
être en retard sur Sync. Le reçu Sync facultatif décrit plus bas fournit la
dernière synchronisation observée. Sans preuve valide, `upstreamSync` vaut
`unknown`. Une lecture directe `obsidian_read_note` qui renvoie `NOT_FOUND`
porte le même `headlessRead` qu'une lecture réussie : une note absente de ce
disque n'a peut-être pas encore été reçue.

La lecture accepte le Markdown UTF-8 et conserve les caractères NUL (U+0000),
le BOM UTF-8 et les fins de ligne. Elle refuse les notes de plus de 16 Mio et les fichiers
qui ont plusieurs liens physiques.
`obsidian_get_frontmatter` reprend la forme de réponse Desktop pour une clé
dans une note Markdown. Le chemin demandé est d'abord préparé par le même code
que la requête Local REST : les espaces et les barres obliques qui l'entourent
sont retirés, et les segments `.` et `..` sont résolus. Local REST cherche
ensuite ce chemin tel quel dans l'index de Desktop : la lecture directe ne
répond donc que pour l'écriture indexée, avec la même casse, en NFC, NBSP et
NNBSP ramenés à l'espace, et des séparateurs `/`. Les autres écritures et les
fichiers absents sont introuvables, comme dans Desktop. Un fichier existant
que Desktop indexe mais que le lecteur direct ne sert pas (une autre
extension, un chemin exclu, un nom avec `:`, un fichier derrière un lien qui
sort du coffre) renvoie `frontmatter_requires_obsidian`, de même qu'un dossier.
C'est aussi le cas d'un bloc YAML de plus de 8 Kio, ou qui dépasse les limites
de structure vérifiées par l'analyseur lexical YAML avant toute analyse :
128 clés, 512 éléments de collection, 16 collections en ligne imbriquées,
16 alias, 32 ancres et étiquettes, 1 024 jetons. Ces limites bornent le coût
de l'analyse, faite deux fois et qui croît comme le carré du nombre de clés
d'un dictionnaire. Les dates YAML simples restent des chaînes et les
valeurs nulles explicites ou implicites restent nulles. Si le frontmatter ou
la clé manque, la lecture réussit et la réponse omet le champ `value`.
La clé passée en entrée doit être non vide et Local REST réserve `position`.
Le YAML invalide ou non pris en charge, le frontmatter non fermé et les cas où
le texte et le cache Desktop interprètent le YAML différemment renvoient
`frontmatter_requires_obsidian`. Desktop peut signaler un retard de son cache
avec `metadataCacheStale`. La lecture sur disque ne peut pas observer ce cache.

Avec la lecture directe, `obsidian_read_note`
renvoie aussi le texte d'un fichier `.base`, comme Desktop, jusqu'à 256 Kio, avec
la même recherche insensible à la casse que pour les notes. La correspondance
avec Desktop porte sur le texte. Les autres fichiers non Markdown sont signalés
comme introuvables, et la route du cache continue de refuser les fichiers `.base`.
Au-delà de 256 Kio, la lecture directe d'un fichier `.base` renvoie
`VALIDATION_ERROR` avec le motif `headless_base_file_too_large` et un message
qui indique cette limite.
La lecture directe refuse `format: "json"` avec `note_json_requires_obsidian` :
le JSON de Desktop ajoute des listes de liens, des rétroliens et des métadonnées
que le disque seul ne reproduit pas encore. Avec `includeStat: true`,
`stats.createdTime` est la date de naissance du fichier, comme Desktop la donne
sur le même disque, ou la date de changement si le système de fichiers n'en
fournit pas. Une autre copie Sync a ses propres dates de naissance.
Sous Linux, une date de naissance antérieure à 1970 est utilisée si elle est
fournie. Une valeur nulle fait utiliser la date de changement.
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
  plus de 16 Mio, le Markdown avec un encodage UTF-8 invalide et les chemins
  ambigus. Une note absente renvoie `SERVICE_UNAVAILABLE`
  sur la voie cache et `NOT_FOUND` en lecture directe. Ce `NOT_FOUND` direct
  garde `source: "filesystem"`, le même état Sync et le même âge du reçu
  qu'une lecture réussie, sans `observedAt` ni `mtime` ; sans reçu, il
  n'indique aucun pull. Une lecture réussie indique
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
tâches, la validation et les relations stockées ou dérivées. Les réponses indiquent l’origine filesystem, la fraîcheur
et les éventuelles lacunes du cache. La copie synchronisée peut être en retard
sur Desktop. Les réglages et correspondances de champs proviennent des données
du plugin dans la copie. Si ces réglages manquent, la couverture est signalée
comme partielle et les requêtes qui en dépendent sont refusées. Un filtre
`statuses` répond quand même, d’après les valeurs stockées, avec un avertissement
dans `limitations`. `statusIds`, `pipelines` et `pipelineIds` sont refusés sans
ces réglages. Quand les réglages sont présents mais ne connaissent pas un statut
ou un pipeline demandé, la requête répond avec un avertissement, car la copie peut
être plus ancienne que les notes.
Les listes, requêtes, lectures unitaires et relations renvoient `operon_filesystem_cache_partial` (`retryable: true`) pendant la
construction du cache ou lorsqu’il change pendant la lecture. Une note que le
cache n’a pas pu lire renvoie `operon_filesystem_note_unreadable`
(`retryable: true`, avec `affectedNoteCount`), seulement pour les lectures dont
la portée peut l’inclure ; réessayer avec `forceRefresh: true`, puis lancer
`operon_validate` (`unreadable_note`) si le refus persiste. Si la liste des
chemins en échec est inconnue ou tronquée, toutes les lectures sont refusées
ainsi. Les lacunes permanentes dans le périmètre demandé (frontmatter invalide
ou syntaxe de tâche hors décodeur) renvoient
`operon_filesystem_inventory_incomplete` (`retryable: false`, avec
`affectedNoteCount`) ; utiliser `operon_validate` ou `operon_status` pour
repérer et corriger les notes concernées, ou restreindre la portée de la
requête pour les exclure. Un `OBSIDIAN_VAULT_EXCLUDE_PATTERNS` personnalisé
(tout motif en plus de ceux par défaut) ne peut pas être comparé à une portée :
tant qu’il est défini, toutes les lectures de tâches Operon renvoient
`operon_filesystem_inventory_incomplete` (`retryable: false`).
`operon_get_relationships` peut suivre des liens dans tout le coffre : une de
ces lacunes n’importe où dans le coffre le fait refuser, et `affectedNoteCount`
compte alors tout le coffre. Les listes et requêtes de tâches départagent les
ex æquo par `operonId`, comme Desktop. Les lectures de tâches renvoient la
récurrence normalisée dans `recurrence`. Comme sur Desktop, `fields` ne contient
ni chaîne vide ni liste vide, et une date vide vaut `null`. Les clés internes
stockées (compteurs du graphe, clés brutes de récurrence, champs runtime de
durée/estimation/suivi, rappels internes et fuseau horaire) n’apparaissent ni
dans `fields` ni dans les `properties` des tâches-fichiers ; le filtrage et la
recherche s’appliquent après cette projection. Un filtre `fieldEquals`,
`fieldIncludes` ou `propertyEquals` sur
l’une de ces clés renvoie `operon_filesystem_filter_unsupported` au lieu d’un
résultat vide. Un champ personnalisé qui porte l’un de ces noms reste lisible et
filtrable. Comme le Bridge, les `properties` des tâches-fichiers omettent la clé
canonique et le nom visible de chaque correspondance de champ. Les lectures
réservées à Desktop renvoient `operon_filesystem_desktop_required`
(`retryable: false`). Sans Bridge connecté, les mutations Operon (dry-run ou
application), les transitions sémantiques et la reprise de mutation renvoient
le même code, avant tout envoi.

Les filtres enregistrés exigent toujours le Bridge Desktop. Operon coupe
lui-même les pages d’un filtre enregistré, et l’ordre qu’il donne aux tâches
ex æquo sur toutes les clés de tri n’est pas connu : une page lue sur le disque
pourrait contenir d’autres tâches que la page Desktop. Sans Obsidian,
`operon_query_saved_filter` renvoie donc `operon_filesystem_desktop_required`
(`retryable: false`) avant toute lecture du cache, quel que soit le contenu du
filtre : condition ou tri inconnu, identifiant de filtre inconnu ou autre
version d’Operon reçoivent le même refus. Seuls les arguments mal formés gardent
leur `VALIDATION_ERROR`. Pour lire en local, utiliser `operon_query_tasks` :
comme le Bridge, il trie tout l’inventaire et départage les ex æquo par
`operonId` avant de couper la page. Les captures natives de filtres restent
dans `scripts/native-oracle/fixtures` pour un travail ultérieur.
Les rendez-vous stockés utilisent l’heure locale. La réponse indique le fuseau
utilisé (`timeZone`, `timeZoneSource`). Un rendez-vous mal formé reste visible
tel qu’il est stocké. Les requêtes qui en dépendent sont refusées, ainsi que
celles qui dépendent des dates de tâches-fichiers issues de la copie
synchronisée.
La recherche texte peut être refusée si son périmètre contient une tâche-fichier
dont une date vient du système de fichiers. Les filtres de chemin ou de source
limitent ce périmètre. Les listes passent par le Bridge Desktop en cas
d’identifiant dupliqué. Un lien Markdown ambigu dont la
destination est entre chevrons entraîne un refus s’il peut affecter les tâches demandées
(`operon_filesystem_task_link_unsupported`). Les critères d’identifiant, de chemin ou
de source peuvent exclure les tâches concernées. Les lectures du cache
annoncent `stale: true` et `freshness: "uncertain"` car elles peuvent manquer des
changements survenus depuis `snapshotAt`. `forceRefresh: true` relance le scan.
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
part du début du pull (180 secondes pour `current`, au-delà `lagging`). Un
reçu dont le dernier état est `error` donne `error`. `stalled` signifie que le
producteur lui-même a cessé d'écrire : le `heartbeatAt` du reçu date de plus de
600 secondes, quel que soit son état. Un premier passage qui échoue avant tout
pull réussi donne `unknown` pendant qu'il tourne, puis `error` avec
`lagSecondsUpperBound: null`. Une panne réseau seule ne mène pas à `stalled` :
tant que le producteur tourne, chaque passage échoué réécrit le reçu
(`running`, puis `error`). Après au moins un pull réussi, et tant que le reçu a
au plus 600 secondes, l'état alterne donc entre `lagging` (ou `current`)
pendant un passage et `error` après lui, et `lagSecondsUpperBound` continue de
croître depuis le dernier pull réussi. `stalled` apparaît quand le planificateur ou sa machine
s'arrête, ou quand un seul passage dure plus de 600 secondes (par exemple
`--timeout-seconds` au-delà de 600). Un pull en cours conserve le dernier succès.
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

### Fichiers que le propriétaire garde en lecture seule

`OBSIDIAN_READ_ONLY_FILES` liste des noms de fichiers qu'aucun agent ne peut
écrire sans Obsidian, quel que soit leur dossier. Le réglage est vide par
défaut, et rien ne change alors. Il vise les fichiers qui disent aux agents
comment travailler : un agent qui peut les réécrire change les règles que les
suivants appliquent.

```dotenv
OBSIDIAN_READ_ONLY_FILES=AGENTS.md, CLAUDE.md, _INSTRUCTIONS.md, README.md
```

- Un à huit noms de fichiers Markdown simples (en `.md`, sans dossier), séparés
  par des virgules. Le format est celui de `MCP_VAULT_INSTRUCTIONS_FILES`, dont
  les noms (`AGENTS.md` par défaut) sont protégés aussi dès que ce réglage est
  posé.
- Le dernier segment du chemin est comparé, sans tenir compte de la casse, de la
  forme Unicode (NFC, NFD) ni des caractères invisibles. `Mon AGENTS.md` est une
  note ordinaire.
- Refusés au plan ou à l'essai à blanc, puis de nouveau à l'application :
  modifier ou remplacer la note, changer une propriété ou une étiquette, une
  modification composée, une ligne de Base, créer un tel fichier, déplacer ou
  renommer depuis ou vers un tel nom, et le supprimer.
- Un plan scellé avant l'activation du réglage répond `applyAllowed: false`, et
  son application est refusée sans aucun effet.
- Le refus est `read_only_file`, avec `nextAction: "stop"` : le propriétaire a
  protégé le fichier, et réessayer ne sert à rien. La lecture reste permise.
- `obsidian_runtime_status` contient alors `readOnlyFiles` : les noms, et
  `active: true`. Quand Obsidian est ouvert (`live`, `hybrid`), le réglage n'est
  pas appliqué : le statut dit `active: false`, et le serveur écrit
  `read_only_files_not_applied` sur sa sortie d'erreur au démarrage.
- Quand le serveur connaît déjà la liste des fichiers du coffre (cache activé et
  prêt), `namesWithoutFile` donne les noms protégés qu'aucune note connue ne
  porte. C'est une information, pas une alerte : un nom peut être mal écrit, ou
  protégé avant que son fichier existe.
- Une valeur que le serveur ne peut pas lire l'arrête au démarrage
  (`read_only_files_invalid`), au lieu de ne rien protéger.

Protégez aussi les variantes que vos agents lisent, comme `AGENTS.override.md`
et `CLAUDE.local.md` : un agent qui ne peut pas modifier `AGENTS.md` pourrait
sinon en créer une, et les agents suivants l'appliqueraient.

C'est le nom qui est protégé, pas le contenu auquel il mène. Quand un nom protégé
est un lien symbolique, sa cible peut toujours être écrite sous son propre nom :
ajoutez aussi ce nom à la liste.

Le réglage couvre les outils de ce serveur. Il n'empêche pas une personne,
Obsidian, Sync ou un autre programme de modifier ces fichiers.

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
sceau dans un journal privé hors du coffre, avec `applyAllowed: false`, sauf si
sa famille est aussi publiée pour l'application : `note-create` (voir
[Créer des notes](#créer-des-notes-sans-obsidian-laboratoire)), `note-replace`
(voir [Remplacer une note](#remplacer-une-note-sans-obsidian-laboratoire-linux)),
`text-patch` et `frontmatter-patch` (voir
[Modifier une partie d'une note](#modifier-une-partie-dune-note-sans-obsidian-laboratoire-linux)).
Les réglages de Frontmatter Date Manager et le fuseau du coffre
servent à préparer les dates dans le contenu scellé. Ces valeurs sont un
aperçu : l'application les fixe de nouveau à son heure (voir
[Dates d'une écriture sans Obsidian](#dates-dune-écriture-sans-obsidian)).
Chaque fichier du coffre reste intact. Un reçu Sync absent, périmé ou en cours bloque tout nouveau plan
et ne fournit aucune référence. Un reçu de plan existant reste consultable par
sa référence. Un reçu plus récent du même coffre et du même client Sync garde
le plan valide si son dernier pull a commencé au plus tôt avec celui du sceau.
Un pull plus ancien, un Sync en cours, un autre coffre ou un autre client
invalide le plan.
L'argument `proposal` du plan texte permet aussi de vérifier l'empreinte du
coffre et la version de base d'une proposition de patch préparée hors ligne.

### Dates d'une écriture sans Obsidian

La création et la modification prennent l'heure de l'application, comme
Obsidian avec Frontmatter Date Manager quand il enregistre ; le plan scelle
tout le reste. La règle vaut pour `obsidian_note_create_*`,
`obsidian_note_replace_*`, `obsidian_text_patch_*` et
`obsidian_frontmatter_patch_*` (décrits plus bas ; un patch suit ce qui est dit
d'un remplacement) :

- le plan scelle le contenu sans les valeurs des champs de la politique de
  dates : son sceau lie le SHA-256 du contenu scellé, lignes de ces champs
  retirées. Les valeurs de dates du plan sont un aperçu, et son reçu le dit
  (`dateRewrite.datesSetAt: "apply"`, sans `appliedAt`) ;
- l'application ne fixe à l'heure du serveur que les champs que la politique
  de dates date à ce moment : pour une création, les deux champs ; pour un
  remplacement, le champ de modification quand le mode d'empreinte et
  `minSecondsBetweenSaves`, jugés à ce moment, le demandent ;
- le serveur n'écrit jamais une date de création qu'il ne connaît pas. Une note
  existante sans date de création (champ absent ou vide) reste telle quelle, et
  `dateRewrite.rewrittenFields` ne nomme pas ce champ : sur une copie Sync, la
  date de naissance du fichier est celle de son téléchargement par Sync, pas
  celle de la création de la note. Un plan scellé par la 4.1.0 ou une version
  antérieure qui en ajoute une est refusé avant tout effet
  (`headless_markdown_seal_dates`) : replanifier la modification avec une
  nouvelle clé ;
- toute autre valeur de date reste scellée : un champ que l'application ne
  fixe pas porte exactement l'entrée de la note remplacée, relue à
  l'application et liée par la base du sceau (une création n'en a pas).
  L'application refuse toute autre différence entre les octets qu'elle
  publierait et le plan scellé, lignes de dates comprises
  (`headless_markdown_seal_seal`, ou `headless_markdown_seal_dates` quand un
  champ daté au scellement n'est plus dû, par exemple après un recul de
  l'horloge), avant tout effet : la note est inchangée ;
- les dates sont posées par le worker d'écriture, sous le verrou du coffre,
  après les contrôles de la base, de Sync, de la politique de dates et du
  sceau, et juste avant que le journal de sauvegarde garde les octets. Deux
  refus restent possibles après la datation : le journal de sauvegarde
  lui-même (`save_journal_prepare_refused`) et, pour une création, Sync relu
  juste avant le lien (`dated_attempt_stopped` s'il tourne) ; aucun n'écrit
  rien, et le plan est refusé : replanifiez. Le worker enregistre les dates
  dans son propre journal ; le plan reste tel que scellé jusqu'à `committed`,
  et son reçu (`appliedAt`, `resultSha256`, `afterProof`,
  `expectedContentSha256`) est alors copié de ce que le worker a publié. Un
  refus avant la datation (par exemple « Sync was running ») ne date rien : le même plan est appliqué plus tard, à son heure ;
- un plan n'est daté qu'une fois. Un worker qui s'arrête après la datation et
  avant son effet (panne, serveur perdu) laisse le plan `outcome_unknown` ;
  `recover` prouve alors sous le verrou du coffre que rien n'a été écrit,
  abandonne la copie datée du journal de sauvegarde (restaurable, jamais
  publiée) et refuse le plan avec `dated_attempt_stopped`
  (`mutationMayHaveApplied: false`) : replanifiez. Un worker de remplacement
  arrêté après sa marque durable d'échange laisse lui aussi le plan
  `outcome_unknown`. Si sa reprise trouve alors la note encore dans la version
  remplacée et la nouvelle version prouvée gardée dans le journal de
  sauvegarde, rien ne dit si l'échange a eu lieu : le plan se règle en
  `conflict` avec `replacement_effect_unproven`
  (`mutationMayHaveApplied: true`). Rien n'a été déplacé ni perdu, donc le
  journal de sauvegarde ne signale aucune perte. Ce règlement ne confirme ni
  n'abandonne la copie de la nouvelle version gardée dans le journal :
  15 minutes après la préparation de cette copie, `obsidian_save_journal_alerts`
  la liste dans `publicationsToVerify` (`publication:<planId>`, aucune version
  observée), une incertitude à vérifier, pas une perte. Comparez la note aux
  versions que le journal garde avant toute autre modification. Un worker
  arrêté avant la datation n'est rendu à l'application que par `recover`
  (`publication_not_started_retry`), une fois que le verrou prouve que rien
  n'a commencé ; status ne rend jamais un plan sur une lecture faite sans le
  verrou. Un worker admis avant un tel `recover` refuse sous le verrou, avant
  la datation ; son apply rend alors le plan à l'application
  (`publication_not_started_retry`), sauf si le plan a changé depuis ;
- `planDigest` ne change pas quand l'application fixe les dates.

**Rupture pour les clients qui lisent les octets attendus dans le plan.** Dès
que l'application fixe une date dans une autre seconde que le plan, ce qui est
presque toujours le cas d'une création, `expectedContentSha256` du plan
(création), `afterSha256` et `dateRewrite.resultSha256` du plan (remplacement)
nomment l'aperçu, pas le fichier publié. Lisez-les dans le reçu de
l'application ou d'un status ultérieur (`dateRewrite.appliedAt` présent) :
`expectedContentSha256` de la création, `afterProof.details.sha256` et
`dateRewrite.resultSha256` du remplacement nomment alors les octets publiés.

Les plans scellés avant cette règle n'ont pas de `datesSetAt` et gardent
l'ancien comportement : leurs dates ont été fixées au scellement et sont
publiées telles quelles, sauf s'ils ajoutent une date de création à une note qui
n'en a pas (refusés, voir plus haut). Un patch de texte ou de frontmatter scellé par la 4.1.0
ou une version antérieure fait exception : aucun serveur ne pouvait l'appliquer,
et son statut répond `applyAllowed: false` avec
`headless_markdown_plan_outdated`. Son apply est refusé, note inchangée :
replanifier la même modification avec une nouvelle clé. `node scripts/test-headless-dates-at-apply.mjs`
vérifie cette règle (Linux pour la publication).

### Créer des notes sans Obsidian (laboratoire)

Ce mode publie des plans `note-create` scellés pendant qu’Obsidian est fermé.
Il crée seulement des notes neuves. Il ne modifie, ne déplace et ne supprime
jamais une note.

| Variable | Valeur |
| --- | --- |
| `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES` | `note-create` |
| `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES` | Dossiers où les agents peuvent créer des notes, séparés par des virgules |
| `OBSIDIAN_HEADLESS_CREATE_PROTECTION` | `unprotected-lab` ou `linux-mount` ; sans elle, le serveur refuse de démarrer |
| `OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY` | Dossier privé absolu sur le volume du coffre, hors du coffre |

**Comment une note est créée.** Dans cette session, `obsidian_note_create_apply`
est le seul outil qui peut ajouter un fichier au coffre.
`obsidian_note_create_plan`, `obsidian_note_create_status` (qui règle une
création sans nouvel effet sur le coffre) et les outils de lecture restent
disponibles. Tous les autres outils d’écriture sont masqués, et leur appel est
refusé avec `headless_publication_create_only`. Sous le verrou du
coffre, le serveur vérifie Sync, la politique de dates, le dossier parent,
l’absence du nom, les noms qu’Obsidian confond avec lui, le dossier autorisé et
la protection. Il écrit les octets scellés dans un fichier privé du dossier de
préparation, revérifie tout, puis lie ce fichier privé au nom de la nouvelle
note. Juste avant chaque écriture dans le dossier de préparation et avant le
lien, il revérifie ce dossier : un dossier ordinaire, ni lien ni jonction, hors
du coffre et hors de tout dossier autorisé et de sa source, et, sous Linux,
montré dans le coffre par aucun autre montage. Juste avant le lien, il vérifie
aussi que le fichier privé est toujours celui qu’il a écrit, sans autre nom ;
sinon, rien n’est lié. Ce lien est sa seule opération sur un chemin du coffre. Le serveur ne
supprime, ne renomme, ne tronque et n’ouvre en écriture aucun chemin du coffre ;
il ouvre la nouvelle note en lecture seule, pour la vérifier. Après le lien, il
vérifie la note, supprime le fichier privé seulement après avoir confirmé que
c’est toujours le fichier qu’il a créé, puis vérifie la note de nouveau avant de
répondre `committed`. Les deux vérifications sont les mêmes : sous le chemin
scellé, le fichier lié par le serveur (même périphérique et même inode), les
octets scellés (taille, date de modification et SHA-256 du contenu), les mêmes
dossiers, et aucun autre nom du dossier qu’Obsidian confond avec la note (casse,
forme NFC ou NFD, espace insécable). Le journal enregistre le chemin tel qu’il
est écrit sur disque : un dossier parent nommé en NFD ou avec une espace
insécable est donc retrouvé.

**Ce que dit l’issue.**

| Issue | Sens |
| --- | --- |
| `committed` | La note est à son chemin scellé. C’est le fichier créé par le serveur, avec les octets scellés et une version inchangée, et le noyau ne lui compte qu’un seul nom : celui de la note. Ceci a été vérifié après la suppression du nom privé, par un nombre de liens de 1 lu sur le chemin de la note et sur son descripteur ouvert, tous deux avec le périphérique et l’inode enregistrés. |
| `conflict` ou `rejected` | Le serveur n’a fait aucun lien, et le fichier privé qu’il a écrit, s’il en a écrit un, n’a plus aucun nom : il n’a jamais été écrit, ou le serveur l’a supprimé du dossier de préparation et le noyau a ensuite donné un nombre de liens de 0 sur son descripteur encore ouvert. Cela ne couvre que ce fichier. Cela ne dit pas que le coffre est inchangé : d’autres écrivains (Sync, autres appareils, autres processus) ont pu le modifier, et un nom que le fichier privé aurait eu un temps avant sa suppression n’est pas exclu. |
| `failed` | La note existe peut-être, mais elle n’est pas certifiée. Son `refusal.reasonCode` dit pourquoi : `publication_moved_after_create` ou `publication_directory_moved` (publiée puis déplacée, et le noyau ne compte aucun nom du fichier de la note dont le serveur ne peut pas rendre compte), `publication_modified_before_verification`, `publication_name_collision`, `publication_unconfirmed`, `publication_removed_or_replaced`, `publication_private_file_missing` (le fichier privé a quitté le dossier de préparation : le serveur ne peut pas prouver où il est), `publication_private_file_unidentified` (arrêt avant l’enregistrement de l’identité du fichier privé : le serveur ne peut pas prouver où est ce fichier, s’il a été écrit), `publication_private_file_unexpected` (avant tout lien, le fichier sous le nom privé a été remplacé ou avait un second nom hors du coffre ; il est gardé), `publication_private_file_in_vault` (le fichier privé a été trouvé dans le coffre par son périphérique et son inode, ou, pour une création arrêtée avant l’enregistrement de cette identité, comme un fichier qui contient les octets scellés), `publication_other_name_unaccounted` (le fichier de la note a un autre nom dont le serveur ne peut pas rendre compte : hors du coffre, atteint par un lien symbolique, ou manqué par la recherche dans le coffre ; `effectProof` (`kind: headless-note-create-other-name`) donne un chemin de ce fichier dans le coffre trouvé par identité, s’il y en a un, et rien n’est à supprimer à la main), `publication_private_file_other_name` (avant tout lien, le fichier privé a reçu un autre nom avant que le serveur supprime son nom privé ; ce nom est peut-être dans le coffre) ou `publication_private_file_not_removed` (le fichier privé a été déplacé avant de pouvoir être supprimé). Pour `publication_private_file_in_vault`, `publication_private_file_other_name` et `publication_private_file_not_removed`, `effectProof` (`kind: headless-note-create-private-file`) donne le nom du fichier privé, son chemin dans le coffre s’il s’y trouve, et son SHA-256 : supprimez-le à la main. Rien n’est supprimé du coffre. |
| `outcome_unknown` | Demandez le statut. `publication_private_cleanup_pending` signifie que le fichier privé n’a pas encore pu être supprimé (occupé ou accès refusé). `publication_unverified` signifie que la création a été interrompue. `publication_private_file_search_incomplete` signifie qu’un dossier du coffre n’a pas pu être lu pendant que le serveur y cherchait le fichier privé. |

Le statut règle une création interrompue à partir du journal privé. Il ne
relance jamais la création et n’écrit jamais dans le coffre. Une clé
d’idempotence déjà réglée renvoie son issue enregistrée, même si la note a été
supprimée depuis.

`committed` exige une preuve du noyau que le fichier de la note n’a qu’un seul
nom : après le nettoyage privé, le nombre de liens lu sur le chemin de la note
et sur son descripteur ouvert (tous deux avec le périphérique et l’inode
enregistrés) vaut 1. Tout autre nom, où qu’il soit (dans le coffre, hors du
coffre, atteint par un lien symbolique), exclut `committed`. Le serveur cherche
alors ce nom dans le coffre par l’identité du fichier de la note (périphérique
et inode), sous tout chemin autre que celui de la note, seulement pour le
signaler : un second nom trouvé ainsi donne `publication_private_file_in_vault`
avec son chemin dans `effectProof`, quel que soit ce nom. Un nom que le
parcours ne trouve pas (hors du coffre, derrière un lien symbolique, ou manqué
parce que le parcours n’est pas un instantané) donne `failed` avec
`publication_other_name_unaccounted`, ou `publication_private_file_not_removed`
quand le nom privé a été déplacé avant que le serveur puisse le supprimer. Un
fichier qui a seulement les mêmes octets (un autre inode) n’est jamais pris
pour le fichier privé une fois son identité enregistrée.

`publication_moved_after_create` exige que le serveur ait prouvé son lien
(enregistré comme fait) et que le compte du noyau soit entièrement expliqué :
la recherche par identité trouve le fichier de la note sous exactement un autre
chemin du coffre, et son nombre de liens égale les noms expliqués (ce chemin,
plus le nom privé tant qu’il désigne encore le fichier). Sinon la réponse n’est
pas « déplacée » : deux autres noms dans le coffre, ou un nom que la recherche
ne trouve pas, donnent `publication_other_name_unaccounted` ; aucun nom dans le
coffre et aucun autre nom compté donnent `publication_removed_or_replaced`.
Tant que le lien est seulement enregistré comme commencé (interruption autour
du lien), un second nom hors du coffre donne `publication_unconfirmed`, jamais
« déplacée ».

Avant tout lien, `conflict` ou `rejected` exige une preuve du noyau sur le
fichier du serveur, jamais une recherche : le serveur ouvre le fichier privé
dans le dossier de préparation, vérifie que c’est le fichier enregistré
(périphérique et inode) avec un seul nom, supprime ce nom, puis lit le nombre
de liens sur le descripteur qu’il tient encore. Seul un nombre de 0 prouve que
le fichier n’a plus aucun nom sur son volume, ni dans le coffre ni ailleurs, et
qu’on ne peut plus lui en donner. Sans cette preuve (le fichier privé n’est pas
dans le dossier de préparation, c’est un autre fichier, il a reçu un autre nom,
ou son identité n’a jamais été enregistrée), la réponse est `failed` ou
`outcome_unknown`, jamais `conflict` ni `rejected`. Le serveur parcourt alors
le coffre à la recherche du fichier privé par son identité
`périphérique:inode` (par nom et SHA-256 du contenu scellé jusqu’à 16 Mio
seulement pour une création arrêtée avant l’enregistrement de cette identité),
seulement pour dire où il l’a vu
(`publication_private_file_in_vault`, chemin dans `effectProof`). Ce parcours
n’est pas un instantané : un fichier déplacé d’un dossier pas encore lu vers un
dossier déjà lu n’est pas vu, sans aucune erreur de lecture. Ne pas le trouver
ne prouve rien et ne mène donc jamais à `rejected`. Si un dossier ou une entrée
du coffre ne peut pas être lu pendant ce parcours, la réponse reste
`outcome_unknown` (`publication_private_file_search_incomplete`) jusqu’à un
statut suivant. Si Sync tourne quand le serveur le vérifie, avant ou après
l’écriture du fichier privé, rien n’est lié et le plan reste valide : renvoyez
le même apply quand Sync est au repos (`headless_markdown_sync_running_retry`).

**Ce que le serveur refuse au démarrage.** `headless_create_protection_unset`
sans protection ; `headless_create_protection_unavailable` pour
`windows-handle`, ou pour `linux-mount` hors de Linux ;
`headless_create_protection_missing` quand un dossier `linux-mount` n’est pas un
point de montage de premier niveau que le serveur voit, ou quand la source de
son montage n’existe plus ; `headless_create_staging_invalid` pour un dossier de
préparation situé dans le coffre ou dans un dossier autorisé, y compris la
source de son montage et tout autre nom de celle-ci (lien symbolique, jonction,
second montage `bind`), comparés par périphérique et inode après résolution des
liens et avant toute création, ou, sous Linux dans les deux modes, un dossier
de préparation qu’un autre montage montre dans le coffre (lu dans
`/proc/self/mountinfo` comme un arbre ; revérifié avant chaque écriture dans ce
dossier) ; `headless_create_allowed_directory_unresolved` quand un dossier
autorisé ne se résout pas en un seul dossier du coffre (deux noms qu’Obsidian
confond, un lien, un parent illisible), si bien que le dossier de préparation
ne peut pas être vérifié par rapport à lui (revérifié avant chaque création) ;
`headless_create_source_mounted_twice` avec
`linux-mount` quand la source d’un dossier autorisé, ou une partie de celle-ci,
est montée une seconde fois ailleurs dans le coffre (lu dans
`/proc/self/mountinfo` comme un arbre, si bien qu’un montage masqué par un
montage ultérieur ne compte pas ; revérifié avant chaque création) ; et
`headless_create_staging_other_volume` quand ce dossier n’est pas
sur le même volume, ou le même montage Linux, que chaque dossier autorisé. Le
dossier de préparation par défaut se trouve sous `%LOCALAPPDATA%` ou
`$XDG_STATE_HOME` : un coffre sur un autre disque exige donc
`OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY`. Ne le placez pas dans un dossier
copié par un outil de synchronisation.

**Protection.**

- `unprotected-lab` sert aux coffres de laboratoire. Un autre processus peut
  encore déplacer la note ou l’un de ses dossiers entre le lien et la
  vérification. Le serveur le détecte et répond « publiée puis déplacée » ; il
  ne peut pas l’empêcher.
- `linux-mount` exige que chaque dossier autorisé soit un point de montage au
  premier niveau du coffre, par exemple un montage `bind`. Déplacer la note ou
  un sous-dossier hors de ce dossier échoue alors avec `EXDEV`, et renommer le
  point de montage échoue avec `EBUSY`. Le serveur crée le lien par la source du
  montage, puis vérifie la note par son chemin dans le coffre. Le dossier de
  préparation doit se trouver sur le montage qui porte cette source.
- `windows-handle` est réservé. Cette version le refuse. Windows et macOS ne
  peuvent utiliser que le mode laboratoire.

**Déploiement Linux retenu (`linux-mount`) : deux conteneurs, un seul UID.**

Le serveur et Obsidian Sync tournent sous le **même** UID non root, dans deux
conteneurs, donc dans des espaces de montage et de PID séparés. La frontière
vient de ce que chaque conteneur monte, pas d’UID distincts. Un UID distinct
pour Sync n’est pas nécessaire. Avec des notes créées en `0600` par le
serveur, un UID distinct bloque même Sync : il ne peut pas lire la note, qui
n’est donc jamais envoyée, et chaque passe Sync échoue sur elle.

- **Conteneur du serveur.** Même UID que Sync ; `--cap-drop ALL`,
  `no-new-privileges`, profil seccomp par défaut. Le coffre est monté en
  lecture seule (`ro`). Chaque dossier autorisé (par exemple `Agents` et
  `Boite`) est un montage `bind` de premier niveau, inscriptible, d’un dossier
  d’un volume de travail dédié. La racine de travail (sources des dossiers
  autorisés et dossier de préparation en `0700`) et le dossier d’état du
  serveur sont inscriptibles. Le reçu Sync (`OBSIDIAN_SYNC_HEARTBEAT_FILE`)
  est monté en lecture seule. Le dossier de configuration de Sync (jeton du
  compte, clé de chiffrement) n’est pas monté.
- **Conteneur de Sync.** Même UID. Le coffre est inscriptible, avec chaque
  dossier autorisé monté depuis la même source au même chemin du coffre, pour
  que Sync voie chaque note publiée. Il monte son propre dossier de
  configuration et le dossier du reçu, que son écrivain de battement met à
  jour. Il ne monte ni la racine de travail, ni le dossier de préparation, ni
  l’état du serveur.
- **Espaces de PID séparés.** Jamais `--pid host` ni
  `--pid container:<l’autre>`. Deux processus du même UID qui se voient
  peuvent lire les fichiers l’un de l’autre par `/proc/<pid>/root`.
- Contrôler les droits effectifs sur le PID réel du serveur
  (`/proc/<pid>/status` et `/proc/<pid>/mountinfo`) : `CapEff`, `CapPrm` et
  `CapBnd` nuls, `NoNewPrivs` à 1, `Seccomp` à 2, montages conformes à
  ci-dessus.

Ce qui protège quoi. « Joué » signifie observé en laboratoire avec le vrai
client Obsidian Sync headless 0.0.14 (trois appareils sur un coffre de test,
Docker Desktop, noyau Linux 6.18 sous WSL2) ; « déduit » signifie non joué.

| (a) Imposé par le système (montages, espaces de noms, capacités) | Statut |
| --- | --- |
| Le serveur ne peut rien écrire, créer, renommer, lier ni supprimer dans le coffre hors des dossiers autorisés (`EROFS`), ni renommer le point de montage d’un dossier autorisé. | Joué |
| Le serveur ne peut ni déplacer ni lier physiquement une note hors d’un dossier autorisé (`EROFS` : le reste du coffre est en lecture seule). | Joué |
| Le serveur ne peut pas écrire le reçu Sync (`EROFS`). | Joué |
| Le serveur ne peut pas lire la configuration de Sync (non montée). | Joué |
| Le serveur ne voit aucun processus de Sync et ne peut en atteindre aucun par `/proc/<pid>/root`. Contrôle : une sonde du même UID placée dans l’espace de PID de Sync lit le jeton de Sync par `/proc/1/root`. | Joué |
| `ptrace` de Sync par le serveur. | Refusé dans les deux espaces sur le noyau de test par Yama (`ptrace_scope=1`) : le laboratoire ne montre donc pas ce que l’espace de PID apporte pour `ptrace` ; avec `ptrace_scope=0`, un espace de PID partagé le permettrait (déduit). |
| Sync ne voit ni le dossier de préparation ni l’état du serveur (non montés). | Joué |
| Le processus serveur tourne sans aucune capacité, avec `NoNewPrivs 1` et `Seccomp 2`. | Joué (PID réel) |
| **Non imposé :** dans un dossier autorisé, l’UID du serveur peut modifier, remplacer par renommage ou supprimer n’importe quelle note, y compris une note reçue d’un autre appareil ; Sync propage ensuite le changement. | Joué |
| **Non imposé :** le serveur et Sync partagent un UID ; un processus compromis de l’un peut faire tout ce que peut l’autre sur les montages qu’ils partagent. | Déduit |

| (b) Garanti seulement par le code du serveur | Mécanisme | Statut |
| --- | --- | --- |
| N’écrase ni ne modifie jamais une note existante. | La seule opération sur le coffre est `link(fichier privé, nouveau nom)`, qui échoue avec `EEXIST` si le nom existe ; le fichier privé est créé avec `O_CREAT|O_EXCL` (`wx`) dans le dossier de préparation ; rien dans le coffre n’est ouvert en écriture, renommé, tronqué ni supprimé. | Joué : une note créée par un autre appareil et déjà reçue donne `conflict` (`headless_create_target_exists`), ses octets inchangés sur chaque appareil ; audit des appels système de `scripts/test-headless-note-create.mjs` |
| N’ajoute jamais un nom qu’Obsidian confond avec un voisin existant (casse, NFC ou NFD). | Contrôle des voisins avant et après le lien. | Joué : `note_name_case_collision` (casse) et `headless_create_target_exists` (nom NFD reçu d’un autre appareil) |
| Ne répond jamais `conflict` ni `rejected` tant que son fichier privé peut avoir un nom. | Nombre de liens nul sur le descripteur du fichier privé après sa suppression (voir plus haut). | Joué : A4 rejoué dans cette configuration, 0 sur 16 par les outils MCP et 0 sur 200 courses sans crochet |
| Ne répond jamais `committed` sans que la note ait porté les octets scellés, comme fichier du serveur, au moment du contrôle. | Le contrôle décrit plus haut. | Joué : chaque `committed` a été vu par le vérificateur avec les octets scellés sur l’appareil du serveur, puis sur les autres appareils |

**Ce que `committed` ne couvre pas avec Obsidian Sync.** Les contrôles de (b)
ne voient que le coffre local. Une note créée au même chemin par un autre
appareil, et que cet appareil n’a pas encore reçue, leur est invisible. Joué
avec le client headless et la stratégie de conflit `merge` :

- L’appareil du serveur est entre deux passes Sync ; un autre appareil crée le
  même chemin et l’envoie ; le serveur crée la note (`committed`, vrai au
  contrôle). À la passe suivante, Sync écrit la version distante dans la note
  du serveur, sur place. La version du serveur est perdue sur tous les
  appareils : elle n’a jamais été envoyée, le distant n’en garde aucune copie.
  Vu avec le même nom, avec un nom en NFD sur l’autre appareil et en NFC sur
  celui du serveur, dans `Boite/`, et quand l’autre appareil a renommé une
  autre note vers ce chemin.
- À l’inverse, un appareil qui a créé le même chemin hors ligne perd sa propre
  version en se reconnectant, si la note du serveur a atteint le distant avant.
- Deux noms qui ne diffèrent que par la casse restent deux notes sur chaque
  appareil Linux. Un système de fichiers insensible à la casse (Windows,
  macOS) n’a pas été testé.
- Avec les deux appareils en ligne et Sync en continu, sept créations visées à
  moins de 1,5 s de l’écriture de l’autre appareil ont donné `conflict` (l’autre
  note arrivée avant) ou `committed` suivi d’une modification normale par
  l’autre appareil ; la fenêtre où chacun ignore la note de l’autre n’a pas été
  touchée.
- Un renommage ou une suppression ultérieurs sur un autre appareil se
  propagent normalement ; le statut renvoie toujours le `committed` enregistré.
  Recréer un chemin tout juste supprimé ou renommé sur un autre appareil
  fonctionne une fois le changement reçu par cet appareil.
- Des notes écrites par deux autres appareils pendant une série de créations
  n’ont pas été perturbées, et chaque création a donné `committed`.

`committed` signifie donc « publiée et vérifiée sur cet appareil à ce
moment », jamais « conservée après la passe Sync suivante ». La création seule
n’empêche pas une perte par collision quand d’autres appareils peuvent créer
les mêmes chemins.

**Copie facultative avant publication : `OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR`.**
Absente par défaut ; sans elle, rien de ce qui suit ne s’applique. Réglée sur
un dossier absolu hors du coffre, elle fait conserver par le serveur les
octets exacts de chaque création dans le magasin de versions de cet appareil,
et relire cette copie, avant tout effet sur le coffre. Le module du magasin est
`plugins/optimike-save-journal/store.cjs` de ce dépôt ; il n’est pas
configurable.

- Si le magasin ne peut pas s’ouvrir (par exemple un dossier dans le coffre),
  est plein ou refuse le plan, la création est `rejected` avec
  `save_journal_prepare_refused` et rien n’est écrit. Le worker d'écriture
  prépare la copie sous le verrou du coffre, une fois les octets datés ; si la
  réponse du magasin est incertaine, le worker abandonne cette copie et la
  création est `rejected` de la même façon : rien n’est écrit.
- Une préparation refusée pour une raison qu’expliquent la limite de taille du
  magasin ou la place libre du disque n’est plus refusée dès que la place
  revient. Un refus que ni l’une
  ni l’autre n’explique (classe `error`) suspend toute écriture d’agent dans
  le magasin jusqu’à une preuve liée au plan refusé. Le serveur garde les
  octets exacts de son propre plan ainsi refusé (dans son journal
  d’opérations, 1 Mio au plus chacun et 4 plans au plus, en laissant au moins
  1 Mio de ce journal libre pour ses opérations ; un plan déjà gardé n’est
  jamais écarté pour un plus récent, et une copie est oubliée quand le
  magasin qui l’a refusée montre sa cause levée, ou après 30 jours ; un autre
  magasin du même coffre ne fait jamais oublier une copie), et avant sa
  préparation suivante, sous le verrou du coffre, lance avec eux la reprise
  contrôlée du magasin (preuve `plan-bytes`) : la cause est levée sans
  personne et sans écriture dans le coffre, et le plan refusé reste non
  publié. Si le serveur n’a plus ces octets, ou s’ils diffèrent, la cause
  reste active et la reprise la marque non attestée (une copie dont
  l’empreinte n’est pas celle enregistrée avec elle, ou qui n’est plus
  stockée en octets, compte comme différente). Le serveur ne la lève jamais
  sans cette preuve : une décision d’une personne dans le magasin la lève,
  sauf si une reprise ultérieure, avant une préparation suivante, retrouve
  les octets exacts refusés.
  Les causes de captures refusées gardent leur propre preuve (la version
  exacte capturée de nouveau).
- `obsidian_save_journal_alerts` liste ces causes dans `refusalCauses` :
  `active` (genre, classe, `refusedAt`, plan ou chemin,
  `humanDecisionNeeded`) et l’`history` des 10 dernières levées, avec ce qui
  a levé chacune (`liftedBy`, `proof`). Une cause levée ne montre son
  `attestation` que si une personne l’a levée, et la `resolution` d’une
  personne seulement sous un code connu (`accepted-unattested`), toute autre
  valeur sous `other`. Les reçus de plan, d’application et de statut ne
  changent pas.
- Une version que le magasin n’a pas pu copier depuis le coffre à un
  rapprochement (une capture refusée) ouvre un avis dans `losses` :
  `loss:0:-<numéro>`, avec `suspendsAgentWrites: true`. Il refuse toute
  écriture d’agent jusqu’à ce qu’une personne le ferme, même une fois la place
  revenue : une version manque peut-être dans le magasin. Il en va de même de
  `loss:0:-999999999999`, le compte des alertes qu’un magasin plein n’a pas pu
  enregistrer en entier. Rendez la place, contrôlez les notes que l’avis
  nomme, puis fermez-le sur l’hôte du magasin avec la commande que donne
  l’outil (`operatorCommand`) :

  ```sh
  node plugins/optimike-save-journal/resolve.cjs ignore <dossier-journal> loss:0:-1 --reason "<raison>" --vault <chemin-du-coffre>
  ```

  La commande redemande l’`alertId` et ajoute une ligne à son registre.
  `ignore` est la seule action : l’avis ne garde aucun octet. Elle refuse si un
  refus de plus est arrivé depuis l’affichage, et ne lève aucune cause : un
  magasin toujours plein, ou une cause `error` active, continue de refuser les
  écritures d’agent. Elle ne vérifie pas si la version refusée a été copiée
  depuis. Aucun outil du serveur ne ferme ces avis, et la commande refuse une
  entrée qui n’est pas un terminal (un tube, un fichier, aucune entrée) : une
  personne la lance dans son propre terminal (`ssh -t`, `docker exec -it`).
  C’est un acte délibéré, pas une authentification : un agent qui dispose d’un
  shell sur cet hôte peut simuler un terminal.
- Le serveur ne transmet aucun dossier synchronisé au magasin : celui-ci
  refuse un dossier dans le coffre, mais ne détecte pas les autres dossiers
  synchronisés. Ne placez pas le dossier dans un dossier synchronisé.
- Avec elle, `committed` signifie « publiée et vérifiée sur cet appareil ;
  copie conservée dans le magasin de cet appareil », jamais « synchronisée ».
  `effectProof.details` donne `saveJournalPlanId` et `saveJournalSha256` de la
  copie.
- Après une collision Sync, le statut reste `committed` : le reçu ne change
  pas. La perte est signalée par un rapprochement : le serveur consigne dans
  le magasin ce que tiennent maintenant les chemins de ses créations (les
  plans qu’il y a préparés), puis lance le contrôle de pertes du magasin. Une
  création remplacée, supprimée ou renommée ailleurs depuis `committed` ouvre
  alors une alerte de perte qui nomme son plan (`report.planId`) et son chemin.
  Le déplacement du fichier même de la création, même un déplacement que son
  identité de fichier pourrait prouver, n’est jamais consigné comme un
  déplacement : l’alerte à son chemin s’ouvre, garde ses octets et reste
  ouverte jusqu’à ce qu’une personne la traite (Confirmer la suppression,
  Ignorer) ; aucune passe ne la ferme. Un contenu identique que le magasin
  connaît ailleurs y est indiqué comme non prouvé (`identicalContentAt`,
  `identicalContentProven: false`) et ne la ferme jamais. Le rapprochement lit
  et inscrit un chemin surveillé à la fois et ne parcourt jamais le coffre ; un
  chemin qui ne peut pas être inscrit n’arrête ni les autres ni le contrôle des
  pertes.
  `obsidian_save_journal_alerts` la liste et rend ses octets (`alertId`,
  `includeBytes`) avec le SHA-256 du plan. Le rapprochement n’écrit que le
  magasin, jamais le coffre, et ne tourne qu’au démarrage du serveur et à
  chaque `obsidian_note_create_plan` et `obsidian_note_create_apply` (et, tant
  que les remplacements de note sont publiés, à chaque
  `obsidian_note_replace_plan` et `obsidian_note_replace_apply`), jamais en
  tâche de fond ni pendant une lecture : `obsidian_note_create_status` et
  `obsidian_save_journal_alerts` n’enregistrent rien. Le serveur ne voit pas
  les passes Sync : une perte après `committed` apparaît au plus tard après le
  prochain de ces événements (démarrage, plan ou apply), pas au moment où elle
  survient. Chaque lecture des alertes donne `serverReconciliation.last` :
  quand et par quel événement (`startup`, `obsidian_note_create_plan`,
  `obsidian_note_create_apply` et, tant que les remplacements de note sont
  publiés, `obsidian_note_replace_plan` et `obsidian_note_replace_apply`) ce
  serveur a rapproché pour la dernière fois,
  ou `null` s’il ne l’a pas fait depuis son démarrage ; une liste vide veut
  dire que rien n’a été trouvé à ce moment, pas que le coffre vient d’être
  vérifié. Un rapprochement qui échoue est journalisé et signalé là
  (`done: false`), et la réponse de l’appel ne change pas. La phrase `bound`
  qui l’accompagne est calculée à chaque lecture : elle ne nomme les
  événements de remplacement que tant que les remplacements sont publiés à ce
  moment (le coffre de test encore marqué). La description de l’outil dans
  `tools/list` est figée à l’enregistrement du serveur et ne peut pas suivre un
  marqueur ajouté ou retiré ensuite sans `tools/list_changed`.
- Aucune minuterie ne lance le rapprochement : le délai avant qu’une perte soit
  signalée est donc le temps qui sépare du prochain de ces événements. Un serveur
  dont le profil d’outils n’a pas la création de note (`tasks`), ou dont les
  clients n’en planifient ni n’en appliquent aucune, ne consigne une perte qu’à
  son prochain démarrage. Si un tel serveur doit signaler les pertes,
  redémarrez-le à l’intervalle que vous acceptez, puis lisez
  `obsidian_save_journal_alerts`.
- Ne posez, ne changez ou ne retirez la variable que si aucune création n’est en
  vol. Appelez d’abord `obsidian_note_create_status` sur chaque plan déjà
  appliqué, jusqu’à ce que chacun soit dans un état final : `committed`, `conflict`,
  `rejected` ou `failed`. Une création publiée sans la variable
  mais pas encore `committed` reste `outcome_unknown` sur un serveur qui l’a : le
  magasin n’en garde aucune copie et n’en invente pas. Une création préparée avec
  la variable reste `outcome_unknown` (`save_journal_publication_pending`) sur un
  serveur sans elle, jusqu’à ce qu’un serveur avec le même magasin la confirme.
  Dans les deux cas, la note du coffre n’est pas touchée et la création n’est
  jamais retentée.
- Les créations `committed` avant la pose de la variable ne sont pas
  surveillées : le magasin n’en a aucune copie et n’en signale aucune perte.
- Ce qui entre dans le magasin depuis le coffre (à un rapprochement, ou à la
  confirmation d’une publication) vient seulement du fichier que le noyau,
  une fois la note ouverte, résout exactement comme le chemin réel de la note
  dans le coffre (`/proc/self/fd`, contrôlé après l’ouverture et de nouveau
  après la lecture). La note est ouverte une seule fois sans suivre un lien
  symbolique final ; elle doit être un fichier ordinaire à un seul lien, et sa
  version (périphérique, inode, taille, mtime et ctime en nanosecondes) ne
  doit pas changer pendant la lecture. Une note qui ne passe pas est sautée
  jusqu’au prochain événement, jamais lue ailleurs : `last.unread` compte les
  chemins sautés, `last.unreadPaths` nomme les 50 premiers avec leur raison, et
  `last.skipped` les compte par raison (`identity-mismatch`,
  `identity-unavailable`, `not-regular-file`, `link-count`, `too-large`,
  `recent-write`, `changed-while-read`, `unreadable`). Un saut qui dure (toute
  raison sauf `recent-write` et `changed-while-read`) est aussi gardé dans le
  magasin, d’un démarrage à l’autre, jusqu’à ce qu’un passage lise la note, la
  constate absente ou ne la surveille plus (son plan a été abandonné) : chaque lecture des alertes liste ces chemins dans
  `unreadNotes` (`total`, 50 premiers `paths`). Une telle note n’est pas
  vérifiée : une perte n’y serait pas vue. C’est une incertitude, jamais comptée
  comme une perte, et elle ne suspend pas les écritures d’agent. Rendez à la note
  son dossier, son type ou ses droits, et l’événement suivant la lit. Une
  publication dont la note est sautée reste non confirmée. Ce contrôle exige Linux : sur un
  autre système, l’identité ne peut pas être lue, chaque note est sautée
  (`identity-unavailable`), aucune perte n’est enregistrée et aucune
  publication n’est confirmée.
- Chaque rapprochement relit toutes les notes surveillées : son coût croît avec
  le nombre de créations (mesure de laboratoire, notes de 2 Kio : environ 0,4 s
  à 1 000 créations). Le magasin garde une copie de chaque version qu’il
  consigne et rien n’est purgé : environ la taille de la note plus 1 à 2 Kio
  chacune. À `maxBytes` (512 Mio par défaut), il refuse les nouvelles
  créations ; relevez `maxBytes` dans le `settings.json` du magasin avant d’en
  arriver là.
- Le magasin admet la mise à jour normale des champs de date qu’il connaît :
  `création` et `modification` par défaut. Si Frontmatter Date Manager utilise
  d’autres noms (`headerCreated`, `headerUpdated`), donnez-les dans
  `managedDateFields`, dans le `settings.json` du magasin, par exemple
  `{"managedDateFields": ["created_at", "updated_at"]}`. Le serveur ne recopie
  pas ces noms de lui-même. Sans eux, la mise à jour normale d’une date dans
  une note écrite par un agent peut ouvrir une alerte pour l’ancienne date
  seule : aucun texte ne manque. Une date qui recule ou disparaît alerte
  toujours.
- Une note modifiée moins de 2 secondes (mtime ou ctime) avant un
  rapprochement n’y est pas jugée (`recent-write`) : une écriture sur place
  peut être prise à mi-chemin. Une perte survenue moins de 2 secondes avant
  un événement est donc enregistrée à l’événement suivant, pas à celui-là ;
  rien n’est perdu entre-temps, car le magasin garde la copie de la création
  et consigne la version qui l’a remplacée une fois jugée.
  Une note réécrite sans cesse à moins de 2 secondes d’intervalle est sautée à
  chaque événement (`recent-write`, compté) : aucune perte n’est enregistrée
  pour elle tant que les réécritures durent, et les versions qui se remplacent
  entre-temps ne sont pas lues. Dès qu’une version reste 2 secondes en place,
  l’événement suivant la lit.
- Avec cette variable, `obsidian_save_journal_alerts` est disponible et lit ce
  magasin, sauf si `MCP_SAVE_JOURNAL_DIR` en nomme un autre. La perte d’une
  version que le serveur n’a jamais reçue (celle d’un autre appareil,
  remplacée avant d’atteindre cet appareil) ne peut pas être signalée ici.
- Le paquet npm embarque les fichiers du magasin que chargent le serveur et sa
  commande opérateur (`store.cjs`, `reader.cjs`, `resolve.cjs` et leurs
  modules), pas l’extension Obsidian elle-même. Jusqu’à la version 3.23.5, il
  n’en embarquait aucun : avec cette variable, un serveur installé depuis un tel
  paquet refuse toute création.

**Également requis avec `linux-mount`.**

- Dédier le volume de travail aux sources des dossiers autorisés et au dossier
  de préparation du serveur ; n’y placer ni autres fichiers ni secrets. Un
  serveur compromis peut encore écrire tout ce volume, les notes existantes des
  dossiers autorisés, son dossier d’état (journal, caches, verrous) et ses
  dossiers temporaires ou de journaux inscriptibles.
- Ne pas montrer de nouveau le dossier de préparation ni la source d’un
  dossier autorisé dans le coffre par un autre périphérique ou une autre
  couche (FUSE, overlayfs, système de fichiers réseau ou proxy, autre montage).
- Utiliser une propagation de montage privée (`rprivate`) si les montages de
  l’hôte ne doivent pas se propager dans les conteneurs (certains runtimes
  utilisent `master:<id>` par défaut).

**Ce qui n’est pas protégé.**

- Avec `linux-mount`, renommer le coffre lui-même ou le dossier source du
  montage reste possible, et `rm -rf` sur un dossier autorisé supprime ses
  fichiers avant d’échouer sur le point de montage.
- **Limite de détection des doubles montages.** Le serveur lit uniquement son
  propre `/proc/self/mountinfo` (dans son espace de montage) et rapproche les
  montages par numéro de périphérique noyau (`major:minor`). Une seconde vue du
  staging ou de la source d’un dossier autorisé exposée via un autre numéro de
  périphérique (par exemple FUSE, overlayfs ou système de fichiers proxy) ou
  dans un autre espace de montage n’est pas détectée par le serveur ; l’empêcher
  relève des prérequis opérateur ci-dessus. Une seconde vue de la source d’un
  dossier autorisé n’est recherchée qu’avec `linux-mount`, sous Linux ; avec
  `unprotected-lab`, sur tout système, le serveur ne la cherche pas. Un dossier
  de préparation montré dans le coffre par un autre montage de même périphérique
  est refusé sous Linux dans les deux modes ; sous Windows et macOS, seuls les
  liens et les jonctions sont recherchés.
- Le dossier de préparation est vérifié juste avant chaque écriture, pas tenu
  ouvert. Il n’est créé que de façon non récursive au démarrage (jamais recréé
  pendant `apply` ou `status`, et jamais à travers des parents manquants ou
  remplacés par des liens). Un processus qui peut encore le remplacer (même UID
  ou `root`) entre la vérification et l’écriture peut faire atterrir le fichier
  privé dans un dossier autorisé. Le serveur ne répond jamais `conflict` ni
  `rejected` sans que le noyau ait donné zéro nom à son fichier privé (voir
  plus haut) ; sinon la réponse est `failed` ou `outcome_unknown`. L’endroit
  signalé (`publication_private_file_in_vault`) dépend d’un parcours du coffre
  qui peut manquer le fichier ; dans ce cas la réponse reste `failed`
  (`publication_private_file_missing`), jamais `rejected`. Un fichier privé renommé dont le contenu aurait aussi été
  modifié avant le statut, ou dépassant le plafond de 16 Mio pour la recherche
  par SHA-256 sans identité `dev:ino` enregistrée, ne peut pas être retrouvé
  par empreinte scellée. Tout processus qui partage l’écriture sur un dossier
  autorisé (ou tourne sous le même UID ou `root`) peut encore provoquer des
  collisions de noms (`C6`/`C7`), le remplacement d’un sous-dossier par un lien
  symbolique (`C9`), un renommage après lien hors du dossier autorisé (`C11`,
  signalé `publication_other_name_unaccounted` quand le nouveau nom est hors du coffre)
  ou des erreurs transitoires de parcours (`outcome_unknown`) : ces effets sont
  détectés après coup, pas empêchés par le serveur.
- Juste avant le lien, le serveur vérifie que le fichier privé est toujours
  celui qu’il a écrit, avec un seul nom. Un processus qui peut écrire dans le
  dossier de préparation (même UID ou `root`) peut encore remplacer ce fichier
  ou lui donner un autre nom entre cette vérification et le lien. La réponse
  n’est alors jamais `committed` : un second nom dans le coffre, sous le nom
  privé ou sous tout autre nom (trouvé par périphérique et inode), donne
  `publication_private_file_in_vault`, et un fichier remplacé donne `failed`
  avec `publication_private_file_missing`. Un second nom fait dans le coffre
  après le lien ne se distingue pas d’un nom fait juste avant : il donne la
  même réponse. Tant qu’une création n’est enregistrée qu’en cours de lien
  (interrompue autour du lien), un second nom dans le coffre est signalé de la
  même façon, jamais comme publiée puis déplacée. Dans ce dernier cas, le fichier de
  remplacement est peut-être celui lié au chemin scellé : lisez le chemin avant
  de planifier de nouveau.
- Un fichier privé peut rester hors du coffre, dans le dossier de préparation,
  quand ce dossier a été mis de côté puis remis en place pendant une création.
  La réponse est alors `failed` ou `outcome_unknown`, et le serveur ne supprime
  pas ce fichier ensuite. Son nom est `create-<uuid>.tmp` ; supprimez-le à la main
  quand aucune création n’est en cours.
- `committed` décrit la note lors de la dernière vérification, faite après la
  suppression du fichier privé (après une interruption, quand le statut règle
  la création). Un changement survenu après cette vérification, comme une
  modification, un déplacement ou un nom voisin qu’Obsidian confond avec la
  note, n’est pas détecté : c’est un changement ultérieur d’une note existante.
  La vérification lit le fichier, puis ses dossiers, puis les noms voisins. Un
  changement fait pendant cette vérification et annulé avant la fin de la
  lecture correspondante n’est pas détecté non plus.
- Le laboratoire de confinement (`scripts/headless-create-confinement/`)
  n’est pas une qualification indépendante. Son juge fait confiance à
  `results.json`, écrit dans le conteneur testé ; un fait brut absent d’une
  ligne passe ; l’inventaire de l’hôte (`work-after.txt`) n’est pas comparé aux
  effets déclarés ; une course dont le coureur a tourné sans atteindre la
  fenêtre de la création compte comme prévenue ; le contrôle des droits
  effectifs est peu exigeant. Son `QUALIFIED` veut donc dire que l’exécution
  concorde avec `expected.json` tel que rapporté depuis le conteneur, pas qu’un
  vérificateur indépendant l’a observée. Voir le
  [README](../scripts/headless-create-confinement/README.md) du laboratoire.
- Aucun hôte réel n’a été qualifié. Les preuves viennent de Docker Desktop
  avec un noyau Linux sous WSL2 et des exécutions de CI.
- La preuve par le nombre de liens du noyau (`conflict`, `rejected`, la
  recherche d’un autre nom du fichier de la note) suppose un système de
  fichiers local qui rapporte de façon cohérente le nombre de liens et
  l’identité périphérique/inode. Les systèmes de fichiers réseau et FUSE, où
  ces valeurs peuvent venir d’un cache, ne sont pas couverts.
- R2 ne sait pas annuler une création. Supprimez une note indésirable à la main
  ou dans Obsidian.
- Sous Windows, la nouvelle entrée n’est pas forcée sur disque avec son dossier
  (Windows le refuse) ; elle repose sur le journal NTFS.
- Le verrou du coffre se trouve sous le dossier personnel du compte du
  système, dans `AppData\Local\optimike-mcp\headless` sous Windows et
  `~/.local/state/optimike-mcp/headless` ailleurs. Il ignore `LOCALAPPDATA` et
  `XDG_STATE_HOME` : toutes les instances d’un même compte partagent un verrou
  par coffre. Deux instances lancées par des comptes différents ne le partagent
  pas. Un compte sans entrée passwd, comme un conteneur lancé avec un UID non
  déclaré, utilise `HOME`. Un conteneur dont la racine est en lecture seule doit
  monter ce dossier en écriture.

`node scripts/test-headless-note-create.mjs` exerce ce mode sur un coffre
synthétique, avec une interruption à chaque étape et un audit de chaque appel
système qui nomme un chemin du coffre.

### Remplacer une note sans Obsidian (laboratoire, Linux)

Désactivé par défaut. Avec `note-replace` dans
`OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES` et
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES`, et son dossier dans
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES`, le serveur publie
`obsidian_note_replace_apply` et `obsidian_note_replace_recover` pour remplacer
entièrement une note existante, sous Linux seulement (échange `renameat2`). Il
faut :

- `OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR`, sinon le serveur refuse de
  démarrer (`headless_replace_save_journal_unset`). Le journal de sauvegarde
  garde les deux versions avant l'effet ; la reprise ne supprime un fichier
  d'étape qu'après que ce journal en a relu les octets exacts, et le garde
  sinon.
- Un coffre autorisé : soit celui dont la configuration du serveur nomme
  l'identité (voir « Autoriser un coffre par son identité » plus bas), soit un
  coffre de test. La racine d'un coffre de test contient
  `.optimike-headless-test-vault`, qui
  porte l'identité que le serveur calcule pour ce coffre (`vaultIdentity` dans
  `dist/services/operations/filesystemVaultIdentity.js` : chemin, périphérique,
  inode, date de naissance). Une copie dans un autre coffre ne correspond pas :
  les outils ne sont pas publiés et le worker refuse
  (`headless_replace_vault_unmarked`).
- L'état du worker (`$LOCALAPPDATA`, sinon `$XDG_STATE_HOME`, sinon
  `~/.local/state`, puis `optimike-mcp/headless`) sur un volume persistant,
  jamais dans une couche de conteneur : il porte la réservation que la reprise
  règle. S'il est perdu, le fichier d'étape d'un remplacement interrompu
  (`.optimike-<uuid>.tmp` à côté de la note) n'est jamais supprimé, et chaque
  démarrage le cite sur stderr.

`obsidian_note_replace_status` ne fait que lire. Après une réponse perdue ou un
worker arrêté, `obsidian_note_replace_recover` règle le remplacement sans
réécrire la note. Un reçu qui garde un fichier le nomme dans
`refusal.keptFile`.

Un remplacement écrasé ou supprimé après `committed`, par exemple par Sync,
ouvre une alerte de perte qui nomme son plan, par le rapprochement des
créations ci-dessus. Il tourne au démarrage, à chaque
`obsidian_note_replace_plan` (après le plan, qu'il réussisse ou non) et à
chaque `obsidian_note_replace_apply` (avant l'apply, jamais après), jamais à
`obsidian_note_replace_status` ni à `obsidian_note_replace_recover`. Il n'écrit
que le journal de sauvegarde, jamais le coffre, et ne change jamais la réponse
de l'appel. Sans remplacements publiés (par défaut, plans seuls, ou coffre non
autorisé), aucun de ces deux outils ne rapproche et la description de
`obsidian_save_journal_alerts` ne change pas.

Une version qu'un autre écrivain enregistre entre le dernier contrôle et
l'échange sort de la note. Le plan se règle alors en `conflict` avec
`displaced_version_kept`, et le journal de sauvegarde ouvre une alerte de perte
sur cette version, pas sur celle de l'agent : à l'application, ou à la reprise
si le worker s'est arrêté juste après l'échange. `obsidian_save_journal_alerts`
la liste dans `losses` (`reasonCode: displaced-by-agent-write` ;
`report.displacedByPlanId` nomme le plan dont l'échange l'a écartée, quel que
soit celui qui règle ce plan), rend ses octets exacts avec `includeBytes`, et la
garde ouverte jusqu'à ce qu'une personne la ferme (`resolve.cjs ignore` ou
`restored`). Aucune alerte ne s'ouvre si les octets écartés sont ceux que le
plan a publiés, ou si la note les contient de nouveau à ce moment.

Tant que le journal ne peut pas inscrire la version et son alerte (journal
verrouillé plus de 5 secondes, illisible, plein, sur un disque plein, ou autre
que celui qui a préparé le plan), rien n'est réglé. Le plan reste
`outcome_unknown` avec `displaced_version_kept_on_disk`, et le fichier nommé par
`refusal.keptFile` est la seule copie sur laquelle s'appuyer : ni lui ni la note
ne changent. Tout autre remplacement de note est refusé avant tout effet avec
`headless_replace_previous_unsettled`. Une fois le journal rétabli,
`obsidian_note_replace_recover`, le remplacement suivant ou un redémarrage
inscrit la version, ouvre sa seule alerte et règle le plan comme ci-dessus. Un
journal arrivé à `maxBytes` ouvre aussi son alerte de capture refusée, qui nomme
la note et suspend les écritures d'agent jusqu'à ce qu'une personne la ferme ;
un journal verrouillé ou un disque plein peut ne porter aucune alerte
jusque-là, et seuls le reçu et le listage du démarrage (stderr) nomment le
fichier.

Si quelqu'un supprime ou déplace ce fichier avant l'inscription de la version,
le serveur ne peut pas savoir ce qu'il contenait. Quand la note contient
toujours la version du plan, celui-ci se règle en `conflict` avec
`displaced_file_missing`, jamais `committed`. Aucune alerte de perte ne s'ouvre,
mais la publication reste listée dans `publicationsToVerify`. Le serveur marque
durablement ses propres retraits avant de les faire : un arrêt juste après l'un
d'eux finit toujours `committed`. Un cas étroit échappe à cette règle : le
serveur s'arrête entre cette marque et le retrait, un programme qui gardait
l'ancienne note ouverte écrit alors dans le fichier, puis quelqu'un retire le
fichier avant que le serveur ne règle le plan. Le plan finit alors `committed`,
sans alerte.

Si le journal qui a préparé le plan est perdu pour de bon, les remplacements de
notes restent refusés : aucun outil ne lève la réservation, et remettre le
journal en place est le premier choix. La seule autre issue est manuelle. Sans
ce journal, la version écartée n'aura jamais d'alerte :

1. Appeler d'abord `obsidian_note_replace_recover` : il nomme le fichier dans
   `refusal.keptFile`, que `status` peut omettre après un redémarrage. Si aucune
   version n'a été écartée, seul le listage du démarrage (stderr) le nomme.
   Copier ce fichier hors du coffre, vérifier la copie octet pour octet et la
   comparer à la note.
2. Indiquer au serveur un nouveau dossier de journal de sauvegarde, vide, puis
   le redémarrer.
3. Sortir du coffre le fichier gardé. Votre copie est alors la seule.
4. Appeler `obsidian_note_replace_recover`, redémarrer ou appliquer un autre
   remplacement : le plan se règle en conflit et les remplacements repartent.
   Remettre le texte écarté à la main si c'est le bon. Rien d'autre ne prévient
   la personne qui l'a écrit : lui remettre la copie.

Une création ne peut écarter aucune version : elle publie par un seul `link`,
qui échoue si le nom existe.

Limites connues, non fermées. Avant de supprimer un fichier d'étape, le serveur
relit ses octets pour les vérifier, et le fichier peut changer entre
l'ouverture de cette relecture et l'`unlink`. La fenêtre existe à la reprise et
aussi à l'application, juste après l'échange. Un écrivain qui gardait la note
ouverte par descripteur avant l'échange écrit alors dans le fichier d'étape, qui
contient maintenant la note déplacée : ce qu'il écrit après la relecture, ou
après le retrait, est perdu sans avoir été vu. Seule une course peut le montrer.
À l'application, après l'échange, le résultat de ce retrait n'est pas lu non
plus : un fichier d'étape gardé parce qu'il a changé reste sur le disque mais
n'apparaît dans aucun reçu ; seul le listage du démarrage (stderr) le nomme. Si
la note est devenue un dossier ou si son dossier parent a été renommé après un
échange interrompu, le plan reste `outcome_unknown` et aucune alerte ne s'ouvre
tant que le chemin de la note n'est pas revenu. D'ici là, les remplacements des
autres notes sont bloqués aussi, et répondent `outcome_unknown` avec
`publication_unverified` alors que ces notes n'ont pas été touchées : remettre
le dossier renommé à sa place, puis appeler `obsidian_note_replace_recover`.
Après un redémarrage, `obsidian_note_replace_status` peut aussi répondre
`publication_unverified` sans `keptFile` tant que
`obsidian_note_replace_recover` n'a pas tourné.

#### Modifier une partie d'une note sans Obsidian (laboratoire, Linux)

Désactivé par défaut. Deux autres familles de
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES` publient la modification ciblée d'une
note existante : un agent n'a plus à renvoyer toute la note pour changer une
ligne. Chacune se nomme séparément, et aussi dans
`OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES` :

| Famille | Outils publiés | Modification |
| --- | --- | --- |
| `text-patch` | `obsidian_text_patch_apply`, `obsidian_text_patch_recover` | Le corps |
| `frontmatter-patch` | `obsidian_frontmatter_patch_apply`, `obsidian_frontmatter_patch_recover` | Les propriétés |

Cocher une tâche sans Obsidian se limite à une case ordinaire : voir
[Cocher une tâche](governed-text-patch-p4.fr.md#cocher-une-tâche).

Un patch de texte qui porte aussi `frontmatterOperations` exige les deux
familles. Avec une seule, son plan indique `applyAllowed: false` et son apply est
refusé avec `headless_markdown_plan_forbidden`, sans aucun effet.

Le plan scelle la version suivante complète de la note, et le serveur la publie
exactement comme un remplacement : tout ce qui précède s'applique, avec les mêmes
réglages (dossiers autorisés, reçu Sync, journal de sauvegarde, coffre autorisé,
état du worker), le même échange atomique, les mêmes refus et la même reprise,
par l'outil `recover` de la famille. Donc :

- une note changée depuis le plan est refusée avant tout effet
  (`headless_markdown_seal_basis`), même si le changement est ailleurs dans la
  note : la relire et replanifier ;
- hors des lignes que le patch nomme et des champs de date que l'application
  fixe, les octets publiés sont ceux de la note (fins de ligne, accents
  décomposés, autres propriétés telles qu'écrites, absence de fin de ligne
  finale) ;
- un second apply du même plan ne change rien ;
- les limites d'un remplacement demeurent : Linux seulement, et 2 Mio au plus
  pour la note avant et après. `MCP_GUARDED_MAX_WRITE_CHARS` (100 000 par défaut)
  compte la note entière après la modification, pas la taille du patch : une note
  plus longue est refusée au plan avec `write_content_too_large` ;
- le rapprochement décrit plus haut pour `obsidian_note_replace_plan` et
  `obsidian_note_replace_apply` tourne aussi au plan et à l'apply de chaque
  famille de patch publiée.

Une configuration qui nommait déjà `text-patch` ou `frontmatter-patch` dans
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES` ne publiait rien pour elles jusqu'à la
4.1.0. Elle les publie maintenant, et le serveur refuse de démarrer sans le
journal de sauvegarde : retirer ces noms pour en rester au plan.

`node scripts/test-headless-targeted-patch-publication.mjs` vérifie ces familles
sur un coffre synthétique, avec un arrêt à chaque étape de la publication
(Linux).

#### Autoriser un coffre par son identité

`OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY` nomme le seul coffre où ce serveur
peut publier des remplacements et des patchs de notes sans le marqueur de coffre de test. Le
réglage est vide par défaut. Rempli, il décide seul : le marqueur est ignoré. Il
vit dans la configuration du serveur : rien de ce qui écrit dans le coffre ne
peut l'accorder, et une copie du coffre ne l'emporte pas.

Calculer l'identité avec une commande qui ne fait que lire, sous le compte du
serveur, dans son environnement (même conteneur, même `OBSIDIAN_VAULT`), depuis
le dossier d'installation :

```bash
node --input-type=module -e 'const { realpathSync } = await import("node:fs"); const { vaultIdentity } = await import("./dist/services/operations/filesystemVaultIdentity.js"); console.log(vaultIdentity(realpathSync.native(process.env.OBSIDIAN_VAULT)))'
```

Copier ses 64 caractères dans le réglage. Le serveur n'affiche jamais
l'identité ni le chemin du coffre au démarrage.

Avec ce réglage et `note-replace`, `text-patch` ou `frontmatter-patch` publié, le
serveur refuse de démarrer, sauf si tout ceci est vrai. Ces contrôles n'écrivent rien dans le coffre :

| Vérifié au démarrage | Motif du refus |
| --- | --- |
| Le réglage est vide ou bien formé | `headless_replace_vault_identity_invalid` |
| C'est l'identité de ce coffre | `headless_replace_vault_identity_mismatch` |
| Les dossiers autorisés sont nommés | `headless_replace_directories_unset` |
| Le reçu Sync et son âge maximal sont configurés | `headless_replace_sync_receipt_unset` |
| Le journal de sauvegarde est configuré | `headless_replace_save_journal_unset` |
| Il s'ouvre et accepte une écriture | `headless_replace_save_journal_unavailable` |
| Le système possède l'appel natif d'échange (`renameat2` de Linux) | `headless_atomic_exchange_unavailable` |

Le démarrage ne prouve pas que le système de fichiers du coffre sait échanger
deux fichiers. Le premier remplacement le prouve, ou il est refusé avec
`headless_atomic_exchange_unavailable` : la note n'est pas changée et aucun
fichier ne reste dans le coffre. Les suivants sont refusés de la même façon. Un
système de fichiers qui répond par une autre erreur, par exemple de permission,
laisse le résultat inconnu et un fichier d'attente à côté de la note, qui n'est
pas changée : `recover` ou un redémarrage règle ce remplacement. Après
activation, faire un premier remplacement sur une note sans valeur.

Deux états n'empêchent pas le démarrage, mais refusent chaque écriture tant
qu'ils durent : un reçu Sync périmé et un journal de sauvegarde saturé. Le
serveur démarre alors, règle un remplacement interrompu, et
`obsidian_save_journal_alerts` montre ce qu'une personne doit fermer.

L'identité couvre le chemin du coffre, son numéro de périphérique, son inode et
sa date de naissance. Un coffre déplacé, ou restauré dans un nouveau dossier, ou
un disque qui revient sous un autre numéro, a une autre identité, et le serveur
refuse de démarrer
tant qu'une personne ne l'a pas recalculée. Redémarrer ou recréer un conteneur
sur le même montage la conserve. Un redémarrage de la machine ou de la machine
virtuelle peut changer le numéro de périphérique. Avant de compter sur ce
réglage, lancer la commande ci-dessus et
`stat -c '%d %i %W' "$OBSIDIAN_VAULT"` avant et après un redémarrage complet,
puis comparer. L'état du worker porte le nom de cette même identité : si elle
change, les opérations interrompues avant ne sont plus retrouvées.

Pour ne plus publier de remplacements, vider ce seul réglage et redémarrer. Les
outils disparaissent. Garder les noms de familles et les deux listes de dossiers
jusqu'à un démarrage sans `headless_replace_unsettled`. Cette ligne signifie
qu'un remplacement a été interrompu juste avant : il n'est ni écrit ni réglé,
la ligne nomme le fichier gardé à côté de la note, et le journal de sauvegarde
contient toujours la version d'avant et le remplacement. Remettre le réglage et
redémarrer le règle sans réécrire la note ; vider ensuite le réglage de nouveau.
Après un démarrage sans cette ligne, retirer ces familles des deux listes de
familles. Quand il ne reste aucune famille dans les deux listes, aucun démarrage
ne peut l'afficher. Tant que l'autorisation est retirée, un appel à
`obsidian_note_replace_apply` ou à `obsidian_note_replace_recover` (ou à ceux
d'une famille de patch) peut répondre
que l'outil exige Obsidian Desktop : ouvrir Obsidian ne règle pas ce
remplacement. Rendre l'autorisation et redémarrer le serveur.

#### Revenir à une version du journal de sauvegarde

Il n'existe pas d'outil dédié au retour arrière. Un retour arrière est un
remplacement gouverné ordinaire dont le contenu est une version gardée par le
journal de sauvegarde :

1. Lire les octets exacts de la version choisie dans le journal de sauvegarde
   (`reader.cjs get <dossier-journal> <sha256>` ; pour la copie gardée par une alerte,
   `obsidian_save_journal_alerts` avec `alertId` et `includeBytes`) et garder
   son SHA-256 : il nomme la cible.
2. Dans ces octets, remplacer les lignes des champs de la politique de dates
   (`headerCreated` et `headerUpdated` de Frontmatter Date Manager, et le champ
   de dernière consultation s'il est activé) par les mêmes lignes de la note
   actuelle. Le planificateur refuse toute autre valeur pour ces champs
   (`headless_markdown_plan_protected_key`) : les octets du journal envoyés
   tels quels sont refusés dès que leurs dates diffèrent de celles de la note
   actuelle. Les clés de `MCP_PROTECTED_FRONTMATTER_KEYS` suivent la même
   règle : une version dont une propriété protégée diffère de la note actuelle
   ne peut pas être remise par cette voie.
3. Planifier avec `obsidian_note_replace_plan` (`expectedBeforeSha256` de la
   note actuelle), puis appliquer.

Le contrat du résultat :

- le corps et toutes les autres propriétés du frontmatter sont ceux de la
  version choisie, à l'octet près ;
- le champ de création garde sa valeur actuelle, et reste absent si la note
  actuelle n’en a pas ;
- le champ de modification prend l'heure du serveur à l'application, si la
  politique de dates date ce changement (corps changé, ou frontmatter changé en
  mode d'empreinte `frontmatter` ou `both`, et `minSecondsBetweenSaves` écoulé
  depuis la valeur actuelle, les deux jugés à l'application) ; sinon il garde
  sa valeur actuelle. Un plan appliqué longtemps après son scellement est daté
  à son application, pas à son plan ;
- les fins de ligne et le BOM suivent la note actuelle. Une version avec
  d'autres fins de ligne ne revient pas à l'octet près, et le reçu le dit
  (`unchangedOtherwise: false`).

Un retour arrière ne rend donc jamais les octets exacts d'une version dont les
champs de dates diffèrent de la note actuelle : « à l'octet près » vaut hors
des lignes des champs de dates seulement. Le journal de sauvegarde garde les
octets exacts de chaque version.

Chaque reçu d'un remplacement de note scellé sans Obsidian
(`obsidian_note_replace_plan`, `_status`, `_apply`, `_recover` ; compact et
détaillé) porte `dateRewrite` :

| Champ | Sens |
| --- | --- |
| `requestedSha256` | SHA-256 de `nextContent` tel qu'envoyé : la version choisie avec les lignes de dates actuelles |
| `resultSha256` | Tant que le plan n'est pas `committed`, SHA-256 de l'aperçu scellé. Une fois `committed` (`appliedAt` présent), SHA-256 des octets que le worker a publiés, le fichier sur disque (égal à `afterProof.details.sha256`) |
| `rewrittenFields` | Liste exacte des champs de dates dont la valeur diffère entre `nextContent` et ce résultat, écrits comme dans le résultat ; vide si aucun ne diffère |
| `unchangedOtherwise` | `true` seulement si `nextContent` et ce résultat sont identiques à l'octet près hors des lignes des champs de dates |
| `datesSetAt` | `"apply"` : le scellement laisse les valeurs des dates à l'application. Absent des plans scellés avant cette règle, qui publient leurs octets scellés tels quels |
| `appliedAt` | Moment où le worker d'écriture a fixé les dates sous le verrou du coffre (ISO 8601, heure du serveur) ; présent une fois `committed`, absent tant que le reçu montre l'aperçu |

Le reçu ne nomme pas la version choisie : le serveur ne lit pas le journal de
sauvegarde quand il planifie. L'appelant garde ce SHA-256 et vérifie que les
octets du journal et `nextContent` ne diffèrent que par les lignes des champs
de dates ; `dateRewrite` couvre le passage de `nextContent` au résultat. Les
plans scellés avant ce champ n'ont pas de `dateRewrite`.

`node scripts/test-headless-revert-contract.mjs` vérifie ce contrat sur un
coffre synthétique.

## Provenance des horodatages sur activation

Définir `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE=true` sur le serveur pour
activer les statistiques vérifiées sur disque dans `obsidian_read_note` en
mode `headless-*`. La valeur par défaut est `false`. Une lecture JSON (route du
cache seulement) ou Markdown avec `includeStat: true` vérifie alors sur disque
la note trouvée dans le cache. Si la vérification échoue, le service renvoie une erreur.

`stats.modifiedTime` vient du mtime observé sur disque. Le champ numérique
`content.stat.ctime` donne la date de naissance locale du fichier, ou son ctime
en repli quand la date de naissance vaut zéro, Windows compris : seules la
lecture directe et la recherche gardent une naissance Windows à l'origine des
temps. `statProvenance` indique que cette valeur est locale, car deux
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
  isolées. Il accepte la ponctuation de phrase que le langage de recherche
  d’Obsidian n’interprète pas, `, . ; ! ? …` et les guillemets `« » “ ” ‘ ’`,
  avec des espaces ordinaires ou insécables, et classe une telle question comme
  les mêmes mots sans ponctuation. Une requête faite seulement de ponctuation
  renvoie `headless_search_no_indexable_terms`. Les autres symboles, comme `#`,
  `*`, `&`, `|` ou `@`, restent refusés, et un opérateur accolé à une
  ponctuation, comme dans `“-mot”`, `mot OR?` ou `‘NOT’`, reste un opérateur.
  Une apostrophe à l’intérieur d’un mot, comme dans `l’éclair`, en fait
  partie ; en bord de mot, `’` et `'` sont des guillemets. Le
  classement hybride transmet la requête inchangée à l’encodeur sémantique.
  À score égal, le chemin départage les résultats. Le nombre de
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
  taille et les dates de naissance, de modification et de changement d’une
  version plus ancienne (c’est possible sous Windows) peut laisser un texte
  périmé réutilisable jusqu’à 60 secondes après sa lecture. Si une note ou un
  dossier change pendant la recherche, y compris la date d’un dossier modifiée
  par Obsidian Sync, le serveur refait un seul parcours dans les mêmes
  30 secondes. Si ce parcours rencontre aussi un changement, la recherche
  renvoie `headless_search_snapshot_changed`. Une recherche annulée n’est pas
  relancée. Les notes sont observées individuellement
  et peuvent être en retard sur Obsidian Sync. La pagination est stable si les
  contenus, chemins et filtres de date restent identiques.
- Le champ `createdTime` de la recherche provient du même relevé local que
  la date de création en lecture directe. Il utilise la date de naissance
  du fichier, y compris l’époque Unix sous Windows, ou le ctime si cette
  date est indisponible. `modifiedTime` utilise la date de modification sur
  disque. Si l’une des dates dépasse la plage prise en charge, les deux champs
  du résultat affichent `N/A`. `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE` s’applique
  à la lecture des notes. La recherche continue d’afficher les dates du
  système de fichiers lorsque cette option est activée.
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
- Avant toute lecture, la recherche vérifie les limites de 50 000 entrées
  visibles, 128 Mio de Markdown par périmètre et 16 Mio par note. Une page
  contient jusqu’à 500 résultats et les extraits détaillés sont limités à
  262 144 caractères. La recherche expire 30 secondes après son admission et
  l’évaluation des regex dispose d’une seconde pour tous les lots. Un lot
  contient jusqu’à 4 M d’unités UTF-16, ou une note entière si elle dépasse ce
  seuil. Deux recherches peuvent tourner en parallèle. Chaque worker conserve
  jusqu’à 128 Mio de Markdown (taille sur disque). Les recherches classées
  stockent les index par note dans une représentation UTF-8 compacte (un seul
  `ArrayBuffer` par note non vide avec clés uniques triées, décalages d’octets
  et compteurs uint32 ; les notes vides partagent un singleton sans allocation),
  en remplacement des `Map` JavaScript par note et des clés dupliquées. Le
  worker principal, celui qu’une recherche prend dès qu’il est libre, garde
  par défaut un budget estimé de 256 Mio d’index lexicaux compacts
  réutilisables. `OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB` (entier de 16 à
  1 024, quatre chiffres au plus ; non défini, il reste à 256) règle le budget
  d’index retenus du worker principal ; les index compacts vivent en mémoire
  externe (`ArrayBuffer`) hors du tas V8 (fixé à 640 Mio), si bien que
  l’enveloppe mémoire totale d’un worker peut atteindre son tas V8 plus le
  budget de cache retenu plus le garde-fou par requête. Une valeur invalide
  arrête le démarrage avec `lexical_cache_budget_invalid`, sans répéter la
  valeur. Le worker de
  débordement, utilisé seulement quand deux recherches se chevauchent, en
  garde jusqu’à 16 Mio (plafonné au budget principal) : des recherches
  simultanées ne doublent donc pas les index retenus. Une recherche qui trouve
  le worker principal occupé l’attend d’abord : jusqu’à 4 secondes derrière une
  recherche d’un worker chaud, jusqu’à 20 secondes derrière la première
  recherche d’un nouveau worker, qu’un worker de débordement froid ne ferait
  que répéter. Elle ne prend qu’ensuite le worker de débordement, qui lit et
  tokénise tout son périmètre à côté du worker principal. L’attente compte dans
  les 30 secondes de la recherche. Quand un index n’entre pas dans le budget,
  le worker libère d’abord les index des notes les moins récemment utilisées
  hors de la recherche en cours et garde leur texte. Une recherche n’évince
  jamais les index de ses propres notes : un périmètre plus grand que le budget
  de cache réutilise la partie déjà en cache et retokénise le reste. Une
  recherche isolée dont les index compacts vivants dépassent le garde-fou
  mémoire par requête (au moins 128 Mio, ou le budget de cache configuré s’il
  est plus élevé) échoue explicitement avec `headless_search_budget` plutôt que
  de risquer un dépassement mémoire silencieux du worker. Les résultats ne
  dépendent pas du cache. Les recherches en cours et les regex utilisent aussi
  de la mémoire de travail. Les demandes excédentaires
  reçoivent `headless_search_busy`. Un délai dépassé, une annulation MCP ou une
  déconnexion HTTP arrête la recherche et conserve les lectures terminées
  pour un nouvel essai immédiat. Si le worker ne s’arrête pas en 1,5 seconde,
  il est arrêté de force. Un worker inactif s’arrête et libère ses caches,
  index retenus compris : le worker principal après 60 secondes sans
  recherche, le worker de débordement après 10 secondes. Une recherche qui n’a
  tenu le worker de débordement que pendant son attente, puis a pris le worker
  principal ou a été annulée, ne relance pas ce délai.
  `OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS` (entier de 60 à 3 600, quatre
  chiffres au plus ; non défini, il reste à 60) allonge le délai du worker principal et du worker sémantique
  hybride ; une valeur invalide arrête le démarrage avec
  `headless_search_idle_invalid`, sans répéter la valeur. Aucun worker ne
  s’arrête pour inactivité pendant qu’une recherche tourne ; un worker dont le
  délai expire pendant une recherche sur l’autre worker s’arrête dès
  qu’aucune recherche ne tourne plus. Une recherche qui suit une inactivité
  plus longue que ce délai retokénise donc son périmètre.

### Fraîcheur de `smart_semantic_search`

En mode `live` comme en `headless-readonly`, l’outil classe les vecteurs du magasin Smart Connections. Sans Desktop, l’encodeur de requête peut continuer à fonctionner tandis que les vecteurs des notes conservent leur ancienne valeur.

- `indexFreshness.latestVectorAt` indique la date UTC du vecteur daté le plus récent parmi les notes de l’index chargé et les sections si elles sont demandées. `storeModifiedAt` est la dernière modification des fichiers du magasin pris en compte. Une écriture récente du magasin ne garantit pas la fraîcheur de toutes les notes.
- `indexFreshness.staleNotes` est un minorant fondé sur la date de modification (`staleNotesBasis: "mtime_lower_bound"`). Il compte uniquement les fichiers Markdown autorisés et indexés dont la date de modification dépasse de **plus d’une seconde** celle du vecteur (hors chemins masqués, exclus par le MCP, non Markdown, liés ou invalides). Les éditions dans la même seconde ou avec une date restaurée peuvent échapper au comptage. Un changement de date seul peut aussi faire entrer un fichier dans le compte. Le bloc donne le modèle, `indexedNotes`, la méthode et la fin du comptage (`countedAt`). Les fichiers autorisés manquants (`missingNotes`) et les comparaisons impossibles (`unknownNotes`) ont leurs propres compteurs. Les recherches réutilisent le comptage pendant 60 secondes au plus à partir du début de l’observation, indépendamment de la durée de vie du cache des vecteurs. Un nouvel instantané de vecteurs ou une révision de l’inventaire partagé déclenche un nouveau comptage. Une modification externe peut apparaître à l’échéance si l’inventaire ne l’a pas encore enregistrée. `timings_ms.index_freshness` mesure le temps passé à obtenir ce bilan.
- Chaque résultat Smart Connections indique `vector_provenance` (magasin, fichier de vecteurs relatif au magasin et empreinte de modèle enregistrée), `vector_freshness` et `vector_compatibility`. Les chemins v3 (`smart_sources/<empreinte>`, `smart_blocks/<empreinte>`) ne contiennent aucun nom de note. Dans un magasin historique, `vector_provenance.file` ne renvoie qu’un nom générique de conteneur (comme `vectors.json`) ou un nom dérivé du chemin de la note renvoyée elle-même ; tout autre nom est réduit à son sous-dossier (ou `null` à la racine du magasin) afin de ne jamais exposer une note exclue ou cachée.
- Toute réponse de recherche indique `freshness_basis: "smart_connections_read_hash32_low_byte"`. Un hash de lecture enregistré qui correspond est nécessaire pour obtenir `read_hash_match_unverified`, et une date de modification supérieure de plus d’une seconde à `vector_at` ramène cette correspondance à `unknown`. Un hash différent donne `stale`, et une preuve absente ou indéterminée donne `unknown`. Une section est `read_hash_match_unverified` lorsque les hashs de la section et de la note entière concordent et que leurs dates ne remettent en cause aucune des deux concordances. Une recherche de section terminée sans plage concordante donne `stale`. Les autres cas, dont une plage concordante dans une note modifiée ou une recherche arrêtée par le budget, donnent `unknown`. `read_hash_match_unverified` indique une concordance du hash de lecture 32 bits de Smart Connections, sans date de modification observée qui dépasse celle du vecteur de plus d’une seconde. C’est le meilleur indice de fraîcheur disponible, **pas** une vérification du vecteur stocké : aucun reçu ne relie ce vecteur au texte actuel, et un vecteur calculé sur une autre entrée porte la même étiquette. Aucun résultat Smart Connections n’est présenté comme simplement `fresh`. Le classement hybride sur une génération épinglée garde sa propre base (`hybridSearch.freshness` : `sha256` ou `approximate`). Le hash utilise uniquement l’octet bas de chaque unité UTF-16, donc remplacer `中` (U+4E2D) par `札` (U+672D) laisse toujours le hash inchangé. Une date de modification observée supérieure de plus d’une seconde à celle du vecteur ramène la concordance à `unknown`.
- `vector_compatibility` et `compatibility_basis` indiquent la compatibilité de l’encodeur avec ce sur quoi elle repose. Un réglage recopiable ne l’atteste jamais (`SMART_ENV_QUERY_FINGERPRINT` reste réservé aux générations sémantiques externes épinglées et n’exclut ni n’atteste jamais les vecteurs Smart Connections), et aucune base n’est une preuve cryptographique. Sources par ordre de force : (1) `canary_vector_match` : avec `SMART_ENV_COMPATIBILITY_CANARY=true`, le serveur peut réencoder l’entrée document d’une note autorisée dont le hash de lecture concorde et dont la date de modification observée ne remet pas en cause la concordance. Sur un pont BitNet reconnu, il demande explicitement l’encodage document. Les autres voies de témoin prises en charge utilisent l’appel générique de l’encodeur sélectionné avec une entrée document. Un cosinus d’au moins 0,995 donne `canary_vector_match` ; en dessous, des candidats liés au même enregistrement de modèle peuvent être écartés avec `canary_vector_mismatch`. Le verdict peut être réutilisé tant qu’il est en cache ; (2) `encoder_health_fingerprint` : les métadonnées déclarées par l’encodeur compatible Ollama actif sur `GET /health` donnent l’empreinte de modèle enregistrée, avec zéro en l’absence de `max_tokens`. C’est une concordance de configuration déclarée par l’encodeur, pas une mesure : sur un pont qui encode requêtes et documents sur des périphériques ou des fichiers de poids distincts (par exemple CPU et GPU), rien ne mesure que les deux voies produisent le même espace de vecteurs ; (3) `builtin_profile_fingerprint` : l’empreinte enregistrée correspond au profil Transformers intégré et à la dimension de requête observée ; sinon `compatibility_basis: "unverified"` et `vector_compatibility: "unknown"`. Ces contrôles ne comparent pas les espaces vectoriels des requêtes et des documents. Au niveau de la réponse, `compatibility_basis` est la base la plus forte observée parmi les résultats renvoyés. Les libellés de modèle équivalents (par exemple `modele:latest` et `modele` sous Ollama) se normalisent vers le même nom. Les autres contrôles de compatibilité restent applicables. L’outil écarte avant le classement les candidats qui échouent aux contrôles de compatibilité (`dimension_mismatch`, `provider_mismatch`, `model_mismatch`, `max_tokens_mismatch`, `fingerprint_mismatch`, `canary_vector_mismatch`) et les ajoute à `incompatible_vectors_excluded` (candidats autorisés et filtrés uniquement, y compris les vecteurs d’une autre dimension). Une exclusion partielle publie `incompatible_exclusion_reasons` et `compatibility_warning` (compte, raisons et renvoi vers la recherche textuelle) ; lorsque tous les candidats correspondants sont exclus, l’outil refuse avec `SERVICE_UNAVAILABLE` et `reasonCode: "semantic_vectors_incompatible"` en renvoyant vers la recherche textuelle au lieu d’une liste vide.
- `result_freshness` compte les résultats renvoyés par état (`read_hash_match_unverified`, `stale`, `unknown`). Dès qu’un résultat est obsolète ou indéterminé, `freshness_warning` invite le client à vérifier la note actuelle ou à compléter par une recherche textuelle.
- Chaque résultat indique `vector_at`, `changed_since_vector` et `change_method`. Pour une note, la comparaison porte sur le hash 32 bits du texte actuel et le `read_hash` du vecteur. Quand les deux hashes correspondent et que le fichier est plus récent de plus d’une seconde que le vecteur, la comparaison est indéterminée (`null`, `read_hash_match_mtime_newer`). Avec les dates seules, seul un écart supérieur à ce seuil signale une modification. Un extrait de note dont le hash diffère porte `snippet_freshness: "current_text_changed_since_vector"`.
- Pour une section, le hash porte sur les lignes indexées ou retrouvées. `note_changed_since_vector`, `note_vector_at` et `note_change_method` décrivent séparément la note entière. Les lignes d’une section peuvent rester vérifiées après une édition ailleurs dans la note, tandis que `vector_freshness` reste `unknown` (indéterminée) et déclenche `freshness_warning`.
- Dans tous les modes (y compris en mode `live`), chaque résultat est une note que la lecture directe servirait. Avant le `top_k` final, l’outil écarte les chemins indexés qui ne sont pas des notes Markdown existantes dans le coffre : chemins masqués par un point ou exclus par le MCP (motifs par défaut et `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`, normalisés en NFC et espaces insécables), liens symboliques, jonctions et liens durs, chemins absolus, `file:` ou contenant `..`, autres types de fichiers (y compris les `.canvas`, alors que le mode connecté les lit), fichiers supprimés, et notes dont la lecture échoue ou dont l’identité change pendant la lecture. Les fichiers liés ne fournissent jamais d’extraits. Les notes suivantes prennent les rangs libérés. Le compte des candidats écartés est consigné uniquement dans les journaux du serveur et n’est jamais renvoyé au client ; leurs chemins, titres et textes ne sont jamais renvoyés. Si le coffre est illisible, la recherche échoue avec `semantic_vault_unavailable`. Sans magasin Smart Connections (`SMART_ENV_DIR` non réglé, ou magasin sans vecteur utilisable), la recherche refuse avec `SERVICE_UNAVAILABLE` et `reasonCode: "semantic_index_unavailable"`, dont le message dit ce qui manque ; avec `SMART_ENV_DIR` non réglé, elle ajoute `retryable: false`.
- `folders` compare des segments entiers (`Projets` couvre `Projets/a.md`, pas `ProjetsAnciens/a.md`) avec la même normalisation d’identité de chemin (NFC et espaces insécables).
- Avec `with_snippets: false`, la vérification du texte saute les fichiers au-delà du plafond de lecture directe de 16 Mio et retourne `change_method: "unavailable"`.

La valeur `freshness: "approximate"` signale une observation datée. Le `hash32` de Smart Connections utilise seulement l’octet bas de chaque unité UTF-16. Remplacer `i` (U+0069) par `ũ` (U+0169) conserve par exemple le même hash. Une collision peut passer inaperçue si la date de modification ne signale pas l’édition. Une date ou une comparaison inconnue vaut `null`. Les erreurs de recherche portent `error.details.indexFreshness.status: "unavailable"` et conservent `indexFreshness.freshness: "unavailable"`.

### Classement hybride facultatif

`obsidian_runtime_status` décrit deux stockages distincts. `semanticCache` est le
cache Smart Connections lu par `smart_semantic_search` ; sans Obsidian, il n’est
en général pas configuré et `sharedCache.dbSemanticVectorCount` vaut alors `0`.
`headlessSearch.semanticIndex.configured` indique seulement que le réglage qui
nomme l’index séparé du classement hybride est présent, pas que cet index existe
ou fonctionne. Quand le classement hybride est activé, `hybridSearch` le dit à
chaque réponse de recherche classée.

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
occurrence lexicale. `hybridSearch` indique la génération utilisée
(`generationId`, la date de construction enregistrée par son producteur dans
`generationBuiltAt`, et son âge en secondes entières à la réponse dans
`generationAgeSeconds`) ou le motif du repli lexical. Toute réponse hybride porte
aussi `hybridSearch.coverage` : `indexedNotes`, `indexedSections`, `candidateNotes`,
`coveragePercent` (arrondi à la baisse au dixième), `minCoveragePercent` (le seuil
en vigueur, `SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT`), `defaultMinCoveragePercent`,
`excludedNotes` (notes distinctes par raison d'exclusion, d'après la liste `skipped`
du producteur ; des comptes, jamais des chemins ; les entrées de section ne sont pas
des notes) et `unexplainedExcludedNotes` (`candidateNotes - indexedNotes` moins les
exclusions expliquées, toujours présent, jamais ramené à 0). `skipped` n'est lu que
pour l'affichage : absent ou mal formé, `excludedNotes` est absent, tout l'écart est
inexpliqué et l'admission ne change pas. Une génération qui couvre moins de notes que
le seuil est refusée avec `reasonCode: semantic_coverage_insufficient`, le même objet
`coverage` et les `generationId`, `generationBuiltAt` et `generationAgeSeconds` de la
génération refusée (l'âge est mesuré au moment de la réponse). Un refus mémorisé
pendant le chargement d'une génération plus récente est servi comme le refus de sa
propre génération, jamais comme l'état courant. Les autres échecs de validation
gardent un motif générique. Un index ou un encodeur en chargement indique `slow`.
Les preuves sémantiques sont vérifiées sur le texte observé, qui peut provenir
du cache selon `headlessRead`. Si la génération change pendant la requête,
ses résultats sémantiques sont écartés. Un worker séparé conserve une génération
validée jusqu’à 60 secondes d’inactivité hybride, ou
`OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS`. Le chargement de l’index
s’exécute en parallèle du balayage lexical. Si l’index charge encore à la fin
du balayage, la recherche renvoie les résultats lexicaux avec `slow` ou le dernier
motif d’échec connu. La vérification
de disponibilité et l’encodeur disposent d’un délai supplémentaire de 150 ms par requête, même
quand la recherche relit les notes après un changement du coffre. Le chargement accepte au
plus 160 Mio de vecteurs, 48 Mio de métadonnées, 4 096 dimensions et 60 000
lignes de vecteurs, et le worker de recherche hybride tourne avec une limite de
tas (ancienne génération) de 256 Mio. `SMART_ENV_GENERATION_MAX_ROWS` (entier
de 1 à 88 000) change la limite de lignes et
`OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB` (entier de 256 à 1 024) la limite de
tas ; les limites en octets et en dimensions ne changent pas. Une limite de
lignes au-dessus de 60 000 exige un tas d’au moins 640 Mio. Une valeur ou une
combinaison invalide arrête le serveur au démarrage avec
`semantic_budget_invalid`, qui nomme le réglage et ses bornes, jamais la valeur.
Une génération qui dépasse une limite renvoie les résultats lexicaux avec
`semanticStatus: "unavailable"` et le motif
`The external semantic generation exceeds the hybrid search memory budget.`
Elle reste refusée jusqu’à ce que son identité change. Avec l’encodeur local
e5-small et un tas de 640 Mio, sous Windows et dans un conteneur Linux, des
générations de 73 000 et 88 000 lignes ont
été servies à froid, à chaud et après un changement de génération ; le tas du
worker est resté sous 340 Mio. Les vecteurs vivent hors du tas V8 et la mémoire
native de l’encodeur n’y est pas comptée : dimensionner l’hôte ou le conteneur
sur la mémoire résidente du processus, pas sur le réglage du tas.

Un essai distinct sous Windows 11 (Node 24) portait sur 8 832 notes et une
génération de 59 462 lignes, avec l’encodeur local multilingual-e5-small
et un tas limité à 640 Mio pour le worker sémantique. Avec un délai
d’inactivité de 60 secondes pour le worker lexical principal, le processus
serveur a atteint un pic de 1 572 Mio en recherche séquentielle et de
2 002 Mio avec deux recherches hybrides simultanées (`PeakWorkingSet64`
sous Windows, démarrage compris). Les workers lexical principal et sémantique
peuvent tous deux conserver leur mémoire pendant une minute d’inactivité.
Un essai antérieur avec un délai de 10 secondes et le même budget d’index
estimait à 226,7 Mio les index lexicaux conservés après une recherche à chaud.
En conteneur Linux, seul un coffre synthétique (8 921 notes, génération de
73 887 lignes) a été mesuré, avec les résultats indiqués dans le CHANGELOG. Les
coffres réels et les chevauchements adverses, comme une recherche principale
lente pendant un changement de génération qui démarre le worker de
débordement, restent à vérifier.

Une génération invalide reste refusée jusqu’à ce que
son identité change. Un worker ou un encodeur en panne indique `unavailable`
avec le motif, puis attend 30 secondes avant qu’une nouvelle requête hybride
puisse réessayer. Le worker dispose de 30 secondes pour préparer l’index et de
30 secondes pour l’encodage et le calcul des scores. Le premier encodage charge
aussi le modèle ; pendant ce temps, les recherches répondent avec les résultats
lexicaux. Il est arrêté en cas de
dépassement, même si les requêtes continuent. S’il est dans un appel de
l’encodeur, il s’arrête au retour de cet appel ; d’ici là, les recherches
restent lexicales et aucun second worker sémantique ne démarre.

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
physique, le journal utilise un dossier d'état local commun aux profils et
extérieur au coffre. Le dossier par défaut est
`optimike-mcp/headless` sous `LOCALAPPDATA`, `XDG_STATE_HOME` ou
`~/.local/state`. Tous les processus qui gouvernent un même coffre doivent
utiliser le même dossier d'autorité physique, même si leurs profils ont des
dossiers d'état distincts. Utiliser un dossier local privé et non synchronisé.
Un consommateur qui fournit un dossier explicite doit le partager entre profils.
Le verrou du coffre ne suit pas ce dossier : il se trouve sous le dossier
personnel du compte du système (`AppData\Local\optimike-mcp\headless` sous
Windows, `~/.local/state/optimike-mcp/headless` ailleurs). Des instances d'un
même compte avec des dossiers d'état distincts partagent donc un verrou par
coffre.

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
à la première transaction validée après 30 jours et conserve les réservations
en attente. Il ne contient aucun texte de note, sauf les octets d’un plan que
le magasin a refusé pour une erreur, gardés jusqu’à ce que ce magasin montre sa
cause levée, ou purgés à la première transaction validée après 30 jours (voir la
création de notes sans Obsidian). Il exclut aussi les
chemins, sauf le chemin relatif de chaque note créée sans Obsidian, dont le
statut a besoin pour régler cette création. Les lignes qu’il supprime ou
purge sont écrasées dans le fichier SQLite (`secure_delete`) ; le fichier de
rollback que SQLite supprime après chaque transaction, et les secteurs du
disque qu’il occupait, ne le sont pas, ni ce qu’une version antérieure a
supprimé. Un fichier SQLite local distinct garde le chemin relatif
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
   Renommer une étiquette dans tout le coffre (`operation: "rename"`) ne marche pas sans Obsidian : l’essai à blanc
   liste les notes, mais l’application est refusée et n’en change aucune. Ajouter ou retirer l’étiquette note par note,
   ou la renommer dans Obsidian.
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
aussi les anciennes comparaisons de listes. Pour les liens et les requêtes Operon list
et query prises en charge, il rafraîchit son cache avant chaque rejeu. Sans
Desktop, les filtres enregistrés sont refusés et comptés comme refus. Bases utilise la sélection stricte sur disque. La recherche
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
