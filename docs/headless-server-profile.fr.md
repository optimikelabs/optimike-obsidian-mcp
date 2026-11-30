# Profil serveur headless

Version anglaise : [headless-server-profile.md](headless-server-profile.md)

Documentation liée : [Pilote Linux headless multi-client](headless-multiclient-pilot.fr.md)

Docs liées : [README](../README.fr.md), [Guide d’exploitation](../OPERATIONS.fr.md), [Matrice des capacités runtime](runtime-capability-matrix.fr.md), [Guide de routage MCP](mcp-routing-guide.fr.md)

Ce profil sert à valider un serveur dédié ou une copie Sync. Il garde une posture stable : lecture seule d’abord, écritures guarded seulement après preuve du profil en lecture seule.

## Contrat

- Utiliser un vault dédié ou copié, pas le vault Desktop vivant.
- Garder Obsidian Headless Sync en `pull-only` pour la première validation serveur.
- Garder Optimike MCP en `headless-readonly` tant que list/read/search/tasks/Bases/status ne sont pas verts.
- Avec le cache partagé actif, `obsidian_get_frontmatter` lit une clé YAML et `obsidian_note_links` renvoie les liens sortants, les liens non résolus et les backlinks. L’index couvre les wikilinks, les liens et intégrations Markdown locaux et les wikilinks YAML entre guillemets. Il ignore les liens dans le code, les formules en ligne ou en bloc et les blocs et commentaires HTML. L’index conserve les wikilinks dans le HTML en ligne, comme le confirme le cas Desktop InlineHtml.md.
- Vérifié avec [obsidian-1.15.1.json](../scripts/native-oracle/fixtures/obsidian-1.15.1.json), cas `Comments.md`. Le MetadataCache de Desktop inclut les liens des commentaires `%%` fermés et non fermés. L’index headless les inclut aussi. Le rendu en mode Lecture reste hors corpus.
- Vérifié avec la même fixture, cas `Properties.md`. Une chaîne YAML ou un élément de liste entouré de `[[` et de `]]` fournit une seule référence qui couvre toute la valeur. Du texte autour du wikilink empêche sa détection. Les clés de liens d’une liste incluent l’indice, par exemple `items.0`. Les liens dans un objet imbriqué portent leur clé complète, par exemple `obj.inner` ou `objlist.0.a`, comme dans le cas `ObjectProperties.md`. Un wikilink vide dans une propriété pointe vers sa propre note et les embeds dans les propriétés sont ignorés. Une date seule reste une chaîne comme `2026-02-03` dans le JSON de la note, la lecture d’une clé et les lignes Bases locales.
- Dans un wikilink headless, `[[` non échappé ouvre un nouveau lien si l’alias courant est inachevé. Les crochets simples sont admis dans les alias. Les positions renvoyées correspondent à la note d’origine. Les compteurs de liens non résolus regroupent les cibles Markdown avec ou sans extension `.md`.
- Sans alias, les liens vers des titres et des blocs utilisent un libellé tel que `Cible > fragment`. Les titres imbriqués ont un séparateur par niveau et un fragment de la note courante affiche le titre seul. Ces libellés s’appliquent aussi aux liens des propriétés YAML. Vérifié avec `fragment-labels.json` et `rename-links-1.15.1.json`.
- L’index des liens se construit sur un thread séparé après la mise à disposition du cache texte. La lecture, les listes, la recherche et le frontmatter restent disponibles pendant la construction. Durant cette période, `obsidian_note_links` renvoie `SERVICE_UNAVAILABLE` avec `reasonCode: headless_link_index_building` et `retryable: true`.
- Les grosses notes sont analysées par sections, si possible entre deux paragraphes. Si le délai d’analyse expire, le worker réessaie par sections plus petites. Un repli qui aboutit conserve ses références utilisables, même si sa couverture est limitée. Si le repli expire ou si une note isolée épuise la mémoire du worker, l’index peut réessayer par sections plus petites une minute plus tard. L’atteinte du plafond marque la source `region` jusqu’à ce que son contenu change. Les erreurs de stockage retardent l’indexation et préservent les références existantes.
- Lorsqu’une source limitée concerne la réponse, `indexCoverage.sourceComplete` décrit ses liens sortants et non résolus. `backlinksComplete` vaut false si une source limitée contient ou pourrait contenir un lien vers la note demandée. Une source limitée peut produire des liens manquants ou en trop. Ses entrées portent `confidence: "uncertain"`. `limitedSourceCount` compte les sources concernées et `limitedSources` affiche jusqu’à 20 chemins relatifs au coffre avec leur motif (`cap`, `region`, `timeout` ou `oom`). Le motif `region` couvre les sections incertaines et les autres échecs d’extraction.

L’index filesystem se règle avec `OBSIDIAN_LINK_LARGE_NOTE_BYTES` (262144 par défaut), `OBSIDIAN_LINK_SECTION_BYTES` (65536), `OBSIDIAN_LINK_MAX_REFERENCES` (8192 par source traitée par sections) et `OBSIDIAN_LINK_BATCH_BYTES` (262144 octets de texte source par lot). Une modification des limites d’extraction entraîne la reconstruction de l’index des liens après la disponibilité du cache texte.
Le budget d’analyse initial se règle avec `OBSIDIAN_LINK_PARSE_TIMEOUT_MS` (10000 par défaut). Il augmente avec la taille de la source. Le repli conserve jusqu’à 32768 références pour les notes sous le seuil des grosses notes.
`OBSIDIAN_LINK_MAX_RETRY_ATTEMPTS` plafonne le nombre de tentatives pour une même empreinte après une expiration ou un épuisement de mémoire (2 par défaut, de 1 à 10). Le premier échec compte dans le plafond, donc la valeur 3 autorise jusqu’à deux réessais différés.
Avec `requireComplete: true`, `obsidian_note_links` refuse une couverture filesystem incomplète et renvoie `headless_link_coverage_incomplete` avec les diagnostics des sources.
Utilisez les mêmes valeurs `OBSIDIAN_LINK_*` pour les processus qui partagent une base de cache, car des réglages d’extraction différents les font réindexer les notes les uns des autres.
- Lorsqu’un processus réconcilie le cache texte partagé, l’outil de liens renvoie un motif réessayable qui précise l’état du cache. `headless_link_cache_refreshing` indique un rafraîchissement complet ou périodique en cours. `headless_link_cache_events_pending` indique des événements de fichiers en cours de traitement. `headless_link_cache_uncertain` indique que le cache attend un rafraîchissement réussi.
- Quand plusieurs chemins Markdown correspondent, la résolution sur disque privilégie le dossier de la note source, puis le chemin le plus court, puis l’ordre alphabétique. Elle indique `resolution.ambiguous: true` lorsqu’elle départage plusieurs candidats. Ce départage reste à confirmer dans Desktop. Les chemins explicites relatifs ou depuis la racine ciblent l’emplacement indiqué. Le scan résout les noms des pièces jointes et les chemins exclus par l’utilisateur sans mettre leur contenu en cache. Les exclusions techniques comme `node_modules`, `dist`, `build`, `tmp` et `coverage` restent hors de l’inventaire. Les chemins commençant par un point exigent une réinclusion explicite de type gitignore.
- Le comptage regroupe les références par chemin de destination, y compris lorsque leurs fragments diffèrent. La validation des fragments de titre et de bloc est `unknown`. Pour les formules en ligne, il applique la [règle de délimitation de Pandoc](https://pandoc.org/MANUAL.html#extension-tex_math_dollars) et préserve les dollars dans les destinations de liens, les autoliens et les wikilinks. Les règles exactes des métadonnées Desktop pour les délimiteurs dollar restent à vérifier.
- Le backend filesystem lit le cache partagé, qui peut contenir du Markdown actualisé via Local REST. Après une mise à jour REST, seules les lignes dont l’empreinte a changé sont réindexées, sans rouvrir les notes du coffre. Un changement de racine ou de périmètre d’exclusions impose un nouvel inventaire sur disque.
- Garder le cache MCP hors du vault synchronisé.
- Utiliser les exclusions pour le bruit opérationnel, sans prétendre qu’elles bloquent les téléchargements Obsidian Sync.
- Le déplacement, la suppression, les écritures Bases, la validation de format et les outils Canvas minimaux suivent des contrats filesystem bornés.

## Identité Unicode des chemins

L’inventaire du disque, la lecture des notes, la recherche globale, Tasks et
les lignes des Bases locales utilisent des chemins relatifs en NFC. Sur WSL ext4,
Obsidian Desktop 1.15.1 affiche U+00A0 et U+202F comme des espaces ordinaires et
conserve U+2007 et U+3000. L’oracle a vérifié que deux graphies, composée et
décomposée, du même chemin apparaissent une seule fois sous la forme composée.
Un chemin décomposé unique reçu via Sync est lu avec sa graphie sur disque
et affiché en NFC.

Quand plusieurs graphies partagent la même identité, les lectures affichent
un seul chemin canonique et signalent les graphies concurrentes avec
`path_normalization_collision`. La lecture directe renvoie `CONFLICT`, avec
le chemin canonique et les graphies concurrentes dans `error.details.normalizationCollision`.
Ce chemin peut être celui d’un dossier ancêtre ambigu. Chaque lecture headless vérifie
les graphies sur disque. Elle sert le contenu du cache si l’identité, la taille et
les horodatages précis de modification du fichier et de ses métadonnées concordent
avec la dernière lecture vérifiée. Une note nouvelle ou
modifiée est relue et actualisée dans le cache. Si une note indexée a été supprimée
ou déplacée, lire son ancien chemin retire l’entrée périmée et renvoie `NOT_FOUND`.
Le serveur réutilise le listing d’un dossier tant que son périphérique, son inode,
son mtime et son ctime concordent. Si le fichier ou le dossier change pendant la
vérification, la lecture réessaie brièvement. Si la vérification reste impossible,
elle renvoie `SERVICE_UNAVAILABLE` avec `retryable: true`.
Sous Windows, Node ouvre le fichier avec le partage de suppression et le ferme
avant la dernière vérification du chemin. Certains outils externes qui remplacent
un fichier par renommage d’un temporaire peuvent encore recevoir `EPERM` ou
`EBUSY` pendant les lectures concurrentes et doivent réessayer.
La recherche, Tasks et les requêtes Bases locales
filtrées écartent le contenu ambigu et signalent la collision. Une requête
Bases locale sans filtre peut afficher l’identité avec des propriétés vides.
Une collision sur un dossier ancêtre rend aussi ses descendants ambigus.

Le choix du contenu par Desktop a été observé uniquement sur ext4 et peut
varier selon le système de fichiers. Le mode headless ne renvoie le contenu
d’aucune des entrées concurrentes. Les écritures gouvernées sur disque, y compris le déplacement, la suppression,
la reprise et la restauration, vérifient de nouveau la cible et tous ses ancêtres, puis refusent avec
`path_normalization_collision` tant que les entrées sont ambiguës.
Ce contrôle s’applique au plan, à la publication, à la reprise et au retour
arrière, même si les instructions du coffre sont désactivées. Un fichier
décomposé unique peut être édité via son chemin NFC et conserve sa graphie
sur disque.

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

## Provenance des lectures de notes

Dans les trois modes headless, `obsidian_runtime_status` indique le mode
d’exécution et renvoie `headlessRead.source: "filesystem"`. Le serveur
lit depuis son cache local sans connexion à Obsidian Desktop.
`headlessRead.refreshing` signale un scan en attente ou en cours.
`headlessRead.newestFileMtimeMs` contient la date de modification la plus
récente parmi les fichiers Markdown indexés par ce processus, ou `null` si
l’index est vide. `sharedCache.lastRefreshAt` indique la fin du dernier
rafraîchissement réussi connu de cet index.
`headlessRead.lastSuccessfulRefreshStartedAt` indique son début. Ce champ
vaut `null` si le début est inconnu, notamment avec un ancien état SQLite.
`headlessRead.refreshOrigin`
indique s’il provient de ce processus (`"process-refresh"`) ou de l’état
SQLite chargé au démarrage (`"startup-snapshot"`). Chaque processus conserve
son propre repère pendant les scans des autres serveurs. Les dates sont
exprimées en millisecondes depuis l’époque Unix.

`obsidian_read_note`, `obsidian_list_notes` et `obsidian_global_search`
renvoient un objet `provenance` pour les lectures réussies et les erreurs de
disponibilité lorsque le cache headless est activé, y compris en mode
compact. Il contient `source: "filesystem"`, `refreshOrigin` quand
l’origine est connue, `lastSuccessfulRefreshStartedAt` et `lastRefreshAt`.
`partial: true` signifie que les résultats peuvent être incomplets.
Ce champ apparaît aussi quand une requête attend la fin du premier scan.
`refreshing: true` signale une activité de rafraîchissement pendant la
requête, même si le scan se termine avant la réponse.

La fenêtre `maintenant − lastSuccessfulRefreshStartedAt` couvre les
modifications sur disque que le scan a pu manquer en raison de son
déroulement, y compris juste après un redémarrage qui réutilise l’état
SQLite. Un fichier peut changer entre sa lecture et la fin du scan. Les
fichiers peuvent être observés à des moments différents. Cette fenêtre
décrit uniquement le déroulement du scan.

## Preuve de synchronisation amont

Le statut runtime, la provenance des lectures et les deux endpoints HTTP
exposent `upstreamSync`, `lastSuccessfulPullAt`, `lagSecondsUpperBound` et
`evidenceSource`. Le champ HTTP `freshnessScope: "local-cache"` et les codes de
readiness restent liés à la lecture locale. Comparez la dernière synchronisation
au début du scan pour savoir si le cache MCP a observé ses changements.
`lagSecondsUpperBound` arrondit à la seconde supérieure le temps écoulé depuis
le **début** de la dernière synchronisation réussie. Cette borne porte sur
l’âge de l’observation du coffre distant. Les modifications non envoyées par
un appareil, les fichiers exclus et les appareils déconnectés échappent à
cette mesure.

| Signal | Donnée exploitable |
| --- | --- |
| Exécution ponctuelle de `ob sync` | Une sortie normale à zéro marque la fin de la passe, même sans téléchargement. Un code non nul, une interruption ou un délai dépassé marque un échec. |
| `ob sync --continuous` | La présence du processus signale son exécution. Sa sortie ne prouve pas un pull réussi. |
| `ob sync-status --json` | Configuration exploitable par programme, sans date documentée de dernier pull réussi ni repère côté serveur. |
| Journaux CLI et Sync | Diagnostic humain, sans schéma stable de corrélation, de fin ou d’horodatage. |
| Fichiers d’état internes et dates des notes | Aucun schéma stable ni date de pull documentés. Les fichiers répliqués peuvent conserver les dates d’origine. |

Voir [Obsidian Headless Sync](https://obsidian.md/help/sync/headless),
[la référence CLI](https://github.com/obsidianmd/obsidian-headless#commands) et
[les conflits Sync](https://obsidian.md/help/sync/troubleshoot).

Définissez `OBSIDIAN_SYNC_HEARTBEAT_FILE` avec un chemin absolu hors du coffre,
dans un dossier contrôlé par l’opérateur. Le lecteur attend le
[reçu JSON versionné](headless-server-profile.md#upstream-sync-evidence).
Écrivez d’abord un fichier temporaire voisin, puis remplacez le reçu en une
opération atomique. Le script livré crée un reçu privé. Utilisez le même
compte dédié pour MCP et le script, ou des permissions qui donnent au compte
MCP la lecture à chaque remplacement.

Le reçu v2 contient `vaultBinding`, le SHA-256 du chemin réel absolu du coffre
en UTF-8, sans retour à la ligne. Un reçu d’un autre coffre ou un ancien reçu
sans empreinte donne `unknown`. Utilisez des dates ISO UTC avec millisecondes.
L’état du reçu est `running`
au démarrage, `ok` après réussite, ou `error` après échec. Conservez le dernier
`lastSuccessfulPull` au démarrage et en cas d’échec, ou laissez `null` jusqu’à
la première réussite. Le backend renvoie `unknown` si la preuve est absente,
illisible, datée dans le futur, incohérente ou si aucun pull réussi n’a été
observé. Le délai `OBSIDIAN_SYNC_STALL_SECONDS` (600 par défaut) donne
`stalled` si le reçu n’est plus actualisé. Un reçu récent signalant un échec
donne `error`. Sinon, un pull réussi dans la fenêtre
`OBSIDIAN_SYNC_CURRENT_SECONDS` (180 par défaut) donne `current`, puis
`lagging` au-delà. Une exécution en cours peut conserver l’état établi par
la dernière passe réussie.

`OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` active le garde-fou d’écriture
optionnel. Une écriture headless renvoie `upstream_sync_write_blocked` face
à un état `unknown`, `stalled`, `error` ou à un pull trop ancien. L’erreur
inclut `upstreamSync` et le code `syncWriteRefusal`. Les
lectures, les simulations et les préconditions existantes restent
applicables. Le statut runtime et `/statusz` authentifié listent les chemins
relatifs des `syncConflictFiles` indexés, selon le motif Markdown daté
d’Obsidian, avec une limite de 100 et le total `syncConflictCount`. La fusion
automatique par défaut d’Obsidian ne crée aucun fichier de conflit. Une liste
vide indique seulement qu’aucun fichier indexé ne correspond au motif.
`/readyz` public ne contient aucun nom de note.

Le script livré `scripts/obsidian-sync-heartbeat.mjs` exécute une passe du CLI
avec un délai maximal et écrit le reçu. Planifiez-le sous le compte ayant
déjà exécuté `ob sync-setup`. Utilisez un seul service Sync par coffre, en
`pull-only` pour une réplique en lecture seule. Voir les
[exemples de déploiement](../OPERATIONS.fr.md#services-sync-et-index-sémantique-headless).

## Durabilité des écritures gouvernées après Sync

Gardez **un seul appareil rédacteur par dossier synchronisé** tant que Sync peut
accepter des envois préparés sur une version antérieure. Laissez le MCP en lecture
seule dans les dossiers que des personnes modifient depuis d’autres appareils.
Le serveur et le wrapper Sync doivent partager l’horloge de l’hôte et le même
montage. Utilisez un fichier heartbeat privé hors du coffre pour chaque
réplique. La durabilité exige la liaison du wrapper à la réplique (chemin
canonique, périphérique et inode). Les anciens heartbeats restent lisibles pour
la fraîcheur. Séparez les heartbeats entre hôtes et entre répliques, même si des
conteneurs utilisent le même chemin interne. Aucun décalage d’horloge n’est
estimé.

`committed` et `verified` attestent l’écriture et la relecture locales. Le serveur
observe les passes réussies commencées strictement après le commit, pendant
**24 heures**. Le statut lit l’observation enregistrée. Une passe ultérieure
peut montrer la perte d’un effet précédemment observé.

| `durability` | Signification |
| --- | --- |
| `pending_upstream` | Écriture suivie en attente d’une première observation. |
| `present_after_sync_pass` | La dernière preuve montre l’effet sur la réplique du serveur après une passe réussie. |
| `degraded_after_sync_pass` | La preuve est partielle ou contradictoire. Un fragment ajouté peut être dupliqué ou un ancien fragment peut réapparaître à côté du nouveau. |
| `evicted_upstream` | Le retour à un état antérieur a laissé des preuves sur le chemin observé après une passe réussie. Le reçu conserve cette observation. |
| `unknown` | La preuve manque ou reste ambiguë. Un chemin absent peut correspondre à un renommage ou à une suppression. |

`durabilityObservation` donne la date de la dernière passe évaluée, celle de
la passe qui a fourni la preuve et le nombre cumulé d’observations de présence.
Un échec temporaire de lecture conserve la preuve précédente et permet une
nouvelle tentative. `durabilityReason` précise entre autres un chemin absent,
un effet ambigu, une limite dépassée ou une annulation gouvernée
(`reverted_by_server`). Après `durabilityMonitoringEndsAt`, le statut devient
`unknown` avec le motif `observation_window_expired`, sauf pour une éviction
déjà consignée. Les dates des observations restent consultables.

Ne prenez aucune décision automatique à partir de `present_after_sync_pass`.
Ce statut décrit la copie locale après la passe indiquée. L’envoi vers Sync,
l’accord des copies et l’intégrité de la note exigeraient des vérifications
distinctes. Un auteur peut rétablir volontairement un texte ancien. Le contrôle
consigne le retour observé sans l’attribuer à un appareil ni à Sync.

Le contrôle rejoue le changement publié sur la copie observée à partir de
trois versions. Il utilise la version scellée avant écriture, la version
publiée et la copie actuelle. Il rapproche les éditions Markdown par lignes,
puis éventuellement par mots à l’intérieur d’une ligne. Un rejeu qui laisse
la zone intacte indique la présence de l’effet. Une fusion propre qui
réintroduirait le changement indique sa perte. Un conflit renvoie `unknown`
avec le motif `modified_by_other`, sans attribution à un appareil ni à une
personne. Une perte partielle, un doublon ou deux insertions différentes au
même emplacement peuvent donner une dégradation. Dans ce dernier cas, les
trois versions ne suffisent pas à distinguer une édition humaine d’un envoi
périmé.

Pour une création, la base est absente. Le contrôle compare les propriétés non
gérées par clé et cherche les lignes de contenu distinctives ou une retouche
reconnaissable. Les titres, séparateurs, champs vides et blocs de callout sont
insuffisants pour établir la présence. Le Markdown ne révèle pas l’origine
d’un paragraphe arbitraire de modèle. Pour les remplacements, les fins de
ligne, les espaces en fin de ligne et les marqueurs de listes non ordonnées
sont normalisés. Un paragraphe déplacé peut rester identifiable par son texte
unique. La position d’un élément de liste peut compter.

Les écritures scellées successives utilisent leur version de départ, même
après une retouche intermédiaire. Une annulation gouvernée est identifiable.
Les déplacements et mises à la corbeille relèvent d’un autre journal.
Un lot traite au plus huit opérations, lit le heartbeat avant et après le
lot et délègue à un thread dédié la comparaison et la transaction SQLite
des métadonnées. Le budget est de 256 Kio pour la paire d’images avant et
publiée, et de 256 Kio pour la note actuelle. Un dépassement donne `unknown`
avec un motif explicite.

Le journal privé conserve au plus 512 images ordinaires, soit jusqu’à
128 Mio de contenu publié supplémentaire. Les évictions constatées gardent
leurs métadonnées hors plafond jusqu’à expiration normale du plan (30 jours
après l’écriture par défaut). Les 2 048 évictions les plus récentes gardent
leurs octets publiés, jusqu’à 512 Mio au total. Au-delà, les octets les plus
anciens expirent. Le reçu garde le signal d’éviction et indique le motif
`recovery_image_expired`. La requête de restauration exclut ces images.
`/statusz` et `/readyz` exposent `upstreamDurability.recentEvictions`,
`recentDegradations` et `windowSeconds` pour les premières détections
conservées des dernières 24 heures.

Pour restaurer, utilisez la [requête SQL en lecture seule](headless-server-profile.md#recover-an-evicted-edit)
et comparez les images avant, publiée et actuelle. Réintégrez seulement
l’édition voulue puis scellez une nouvelle proposition avec
`obsidian_note_replace_plan`, l’empreinte `expectedBeforeSha256` de la version
actuelle et une nouvelle clé d’idempotence. Validez avant d’appliquer. Vérifiez
tout déplacement ou suppression avant d’envisager de recréer une note absente.
Une création approuvée passe par `obsidian_note_create_plan`, avec dates
gérées par la politique et vérification d’absence. Le contrôle consigne
l’observation sans écrire dans la note.

## Operon sans Desktop

Choisissez `MCP_TOOL_PROFILE=tasks`, `operational` ou `full`. Dans les trois modes headless, `operon_list_tasks`, `operon_query_tasks`, `operon_get_task`, `operon_find_tasks`, `operon_get_relationships`, `operon_get_configuration`, `operon_status` et `operon_validate` lisent la copie synchronisée. `operon_query_saved_filter` prend un ID exact obtenu via `operon_get_configuration`.

Le lecteur analyse le Markdown du cache. Il reconnaît les cases inline avec un `operonId` et des champs `{{clé:: valeur}}`, ainsi que les tâches fichier identifiées par leur frontmatter YAML. Un dossier comme `_Operon` sert de destination de création. Une tâche fichier peut se trouver ailleurs. Les deux formats portent les identifiants, dates, règles et occurrences de récurrence, relations stockées et champs gérés. Le lecteur ignore les blocs de code clôturés et les commentaires. L’indentation seule ne définit pas de parent.

Synchronisez `.obsidian/plugins/operon/data.json` avec les notes. Ce fichier fournit les pipelines, identifiants et indicateurs de statut terminal, priorités, correspondances de champs, dossiers exclus, réglages de création et filtres enregistrés. Le lecteur accepte les réglages à plat et les paquets versionnés (2 et 3). En l’absence du fichier, il peut lire les champs canoniques, et les outils de configuration et de filtres renvoient `operon_filesystem_configuration_missing`. Le manifeste du plugin fournit sa version s’il est présent. Les épingles peuvent venir du paquet ou de l’ancien fichier `state/pinned-tasks.json`. Les index d’exécution, minuteurs actifs, automatismes de récurrence, rappels, numéros de série et caches de calendrier restent gérés par le plugin.

La [documentation de stockage d’Operon](https://www.operon.cc/docs/docs-046-plugin-data-and-state-files/) décrit les fichiers JSON de récurrence et de minuteurs, les enregistrements de livraison des rappels et l’index d’exécution reconstructible.

Chaque lecture indique `source: "filesystem"`, `freshness`, `cacheStatus`, `lastRefreshAt`, `lastRefreshCompletedAt` et `partial`. Avec `partial: true`, l’index est incomplet pendant le démarrage, une actualisation ou une erreur du cache. Quand l’outil propose `forceRefresh`, ce paramètre actualise l’index partagé depuis le disque. L’actualisation ne prouve pas que Desktop ou Sync est actif.

Les anciens réglages sans liste de pipelines permettent la lecture des tâches et signalent que la résolution des statuts de workflow est indisponible. Si le serveur utilise un autre fuseau que Desktop, renseignez le fuseau IANA du coffre dans `OPERON_TIMEZONE`. Le lecteur consulte cette variable puis le réglage du plugin s’il existe. Une valeur non vide et invalide de `OPERON_TIMEZONE` empêche le démarrage. La variable `TZ` influe sur le fuseau serveur et déclenche toujours l’avertissement en l’absence de fuseau Operon configuré. Il applique le même fuseau aux horodatages des fichiers et aux dates relatives. Les réponses indiquent `timeZone` et `timeZoneSource`. Elles contiennent aussi `timeZoneWarning` si le lecteur utilise le fuseau par défaut du serveur ou se replie sur UTC quand ce fuseau est indisponible.

Le finder classe les résultats localement en s’appuyant sur les dates stockées. Les relations lues comprennent les liens stockés, leurs inverses et la hiérarchie qui en découle. La validation, les scores du finder, les révisions et les métadonnées de configuration peuvent différer de Desktop. Le diagnostic des capacités indique que la lecture Operon est prête lorsque le cache est prêt et que `data.json` est valide. Les relations inférées par le moteur, la découverte des modèles de dossier et les minuteurs exigent Desktop. L’outil de compatibilité pour les minuteurs renvoie `operon_filesystem_live_required`. Les filtres enregistrés prennent en charge les groupes imbriqués, les arborescences de dossiers ainsi que les conditions usuelles sur les cases, textes, dates, listes, tags et épingles persistées. Comme dans Operon 4.6, `thisWeek` couvre du lundi au dimanche. En tri croissant, les dates vides passent en premier. Les statuts vides passent en dernier dans les deux sens. Le tri par dossier laisse la main au critère suivant. Quand toutes les clés du filtre sont à égalité, le mode headless compare le chemin relatif NFC en ordre ordinal, puis la ligne numérique (zéro pour les tâches fichier), puis l’identifiant Operon. Si l’égalité persiste, il compare les graphies brutes des chemins en ordre ordinal. Ce départage s’applique avant la pagination. Dans le bundle Desktop Operon 4.6.0 examiné, les ex æquo conservent leur ordre d’insertion dans l’index. Leur séquence brute ne fait donc pas partie du contrat de parité. Les champs, opérateurs ou tris non pris en charge renvoient `operon_filesystem_filter_unsupported`.

La liste utilise le niveau `warm` du Bridge Developer API V1 et les identifiants canoniques de priorité. Elle omet la progression native des cases. Pour une tâche fichier, le lecteur peut utiliser la date de création du fichier. Il signale alors qu’elle peut correspondre à l’arrivée de la copie synchronisée. Comme Operon 4.6, le lecteur retient la plus récente entre la date de modification stockée et le `mtime` converti dans le fuseau retenu. Une tâche inline utilise sa propre date de modification stockée. L’index ignore les chemins masqués et applique les exclusions Operon aux fichiers disponibles dans le cache partagé. Les exclusions du cache peuvent réduire ce périmètre, ce que signale la réponse. Les filtres groupés et dynamiques renvoient une erreur explicite, et les curseurs sont liés à la génération qui les a produits.

En headless, `operon_get_configuration` explique les écarts connus dans `configurationDifferences`. Le lecteur ajoute les sept champs fixes du catalogue Developer API et dérive les modèles de tâche fichier minimaux à partir des pipelines. Il signale les modèles de dossier de Desktop comme `unknown`. Il conserve le sens de synchronisation des champs ainsi que la langue, les cibles des tâches parentes et les réglages d’index et de documentation stockés. Il lit les filtres sur disque, y compris lorsque le Bridge 0.9.9 lit `filters` au premier niveau du catalogue et qu’Operon 4.6 publie les définitions dans `policies.filters`.

### Mutations Operon gouvernées

`headless-filesystem` reprend les schémas de `operon_create_task`,
`operon_update_task`, `operon_transition_task`, `operon_list_pending_recoveries`
et `operon_recover_mutation`. Il exige Operon 4.6.0, les noms canoniques des
champs scalaires, un cache complet et la politique de dates des écritures
Markdown gouvernées. L’échange atomique est obligatoire, même si le repli
avec absence transitoire est activé pour d’autres outils. L’application exige
`OPERON_MUTATIONS_ENABLED=true` et une politique MCP autorisant l’écriture.

| Outil | Périmètre sur disque |
| --- | --- |
| `operon_create_task` | Ajout d’une tâche inline indépendante à la fin d’une note existante passée dans `task.targetPath` |
| `operon_update_task` | Description ou tags inline. Priorité, échéance et date de démarrage sur une tâche inline canonique ou une tâche-fichier à propriétés scalaires simples. Une chaîne vide efface un champ scalaire pris en charge |
| `operon_transition_task` | Statut configuré, identifiant stable ou intention du pipeline de la tâche. Un statut terminal règle la case et la date locale de fin ou d’annulation |
| `operon_resolve_task` | Identifiant, emplacement exact, chemin, nom ou recherche textuelle locale. Les ambiguïtés sont signalées |
| `operon_list_pending_recoveries` / `operon_recover_mutation` | Réconciliation du même plan dans le journal. La récupération accepte `recovery.kind="developer-api"` en politique d’écriture complète. Les deux appels exigent une liste de préfixes Operon vide |

Lancer une simulation et utiliser une autre clé d’idempotence pour
l’application. La simulation peut sceller un aperçu sous `MCP_WRITE_MODE=readonly`
sans modifier le coffre. Une transition vers le statut courant ou l’effacement
d’un champ absent renvoie `noChange` et un objet `fieldValues` vide. En cas de
perte de réponse, relire le résultat avec la même requête et sa clé d’application,
ou réconcilier la référence renvoyée. Si un autre appareil modifie la note
après une interruption avant la mise en place des octets à publier, la reprise
enregistre un `CONFLICT` définitif et préserve la modification. Avant la préparation de l’écriture, une modification des réglages ou de l’état d’Operon clôt aussi la reprise en `CONFLICT`, tandis qu’un échange atomique indisponible la laisse en attente. La
révision issue de la lecture lie les octets de la note et la configuration.
Une modification concurrente déclenche `CONFLICT`. Les reçus indiquent
`source: "filesystem"`. Les dates de la tâche utilisent
`OPTIMIKE_VAULT_TIMEZONE`. Régler cette valeur sur le fuseau des appareils qui
exécutent Obsidian. Operon utilise l’heure locale du processus Desktop. La date de modification de la note suit la
politique de dates des écritures gouvernées.

Le mode sur disque refuse les tâches récurrentes, suivies par un minuteur ou
reliées à d’autres tâches, ainsi que les transitions susceptibles de déclencher
un déplacement, un archivage, un désépinglage ou une mise à jour de la
numérotation des projets. La création de tâches-fichiers, le routage
automatique, les modèles, les champs complexes et les propriétés non gérées
exigent Desktop. Les dates-heures de début et de fin, l’estimation et toute
mise à jour d’une tâche avec un début ou une fin de créneau enregistrés
exigent aussi Desktop. Operon peut en déduire une date planifiée, une heure de
fin et d’autres effets de workflow. Voir les [règles de planification d’Operon 4.6.0](https://github.com/hasanyilmaz/operon/blob/4.6.0/src/core/scheduling-rules.ts).
Les profils de compatibilité signalent aussi cette exigence
pour l’adoption (conversion des métadonnées Tasks), les notes quotidiennes ou
hebdomadaires (routage et réalignement), les mises à jour par lot (plusieurs
sources), les épingles (état du plugin), les relations (liens réciproques et
agrégats), la récurrence (séries et occurrences suivantes), les déplacements et
les conversions (plusieurs sources).

Après le build, `node scripts/test-operon-headless-writes.mjs` compare les
octets produits aux captures synthétiques du moteur d’écriture et du
sérialiseur inline d’Operon 4.6.0. Les captures de tâches-fichiers utilisent le
substitut YAML des tests amont. `stringifyYaml` d’Obsidian et la parité de bout
en bout avec Desktop et le Bridge restent à vérifier. Comme Operon, le mode
headless refuse un BOM avant le frontmatter d’une tâche-fichier avec
`malformed-frontmatter`. Il conserve le BOM inline et les fins de ligne
d’origine. Desktop peut réécrire des lignes modifiées ou du frontmatter en LF.

### Banc de parité Operon

Lancez `npm run build` puis `npm run test:operon-headless` pour exercer MCP sur un coffre synthétique avec un Bridge Local REST simulé. Pour une comparaison manuelle, ouvrez une copie jetable dans Desktop, activez Operon et le Bridge en lecture seule, puis attendez la fin de l’indexation. Ajoutez à la racine `operon-parity-copy.md` avec une seule ligne `operon-parity-copy: <nouvel UUID>`. Renseignez `OPERON_PARITY_LOCAL_REST_URL` avec l’adresse locale et `OPERON_PARITY_LOCAL_REST_KEY` avec sa clé, puis lancez la commande suivante.

```bash
node scripts/operon-headless-parity.mjs /chemin/vers/copie-jetable
```

Réservez `OPERON_PARITY_VERIFY_SSL=false` au certificat autosigné d’une adresse locale. Le script vérifie le marqueur via REST, utilise des caches temporaires privés, parcourt les pages d’`operon_list_tasks` des deux côtés et compare la configuration et la validation. Il vérifie la première page du finder, les relations à une profondeur de un pour dix tâches au plus et toutes les pages de chaque filtre enregistré. Pour les filtres, il compare l’ordre des groupes distincts et les identifiants des membres de chaque groupe d’ex æquo. Un contrôle distinct exige la même séquence headless avec différentes tailles de page. Il compte à part les écarts de configuration connus et les comparaisons indisponibles. Il ignore les versions, les révisions, le type de source et le champ de transport `sourceMtime`. Un écart inattendu renvoie un code de sortie non nul. Gardez la copie stable pendant la comparaison.

## Mode miroir sur un serveur live

Activer `MCP_SHADOW_PARITY=true` sur un backend en
`OBSIDIAN_RUNTIME_MODE=live` avec `OBSIDIAN_VAULT` renseigné. Le mode est
désactivé par défaut. Son activation exige Node 24.10 ou une version ultérieure
avec l’autorisateur natif SQLite. Le démarrage échoue si l’autorisateur est
indisponible. Sous Node 22, seuls les tests sur coffres synthétiques sont pris
en charge. `MCP_SHADOW_REPLICA` accepte le chemin absolu d’une
réplique. Par défaut, le miroir lit sur disque les fichiers du coffre live.
Le client reçoit d’abord la réponse habituelle. Un processus séparé rejoue
en lecture seule un échantillon des lectures de notes, du frontmatter, des
liens, des listes, des recherches globales, des Bases et des tâches Operon.
Ce processus peut lire l’application, la copie du coffre et le fichier de
suivi Sync s’il est configuré. Un lien symbolique ou une jonction dans un
dossier autorisé peut donner accès en lecture à des fichiers hors de ce dossier.
Vérifiez les liens du coffre ou de la réplique avant d’activer le miroir.

Les accès disque natifs de SQLite échappent aux contrôles de fichiers de Node.
Une garde chargée avant les services de lecture limite SQLite aux bases
`:memory:`, garde ses données temporaires en mémoire, filtre les instructions
SQL et désactive les sauvegardes sur disque et le chargement d’extensions.
Le démarrage refuse les préchargements Node inattendus ou un chargement
préalable de SQLite, puis vérifie l’export gardé avant les services de lecture.
L’autorisateur SQLite refuse `ATTACH`, `DETACH` et les PRAGMA hors liste blanche.
La garde active aussi le mode défensif et fixe à zéro la limite de bases
attachées quand le runtime les expose. Les deux sont actifs sous Node 24.17.

Les vues Bases,
filtres Operon et curseurs Desktop que la lecture locale ne sait pas rejouer
comptent comme des refus. Pour Operon, la comparaison porte sur l’ordre des
groupes de tri et sur les membres des groupes d’ex æquo complets. Une page
qui ne contient qu’un groupe tronqué est exclue du taux d’accord.

| Réglage | Valeur par défaut |
| --- | --- |
| `MCP_SHADOW_SAMPLE_RATE` | Probabilité de `0.05` par appel éligible |
| `MCP_SHADOW_QUEUE_SIZE` | `4` requêtes retenues, rejeu en cours compris |
| `MCP_SHADOW_BUDGET_MS` | `5000` ms par rejeu avec un processus déjà prêt |
| `MCP_SHADOW_COLD_BUDGET_MS` | `120000` ms pour le démarrage du processus et son premier scan |
| `MCP_SHADOW_MIN_INTERVAL_MS` | `15000` ms entre deux débuts de rejeu |

Un seul processus de rejeu travaille à la fois. À l’échéance, le serveur
journalise le dépassement, abandonne la comparaison et garde le processus
chaud. Il attend la fin d’un scan déjà engagé avant de reprendre. Les
dépassements successifs espacent les rejeux de façon exponentielle. Un autre
délai coupe un processus qui ne rend plus la main. L’index est rafraîchi au
plus une fois par minute, sauf demande explicite de l’outil. Les réponses volumineuses et
les échantillons au-delà de la capacité peuvent être écartés. Un index
volumineux peut demander un budget plus élevé au premier scan.

Exécuter `npm run shadow:parity -- pause` ou
`npm run shadow:parity -- resume` avec les mêmes réglages de coffre, de
réplique et de dossier de données que le backend pour agir à chaud.
`npm run shadow:parity -- report` affiche le taux d’accord par outil sur les
appels comparables, la fréquence des écarts et les bornes de retard Sync
p50, p95 et max. Le retard exige un `OBSIDIAN_SYNC_HEARTBEAT_FILE` lié à la
réplique. Sans cette preuve, le retard reste inconnu.

Le journal privé se trouve sous `optimike-obsidian-mcp/shadow-parity` dans les
données de l’application. Il conserve un fichier actif de 4 Mio et une
archive. Une clé aléatoire locale protège les empreintes des arguments et, par
défaut, de quatre chemins relatifs au maximum par écart. Le réglage
`MCP_SHADOW_PATHS=omit` omet les chemins et `MCP_SHADOW_PATHS=clear` les
conserve en clair. Les lignes d’accord ont une liste de chemins vide.
La synthèse distingue les outils comparés, jamais comparables et jamais
échantillonnés. Elle compte aussi les reprises de verrous après la mort
de leur propriétaire ou l’expiration d’un verrou sans propriétaire.
Le fichier `shadow.jsonl` et son archive `shadow.1.jsonl` se partagent si
toutes leurs lignes ont été produites avec des chemins hachés ou omis.
Gardez privé tout journal produit avec `MCP_SHADOW_PATHS=clear`, archive
comprise. Gardez également privés le dossier et sa clé `fingerprint.key`.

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
- la liste et le schéma des Bases sont disponibles localement. Les lignes d’une
  Base nécessitent Obsidian et le Bases Bridge. En headless, `bases_query` exige
  `property_only: true` pour [parcourir les propriétés des notes Markdown en cache](../OPERATIONS.fr.md#dépendances-requises).

## Écritures guarded

Seulement après validation du profil serveur en lecture seule :

1. Passer une copie ou un vault dédié en `OBSIDIAN_RUNTIME_MODE=headless-guarded`.
2. Garder `MCP_WRITE_MODE=guarded`.
3. Créer uniquement un nouveau brouillon sandbox.
4. Sceller les modifications suivantes avec les outils de patch gouvernés.
5. Confirmer que hash périmé et path traversal sont bloqués.

Avant un test d'écriture, créer un snapshot du vault dédié :

```bash
HEADLESS_SERVER_VAULT=/chemin/vers/vault-dedie-ou-copie npm run snapshot:vault
```

Le snapshot ne remplace pas une vraie sauvegarde, mais donne un rollback local rapide pour les tests serveur.

## Fonctions filesystem

Seulement après le palier `headless-guarded`, passer une copie ou un vault dédié en `OBSIDIAN_RUNTIME_MODE=headless-filesystem`.

1. Pour move/delete, exiger `expectedHash` ou `expectedMtime`.
2. Les outils filesystem Bases créent et configurent les fichiers `.base` YAML. Utilisez les patchs de lignes gouvernés pour modifier plusieurs notes sélectionnées par une table compatible. `bases_upsert_rows` reste un outil de compatibilité réservé au live.
3. Pour Canvas, limiter le contrat à la structure JSON Canvas : create, ajout de nœud texte, connexion de nœuds, validation.
4. Valider avec `npm run smoke:headless-filesystem`.

Voir [Modes runtime](../OPERATIONS.fr.md#modes-runtime) pour l’ordre des écritures
sur un même fichier, la détection des conflits et le risque de concurrence
avec d’autres processus.

Ne jamais utiliser cette phase pour modifier des notes de production existantes tant que le profil serveur n’a pas son propre rollback et monitoring.

## Écritures Markdown gouvernées

`headless-guarded` expose `obsidian_text_patch_*`, `obsidian_frontmatter_patch_*`,
`obsidian_note_create_*` et `obsidian_list_pending_operations` dans les profils
qui permettent d’écrire. `headless-filesystem` ajoute `obsidian_note_replace_*`
et `obsidian_operation_revert_*`. Les familles de notes reprennent les mêmes
appels plan, apply, status et recover qu’en live. La création utilise plan,
apply et status.
Les ajouts directs, la recherche avec remplacement et l’édition directe du
frontmatter et des tags sont réservés au mode live. En headless, utilisez les
patches gouvernés. L’édition directe du frontmatter par lot est retirée.

Le plan lie le coffre et le SHA-256 des octets lus sur disque, ou l’absence du
chemin pour une création. Apply réutilise la référence scellée et la clé
d’idempotence. L’autorité filesystem sérialise les processus qui partagent le
verrou local. Pour une note existante, elle synchronise le fichier temporaire
et échange son nom avec celui de la cible en un appel système. La voie Linux
utilise `renameat2(RENAME_EXCHANGE)` et la voie macOS `renamex_np(RENAME_SWAP)`
sur les volumes compatibles. Le chemin reste présent pendant l’échange.
Une création utilise un lien physique exclusif et préserve une cible existante.

Le plan vérifie l’échange atomique avec deux fichiers temporaires vides dans le
dossier cible et les retire avant de rendre la main. Si la plateforme ou le volume
ne permet pas l’échange atomique, le remplacement est refusé par défaut. Sous Windows, une lecture concurrente a observé une
absence pendant un appel `ReplaceFileW` réussi avec sauvegarde. Windows refuse
donc aussi le remplacement par défaut. Sur un coffre sans synchronisation
bidirectionnelle active, l’option `MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE=true`
autorise l’ancienne séquence de déplacement puis de publication exclusive.
**Ne pas utiliser cette option avec une synchronisation bidirectionnelle active.**
Cette séquence expose une absence. Sous Windows, elle réessaie les erreurs de
partage pendant environ trois secondes et revérifie le hash à chaque tentative.

Le contrôle final compare les octets déplacés au hash scellé et relit le fichier publié. Le reçu
identifie `headless-filesystem`. Si une édition externe a été déplacée et que la
cible contient encore le fichier temporaire inchangé, un second échange atomique
rétablit l’édition et clôt l’opération en `conflict`. Le journal conserve la
version préparée. Si une autre écriture intervient autour du second échange,
le journal garde les versions disponibles. Le motif
`headless_displaced_edit` signale un reçu `outcome_unknown` quand le fichier
préparé est encore en place ou quand le second échange a lui-même déplacé une
édition et que la cible rétablie est intacte. En mode `full`,
utilisez `obsidian_operation_revert_plan/apply` avec la référence du plan initial
pour rétablir l’édition déplacée octet pour octet. Le retour arrière lie le hash
observé. Si une édition plus récente est déjà dans la note, l’opération se clôt
en `conflict` et garde les versions au journal sans proposer de retour arrière. Un programme qui
garde l’ancien fichier ouvert peut encore l’écrire après son dernier contrôle.
Si le retour arrière remplace une autre édition concurrente, le statut et le
plan l’indiquent dans `replacesConcurrentEdit` avec son SHA-256 et son horodatage
d’observation. L’heure de modification du fichier est fournie lorsqu’elle est
disponible. Pour rétablir l’édition remplacée, passez le `planRef` du retour
arrière appliqué à `obsidian_operation_revert_plan`. Le nouveau plan vérifie
le hash de la version en place avant de la remplacer.
Une restauration confirmée clôt l’opération source en `conflict`. Son statut
renvoie `restoredByPlanRef` à la place de l’avis de restauration en attente.

Avec le profil `tasks`, si le backend partagé ne publie pas son mode
d’exécution, le proxy stdio masque les outils Operon réservés au live et signale
la mise à niveau dans le statut et sur stderr.

Placez le cache partagé hors du coffre. Le journal est créé à côté du cache
par défaut, d’après l’identité du coffre quel que soit le mode headless, ou
dans le répertoire d’état local si le cache est dans le coffre. Le verrou par
coffre est dans l’état local indépendamment du chemin du journal. Les processus
qui coopèrent partagent cet état. `MCP_HEADLESS_GOVERNED_JOURNAL_PATH` accepte
un chemin absolu hors du coffre. Protégez le journal comme les données du coffre.
Après 30 jours, le journal purge automatiquement les entrées clôturées et les
divergences résolues dont les fichiers témoins ont disparu. Si des fichiers
sont encore présents, le journal conserve le contenu d’origine jusqu’à ce
qu’un nettoyage manuel puisse les retirer. La purge automatique et le nettoyage
manuel conservent les entrées d’une ancienne identité du coffre et les omettent
de l’aperçu. Après un déplacement ou un renommage, le serveur ne peut pas
vérifier leurs témoins dans le coffre courant.
Si le verrou du chemin reste occupé pendant 15 secondes, apply renvoie le motif
réessayable `headless_vault_lock_busy`. Le statut indique `failed` et la tentative
n’a effectué aucune écriture. Une fois le verrou libéré, utilisez un nouveau
plan et une nouvelle clé d’idempotence.

Gardez les réglages `.obsidian` disponibles avec la liste des extensions
actives et les réglages de Frontmatter Date Manager. L’autorité lit les noms
de propriétés, le format local pris en charge (minute ou seconde) et les
règles d’exclusion dans l’ordre. Elle respecte les dossiers Templates et
Templater. La création prend l’heure de l’application pour une note neuve, ou la date
de naissance du fichier quand une note existante n’a pas encore ce champ.
Définissez `OPTIMIKE_VAULT_TIMEZONE` sur le fuseau IANA des appareils qui
éditent le coffre. Réglez le `TZ` du processus sur le même fuseau. Un fuseau
déclaré dans l’extension doit également correspondre. Si vous utilisez le lecteur
Operon headless, réglez `OPERON_TIMEZONE` sur la même valeur. `TZ` seul ne suffit
pas à valider la politique. L’autorité écrit les
dates YAML sans guillemets et respecte le périmètre de détection des changements,
l’exclusion de Canvas.md et le réglage Excalidraw. Une édition pendant l’intervalle
minimal est appliquée et conserve la date de modification précédente.
L’agent ne fournit aucune des valeurs gérées par l’extension. Des réglages
absents ou non pris en charge ferment la voie d’écriture.
Le compilateur headless valide le YAML local et préserve le BOM et les fins
de ligne. En live, Desktop fournit la sérialisation YAML et les types natifs.

Après une interruption, appelez status avec la référence d’origine. Il peut
clore une écriture jamais publiée ou nettoyer le lien temporaire après une
création. Une interruption pendant l’échange natif laisse un fichier complet
à la cible. Le démarrage réconcilie aussi son fichier temporaire journalisé avant
de servir les outils. Avec l’ancienne séquence activée, le démarrage et le premier statut
rétablissent un original absent depuis sa sauvegarde par un lien exclusif et
signalent un conflit. Une écriture déjà
préparée ne se rejoue pas. Pour annuler une écriture terminée, planifiez un
retour arrière en
indiquant le chemin et la référence d’origine, puis appliquez ce nouveau plan.
Le hash doit toujours correspondre au résultat de l’écriture d’origine.
Une note existante retrouve son contenu antérieur avec la politique de dates
en vigueur. Annuler une création rétablit l’absence du chemin et exige
`MCP_WRITE_MODE=full` ainsi qu’un journal sur le même système de fichiers.

### Lecture et édition des Bases

`bases_get_schema` lit les métadonnées et les définitions des formules. Sa
projection locale expose les filtres représentés par un objet YAML.
En headless, `bases_query` avec `property_only: true` lit les propriétés Markdown du cache et applique les filtres
de la requête par égalité, alternatives et `eq/ne/in/contains/gt/gte/lt/lte`,
avec tri et pagination demandés. Les champs de fichier disponibles sont le
chemin, le nom, les dates de création et modification et la taille.
Cette lecture indique `evaluate: false`. Elle n’évalue ni les filtres de la
Base ou de la vue, ni les formules, les colonnes calculées ou les règles d’affichage.

`bases_rows_patch_plan` vérifie les filtres de la Base et de la vue sur disque
pour 1 à 16 chemins Markdown explicites. Il accepte les tables sans limite
de lignes, `file.inFolder("Dossier")`, les comparaisons littérales `==` et `!=`
sur `file.path`, `file.basename` ou `file.ext`, et les combinaisons `and`, `or`
et `not` à un seul opérande. Les formules, propriétés frontmatter dans les
filtres, listes, dates, liens, tags et références contextuelles exigent Desktop
et renvoient `base_row_selection_requires_desktop`.
Les clés YAML inconnues, les fusions, les ancres et les alias sont refusés.
Le sélecteur évalue l’identité NFC des chemins et refuse tout littéral
non NFC, y compris dans `==`, `!=` et `not`. Un chemin de ligne accepte
le slash initial renvoyé par le cache pour désigner la racine du coffre.
Les fichiers et dossiers dont le nom commence par un point sont exclus
avant l’évaluation des filtres.
Les chemins affichés convertissent les espaces insécables en espaces
ordinaires. Les littéraux de filtre sont comparés tels qu’ils sont écrits.
Deux graphies avec la même identité après normalisation des accents et des
espaces renvoient `path_normalization_collision` au plan, à l’application,
à la reprise et au retour arrière.
L’oracle Obsidian 1.15.1 sur WSL ext4 confirme le résultat des cas capturés
pour `!=` et `not` avec un littéral NFC, la casse, `Projets` face à `Projets2`,
les formes de `file.ext` et les fusions `<<` ignorées par Desktop.
La capture confirme aussi l’égalité et l’inégalité sur une note décomposée
unique, et l’affichage d’une espace insécable comme espace ordinaire.
Sept cas réduits testent aussi les espaces insécables et les chemins cachés.
Les autres cas restent à vérifier sur Desktop.
[Détail des observations](base-row-patch-m5.md#evidence-and-local-gate)

Apply vérifie tous les hashes sous verrou avant la première écriture.
Chaque note est publiée et journalisée séparément. Après interruption,
status décrit chaque ligne et recover reprend le même plan après avoir
revérifié les notes restantes. Une divergence qui ne peut être résolue que
par l’opérateur clôt le lot. Le statut signale les lignes publiées et propose
un retour arrière quand les preuves de la ligne le permettent. `note.propriété`
désigne la clé `propriété`. Les clés virtuelles `file.*` et `formula.*` sont refusées.
Les dates suivent la politique du gestionnaire et le mode lecture seule refuse
les opérations d’écriture. Sous Windows, l’option documentée
`MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE` reste nécessaire au remplacement.

### Déplacement et corbeille gouvernés

En `headless-filesystem`, avec le cache filesystem et `MCP_WRITE_MODE=full`,
appeler `obsidian_note_move_plan` avec les chemins relatifs de départ et d’arrivée
et une clé d’idempotence. Il inspecte les liens Markdown indexés et les embeds
de pièces jointes. Il préserve la syntaxe et les libellés déjà présents, y
compris dans les scalaires YAML. Il ajuste les liens sortants de la note
déplacée si leur cible change, et refuse une opération qui détournerait un
lien résolu depuis une autre note. L’aperçu est plafonné. Au-delà de 100 notes
à réécrire ou de 100 sources de backlinks pour une suppression, le plan renvoie
`headless_backlink_limit`. La vérification de sécurité examine séparément
jusqu’à 1 000 notes candidates, y compris les liens vers le nom de destination.
Au-delà, elle renvoie `headless_backlink_inspection_limit`. Les plans utilisent
le même découpage que l’index des liens. Si une source incomplète peut affecter
les chemins du plan, l’outil renvoie `headless_link_coverage_incomplete`.
Un déplacement avec `alwaysUpdateLinks: false` reste possible. Le plan sonde la
création exclusive de liens physiques avant de sceller l’opération. Appliquer
avec la clé d’origine. Un plan périmé renvoie `headless_plan_stale`.

`app.json` pilote l’actualisation via `alwaysUpdateLinks` et la forme des chemins
via `newLinkFormat`. `useMarkdownLinks` concerne les liens générés. Le
déplacement conserve les wikilinks et liens Markdown dans leur syntaxe
d’origine.

Un déplacement peut réécrire un lien sous une clé YAML numérique en conservant
la graphie de la clé. Le plan refuse si un rétrolien est porté par un alias YAML ou si sa cible est décodée
depuis un échappement Unicode sans plage source directement vérifiable. Il
refuse aussi pour les propriétés de création et de modification protégées.
Ces plans renvoient `VALIDATION_ERROR` avec le code
`headless_backlink_rewrite_unsupported` et `details.linkSourcePath`, le chemin
relatif au coffre de la note qui porte le lien.
La capture Desktop réécrit l’alias, le lien échappé et la propriété de
création en sérialisant le frontmatter. Une valeur
telle que `"[[A]] [[A]]"` forme une seule référence non résolue et reste
inchangée. Voir les [réglages d’Obsidian](https://obsidian.md/help/settings#files-and-links).

Appeler `obsidian_note_delete_plan` pour examiner les liens entrants. S’il en
existe, soumettre un nouveau plan avec `acknowledgeBacklinks: true` après les
avoir examinés. L’application déplace le fichier dans un emplacement libre
sous `.trash` par défaut. Le MCP accepte aussi `trashFolder` ou `trashFolderPath`
comme chemin local de remplacement. Il refuse les valeurs explicites
`trashOption: "system"` et `trashOption: "none"`. Sans ce réglage, le MCP choisit
la corbeille du coffre pour fournir une destination restaurable sans accès à
la corbeille système. [Obsidian Desktop utilise par défaut la corbeille système](https://obsidian.md/help/manage-notes).

Les deux opérations actualisent les chemins touchés dans le cache et l’index.
Le reçu de vérification s’appuie sur une relecture. Les appels de statut
suivants rendent la preuve de fin d’opération avec `cache: "recorded"` et
`postflightSource: "recorded"`. Après une interruption,
appeler `*_status` puis `*_recover` avec la même référence et clé si
`recoveryAllowed` est vrai. Si une édition externe empêche la reprise,
`abandonAllowed` permet d’appeler `*_recover` avec `action: "abandon"`.
Le verrou est libéré pour une réparation manuelle. Le reçu conserve
`nextAction: "manual_repair"` et fournit dans `repairProofs` les chemins,
empreintes SHA-256 et éditions inverses. Les plages UTF-16 visent le fichier
réécrit, de la fin vers le début. Vérifier `afterSha256` avant de les appliquer.
Le journal privé conserve le texte d’avant dans `headless_file_operations.payload.rewrites`.
Sans effet publié, l’opération se règle en conflit et libère son verrou. La
reprise ou l’abandon supprime les fichiers de préparation encore accessibles.

La sonde des liens physiques utilise ses propres fichiers temporaires sur le
même système de fichiers et peut renvoyer `hard_links_unsupported`. Un seul
balayage tourne en arrière-plan au démarrage. La reprise vérifie la racine du
coffre et les dossiers sur les chemins du plan. Une ancienne sonde avec un seul
lien est conservée. Le statut liste ces chemins dans
`probeCleanup.orphanedLegacyProbes` pour examen manuel. Chaque remplacement est atomique. Les autres
processus ne partagent pas les verrous, et plusieurs remplacements peuvent
être visibles en cours d’opération. Ce parcours s’applique à un coffre copié
ou dédié. L’[ADR](adr/ADR-External-Reference-Integrity.md#vault-only-moves)
précise la distinction avec le déplacement de documents externes.

`operational` privilégie ces outils. Le profil `full` conserve également les
anciens outils directs dont le contrôle hash/mtime porte sur un seul fichier.

### Maintenance locale du journal

Lancez ces commandes depuis le dossier d’installation avec la même configuration
du coffre, du mode headless, du journal et de l’état local que le serveur.

```sh
node dist/headless-journal-maintenance.js --dry-run
node dist/headless-journal-maintenance.js --apply <planDigest>
```

Relisez l’aperçu avant de transmettre son empreinte. Il n’écrit aucune entrée
dans le journal ni dans le WAL. Si un processus écrit dans le journal ou s’est
arrêté brutalement, SQLite peut toucher à l’index `-shm`, qui ne stocke aucune
entrée. Les premières versions de Node 22 dépourvues de prise en charge des
URI SQLite peuvent aussi créer des fichiers auxiliaires vides pour un journal
fermé. Le nettoyage s’exécute sur demande. Il supprime les entrées clôturées et les
divergences résolues de plus de 30 jours ainsi que leurs
fichiers temporaires aux noms exacts quand le journal conserve les mêmes octets.
Dans le coffre, seuls sont concernés `.mcp-write-<UUID d’opération>.tmp`,
`.mcp-write-<UUID d’opération>.bak` et les sondes vides
`.mcp-exchange-<UUID de sonde>-a.tmp` ou `-b.tmp` de plus de 24 heures.
En dehors du coffre, la commande utilise le journal configuré et son dossier
`.removed`. Elle préserve les liens symboliques, les sondes récentes, les
fichiers sans preuve d’appartenance, les opérations planifiées, en cours ou
en attente de reprise et les entrées dont le verrou est occupé. Pour une opération
non validée, le fichier `.bak` et son entrée sont conservés tant que la note
courante ne correspond pas à l’empreinte avant ou après l’opération. Sous Windows,
les conflits de partage et les refus d’accès ont un motif commun. Sous Linux,
un refus d’accès sur une entrée est signalé par `file_access_denied`.
La commande ignore ces entrées et poursuit. Au démarrage, le serveur nettoie les
sondes vides abandonnées quand il peut prendre le même verrou de sonde.

Après une interruption ou si la liste a changé, relancez le dry-run. Le
journal conserve son entrée jusqu’à la suppression de tous ses fichiers
temporaires dont il détient une copie vérifiée.

## Décision go/no-go serveur

Go si `test:runtime`, `smoke:headless-server-profile`, une validation longue courte puis longue, et `npm pack --dry-run` sont verts. No-go si le vault serveur synchronise encore dans le même emplacement que le Desktop vivant, si le cache est dans le vault, ou si les écritures sont activées avant snapshot/rollback.
