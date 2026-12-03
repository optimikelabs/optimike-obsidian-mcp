# Guide d’exploitation Optimike Obsidian MCP

Version anglaise : [OPERATIONS.md](OPERATIONS.md)

![Modèle d’exploitation Optimike Obsidian MCP avec proxy client léger et backend partagé](docs/assets/readme/operations.fr.svg)

Ce guide explique comment le serveur tourne réellement, de quoi il dépend, comment Tasks et la recherche sémantique fonctionnent, et ce qui permet de garder une faible empreinte mémoire.

## Recherche classée et hybride

`obsidian_global_search` cherche par défaut une chaîne ou une expression
régulière et trie les résultats du plus récent au plus ancien. Avec
`mode: "ranked"`, BM25 classe le Markdown en cache par pertinence. Ce mode
ignore la casse et les accents, prend en compte les pluriels courants en
français et en anglais, et donne plus de poids aux titres, aux alias YAML et
aux intertitres. Les filtres de dossier et de date s'appliquent.

`hybrid: true` dans `smart_semantic_search` fusionne les rangs BM25, les
vecteurs de note et le meilleur vecteur de section par note. Chaque chemin
apparaît une fois avec les rangs et scores des `signals` et la
`best_section` disponible. Une note sans intertitre peut renvoyer tout son
corps Markdown comme section lexicale. Le serveur vérifie les signaux
sémantiques contre le cache du coffre. Si l'index ou l'encodeur est
indisponible, ou si aucun vecteur éligible n'est à jour, BM25 prend le relais
et `provenance` en donne la raison. Le mode hybride utilise les deux
granularités et prime sur `granularity`. Une section vérifiée peut contribuer
quand le vecteur de la note entière manque ou est périmé. Le serveur réutilise
les plages vérifiées tant que l'index sémantique et l'empreinte de la note en
cache correspondent. Il lit les extraits des seuls résultats renvoyés, dans le
texte qui porte cette empreinte.

`rrf_k` vaut 20 par défaut. `short_note_floor` réduit le poids du vecteur
de note sous le nombre de caractères de prose choisi. Le seuil vaut 0 par
défaut (désactivé), car les seuils positifs ont dégradé le classement sur
la réplique. Une section vérifiée garde son propre score. BM25 indexe aussi
le code et les liens.
Le seuil compte les libellés visibles des liens et exclut les blocs de code
délimités, le code en ligne et les destinations des liens.

Chaque classement fournit au moins 60 candidats à la fusion quand ils
sont disponibles. Au-delà de 20 résultats demandés, le budget croît avec
`top_k` jusqu'à 100 candidats par classement.

Le serveur prépare l'index BM25 en mémoire une fois le cache du coffre prêt.
Un appel précoce rejoint la construction déjà lancée. Le serveur laisse les
autres outils fonctionner entre les lots. Les recherches suivantes
reconstruisent les partitions dont les métadonnées des notes en cache ont
changé. Sur une réplique locale en lecture seule de 8 818 notes, la
construction à froid a pris 15,8 s sous charge, contre 21,7 s auparavant.
Après le passage du ramasse-miettes, le heap retenu a augmenté de 56 Mo,
contre 217 Mo. Les tableaux typés représentaient 25 Mo supplémentaires.
La mémoire résidente du processus a augmenté de 177 Mo pendant la mesure,
contre 260 Mo auparavant. Ces chiffres proviennent d'une seule réplique.

## Modèle runtime

Le runtime final repose sur deux couches :

1. `dist/stdio-proxy.js`
   - wrapper stdio léger pour Codex et les autres clients MCP
   - démarre ou réutilise le backend local
   - garde la partie client MCP peu coûteuse
2. `dist/index.js` en mode HTTP
   - backend local persistant
   - possède le store SQLite partagé
   - gère les refreshs, le mode dégradé et la santé runtime

C’est la raison principale pour laquelle le serveur consomme maintenant moins de mémoire dans Codex : l’état lourd du vault n’est plus reconstruit dans chaque process stdio enfant.

## Ce qui vit sur disque

Store partagé par défaut :

```text
<vault>/.obsidian/optimike-mcp/shared-cache.sqlite
```

Le store partagé contient :

- `file_cache` : contenu et métadonnées des notes
- `task_file_cache` : données Tasks parsées et réutilisées par `list_all_tasks` et `query_tasks`
- `semantic_manifest` : métadonnées sémantiques pour éviter des rescans `.smart-env` inutiles
- `semantic_vectors` : métadonnées côté vecteurs
- `semantic_section_manifest`, `semantic_sections`, `semantic_section_tags` : références des sections pour `granularity: sections` (note, clé de bloc, lignes, rang du vecteur, empreinte du contenu, tags de la note) ; aucun vecteur, ils sont relus dans `.smart-env/smart_blocks/<empreinte du modèle>`

Ce qui reste en RAM :

- uniquement le backend actif
- un cache chaud de contenu borné
- un petit état runtime pour le mode dégradé, la disponibilité sémantique et les refreshs récents

## Comment la mémoire reste basse

Le design final réduit la mémoire de quatre façons :

1. le `stdio` est devenu léger

   - Codex parle à `stdio-proxy.js`
   - le backend lourd est réutilisé au lieu d’être relancé

2. le contenu des notes est persisté

   - le serveur ne garde plus tout le vault chaud en mémoire
   - le contenu est lu depuis SQLite d’abord, puis depuis le disque ou REST seulement si nécessaire

3. Tasks réutilise la même couche persistée

   - le parsing Tasks relit le contenu partagé des notes
   - le serveur évite un second chemin de scan brutal pour un autre MCP Tasks

4. les refreshs sémantiques sont incrémentaux
   - les métadonnées sémantiques sont persistées
   - les refreshs à chaud consultent SQLite avant de reparcourir tout `.smart-env`

Variables de réglage utiles :

- `OBSIDIAN_RUNTIME_MODE=live|hybrid|headless-readonly|headless-guarded|headless-filesystem`
- `OBSIDIAN_CONTENT_HOT_CACHE_LIMIT`
- `OBSIDIAN_SHARED_CACHE_DB_PATH`
- `OBSIDIAN_CACHE_SOURCE=auto|filesystem|rest`
- `OBSIDIAN_CACHE_CONCURRENCY`
- `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`
- `MCP_WRITE_MODE=readonly|guarded|full`
- `MCP_GUARDED_MAX_WRITE_CHARS`
- `MCP_GUARDED_MAX_BATCH_OPERATIONS`
- `MCP_VAULT_INSTRUCTIONS=off|advise|enforce`, `MCP_VAULT_INSTRUCTIONS_MIN`, `MCP_VAULT_INSTRUCTIONS_FILES` ([instructions d’agent du coffre](docs/vault-instructions.fr.md))
- `OBSIDIAN_STARTUP_BLOCKING=false` pour un démarrage non bloquant plus confortable

Le comportement d’écriture par défaut est `MCP_WRITE_MODE=full`. Les hôtes qui veulent une posture publique plus stricte peuvent définir explicitement `MCP_WRITE_MODE=guarded` ou `MCP_WRITE_MODE=readonly` ; l’agent n’a pas à choisir un mode à chaque écriture.

Pour valider sur un vrai coffre, garder `OBSIDIAN_SHARED_CACHE_DB_PATH` hors du coffre synchronisé. Cela permet de tester readonly, hybrid et les flows guarded en sandbox sans ajouter de base SQLite de validation dans le vault.

## Politique d’exclusion du vault

Le serveur embarque une politique d’exclusion pour les scans runtime filesystem. Elle évite d’indexer le bruit opérationnel et les artefacts de validation :

- Fichiers et dossiers dont le nom commence par un point, à toute profondeur, dont `.obsidian`, `.trash`, `.git` et `.tmp`
- `tmp` et `node_modules`
- dossiers de screenshots, dossiers build/cache, fichiers SQLite/DB et fichiers log

En mode headless, les listes, recherches et lectures de notes par chemin omettent les fichiers Markdown cachés. Au démarrage, le cache partagé retire les entrées déjà indexées que la politique en vigueur exclut. Ce comportement suit la visibilité par défaut de [l’API Vault d’Obsidian](https://docs.obsidian.md/Plugins/Vault).

Ajouter des règles locales avec `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`, au format gitignore séparé par virgules ou retours ligne. Une règle `!` peut inclure explicitement un chemin caché, par exemple `!.private/Shared.md`. Depuis un checkout neuf, compiler le serveur avant de lancer la vérification des exclusions.

```bash
OBSIDIAN_VAULT_EXCLUDE_PATTERNS="tmp/**,**/tmp/**,Efforts/Archives/**"
npm run check:vault-exclusions -- --vault=/chemin/vers/vault
```

Cette politique protège le cache Optimike, la recherche, Tasks et le fallback local Bases. En headless, le scan des liens peut lire les noms des fichiers visibles exclus pour résoudre les références. Leur contenu reste hors du cache. La politique n’empêche pas Obsidian Headless/Sync de télécharger les fichiers. Pour un serveur durable, commencer par un vault copié en pull-only, puis nettoyer le contenu côté Sync ou utiliser un profil/vault serveur spécifique avant toute validation d’écriture guarded.

## Modes runtime

- `live` : mode complet par défaut. Requiert Obsidian Desktop + Local REST API + `OBSIDIAN_API_KEY`.
- `hybrid` : Local REST API optionnelle et non bloquante. Si l’API est configurée, les tools live sont exposées ; sinon `OBSIDIAN_VAULT` est requis et la surface cache/filesystem reste disponible.
- `headless-readonly` : requiert `OBSIDIAN_VAULT`; ne requiert ni Obsidian Desktop, ni Local REST API, ni `OBSIDIAN_API_KEY`; expose lecture, liste, recherche, Tasks, sémantique, runtime et fallback local Bases en lecture seule. Avec le cache partagé actif, il inclut `obsidian_get_frontmatter` et `obsidian_note_links`. L’index des liens réside dans le cache SQLite partagé et se met à jour avec le scan Markdown.
- `headless-guarded` ajoute les patches gouvernés du texte et du frontmatter, la création durable et le cockpit à la surface de lecture headless. L’édition d’une note existante exige par défaut l’échange atomique natif. La gestion gouvernée des dates exige `OPTIMIKE_VAULT_TIMEZONE`. Voir le [profil serveur headless](docs/headless-server-profile.fr.md).
- `headless-filesystem` ajoute le remplacement complet gouverné, le retour arrière, le déplacement, l’archivage et la suppression avec `expectedHash` ou `expectedMtime`, ainsi que les écritures Bases et Canvas minimales. Avec le cache partagé en mode full, il expose aussi le cycle gouverné de déplacement et de corbeille.

Le [profil serveur headless](docs/headless-server-profile.fr.md#écritures-markdown-gouvernées)
décrit le journal gouverné, la politique des dates et les verrous entre processus.
Le service d’écriture directe commun à `headless-guarded` et `headless-filesystem`
exécute successivement les mutations du même fichier résolu dans un même
processus serveur. Une mise à jour qui modifie le contenu invalide le précédent
`expectedHash`. Lors d’ajouts concurrents en fin de fichier, le service conserve
le texte de chaque appel, même sans précondition. Avant de remplacer le fichier,
le service revérifie le hash du contenu lu ou l’absence de la cible pour une
création. Les outils Canvas transmettent le hash du Canvas qu’ils ont lu,
même quand l’appel ne fournit pas `expectedHash`. La création d’un Canvas ou
d’une Base avec `overwrite=false` exige que la cible soit absente.
En cas d’écart, il renvoie `CONFLICT` et supprime le fichier temporaire. Un autre
processus peut encore modifier la cible entre le dernier contrôle et le
renommage, ce qui exige de coordonner séparément les écritures indépendantes.

Règle opérationnelle : les modes headless signifient Optimike MCP au-dessus d’un vault Markdown synchronisé. Ils ne chargent pas les plugins communautaires Obsidian et ne fournissent pas active file, command palette ou Bases Bridge sans Desktop.

Smokes runtime :

```bash
npm run test:runtime
npm run smoke:headless-readonly
npm run smoke:hybrid-unavailable
npm run smoke:hybrid-api-available
npm run smoke:headless-guarded
npm run smoke:headless-filesystem
npm run smoke:headless-status
npm run check:vault-exclusions -- --vault=/chemin/vers/vault
npm run test:headless-long-run
npm run snapshot:vault
npm pack --dry-run
```

`npm run test:runtime` est la gate locale durable pour cette famille runtime. Elle lance `npm run build`, les smokes de mode et le smoke HTTP health/status sur des vaults temporaires. Les smokes headless vérifient aussi qu’un contenu exclu sous `tmp/**` n’est pas indexé.

`npm run test:http-headless-multiclient` est la gate HTTP multi-client sur un coffre
jetable en lecture seule. Le runbook terrain et la frontière exacte avec
Desktop/plugins sont documentés dans
[Pilote Linux headless multi-client](docs/headless-multiclient-pilot.fr.md).

Le comparatif détaillé par mode vit dans [Matrice des capacités runtime](docs/runtime-capability-matrix.fr.md).
Le runbook serveur dédié vit dans [Profil serveur headless](docs/headless-server-profile.fr.md).
Le routage agent vit dans [Guide de routage MCP](docs/mcp-routing-guide.fr.md).

Utiliser `obsidian_validate_format` avant d'écrire du contenu Markdown, `.base` ou `.canvas` généré. Il valide la syntaxe/forme locale ; le rendu Desktop, le comportement plugin et la sémantique exacte de l'UI Bases nécessitent toujours Obsidian Desktop.

## Dépendances requises

Le serveur final peut exposer des capacités différentes selon les plugins Obsidian et services locaux disponibles.

### Dépendance Obsidian de base

- accès au vault via `OBSIDIAN_VAULT`

### Plugins Obsidian

- Local REST API

  - utilisé pour la majorité des opérations live sur les notes
  - configuré via `OBSIDIAN_BASE_URL` et `OBSIDIAN_API_KEY`

- Bases Bridge (REST)

  - requis pour les écritures `.base` live et le comportement complet des requêtes via bridge
  - expose les endpoints Bases consommés par ce MCP

- Optimike Atomic Write Bridge (inclus)

  - requis pour les écritures gouvernées de note, la création de notes, de Bases et de Canvas, le déplacement natif, la suppression, le Frontmatter et le Canvas
  - le MCP 3.19.x livre la version 0.9.2 (0.9.0 ou plus récente est exigée pour créer des Bases et des Canvas) ; les déployer et les restaurer ensemble
  - la version 0.9.2 ou plus récente est exigée pour dater une note sans date avant un plan : un Bridge plus ancien ne peut pas prouver la date de création écrite par FDM, le plan est donc refusé avant toute modification avec `date_preparation_bridge_upgrade_required` (la note n'est pas verrouillée ; mettre à jour le Bridge, puis relancer le plan)
  - la version 0.10.0 ou plus récente permet à `obsidian_validate_format` de vérifier le Markdown dans le coffre ouvert ; avec un Bridge plus ancien, ou si Obsidian ne répond pas en 5 secondes, l'outil garde ses vérifications statiques et renvoie `vaultCheck.status: not_checked` (voir [Validation de format](docs/mcp-routing-guide.fr.md#validation-de-format))

- Optimike Operon Bridge (inclus)

  - requis pour les outils Operon ; voir le [contrat MCP Operon](docs/operon-mcp-contract.fr.md)

- Fallback local Bases

  - disponible en modes headless pour `bases_list`, `bases_get_schema` et `bases_query`
  - les lignes d’une Base nécessitent Obsidian et le Bases Bridge, même pour
    une Base sans filtre et quelle que soit la valeur de `evaluate`. Sans l’API
    REST d’Obsidian, `bases_query` renvoie `SERVICE_UNAVAILABLE` sauf avec
    `property_only: true`
  - `property_only: true` parcourt les propriétés Markdown en cache
    indépendamment de la Base et de ses vues. Le fichier Base doit exister
  - le parcours renvoie `source: "local-fallback"`, `mode: "property-scan"`,
    `evaluate: false` et `limitations`. Ses lignes et son total décrivent le
    parcours Markdown, avec le filtre de propriétés, le tri et la pagination de la requête.
    Les fichiers non Markdown sont exclus
  - les filtres du parcours prennent en charge l’égalité directe, les tableaux,
    `eq`, `ne`, `contains`, `in`, `gt`, `gte`, `lt` et `lte`. Filtres
    et tris acceptent les clés de frontmatter sans préfixe et `file.path`,
    `file.name`, `file.ctime`, `file.mtime` et `file.size`. Combiner les
    conditions avec `{"and":[...]}`, `{"or":[...]}` ou `{"not":...}`.
    Chaque groupe a une seule clé logique. Une feuille peut être une table de
    propriétés locale, une comparaison comme `type == "project"` ou une
    propriété évaluée comme booléen, par exemple `active`. Une feuille textuelle
    est limitée à 1 024 caractères. Les dates et horodatages gardent leur texte YAML.
    Les filtres utilisent des chemins `file.path` relatifs au coffre. L’égalité
    et l’appartenance acceptent aussi un slash initial. Les formes inconnues,
    objets opérateurs vides et tableaux d’objets opérateurs renvoient
    `VALIDATION_ERROR`. Les références à des formules dans les filtres et tris
    sont refusées même avec `property_only: true`

- Smart Connections
  - requis pour la recherche sémantique
  - les artefacts attendus vivent sous :

```text
<vault>/.smart-env
```

- plugin Obsidian Tasks
  - requis pour un comportement Tasks canonique
  - fichier de config attendu :

```text
<vault>/.obsidian/plugins/obsidian-tasks-plugin/data.json
```

## Mise à niveau et rollback du bundle des Bridges

Optimike MCP `3.6.0` publie un bundle exact-SHA unique pour les Bridges Operon,
Atomic Write et Bases. Vérifier `SHA256SUMS`, extraire le zip hors du coffre,
fermer Obsidian puis utiliser le wrapper PowerShell inclus. L’installateur
valide toute l’allowlist avant mutation, stage sur le volume du coffre,
sauvegarde le code géré hors du coffre et n’écrase jamais `data.json`, les
grants, write gates ou fichiers plugin inconnus.

Après redémarrage, utiliser `obsidian_runtime_status` pour vérifier la
disponibilité et les versions des Bridges. Sa projection d’autorisation séparée
reste l’autorité. Pour revenir en arrière, fermer Obsidian et utiliser le
`backupPath` du reçu d’installation ; le rollback refuse tout fichier géré
modifié depuis l’installation.

Les commandes complètes, états d’échec et gates de release vivent dans
[Bundle des Bridges, mise à niveau et rollback](docs/bridge-packaging.fr.md).

Mettre à niveau ensemble le MCP et le bundle des Bridges de la même release. Le
MCP 3.23.x livre Atomic Write Bridge 0.10.0, Operon Bridge 0.9.9 et Bases Bridge
1.3.0. Avant de basculer ou de restaurer la paire, vider les opérations en
attente et les fences de préparation des dates
([Clore les opérations incertaines](#clore-les-opérations-incertaines)).

## Remplacement atomique gouverné d’une note

Les outils live `obsidian_note_replace_*` exposent l’adaptateur atomique 2.5
sans créer un second moteur de transaction. Un seul journal process-wide est
partagé par stdio et toutes les sessions HTTP MCP. Son chemin par défaut reste
local à la machine ; `MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH` doit être absolu
et rester hors du coffre, des dépôts, dossiers synchronisés et diagnostics
publics.
Le nom de fichier par défaut est séparé par une empreinte non secrète du mode
runtime, de l’URL REST et du chemin de coffre configurés. Définir l’identité
logique stable optionnelle `MCP_OBSIDIAN_NOTE_REPLACE_PROFILE_ID` lorsque la
topologie de déploiement exige un profil backend explicite.
Les plans `applying` utilisent un bail durable avec heartbeat de l'instance
runtime. La valeur par défaut
`MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS=30000` retarde le recovery après
crash de 30 secondes au maximum afin qu'un PID réutilisé ou un heartbeat
brièvement retardé n'autorise pas un recovery concurrent. Ne la réduire que
pour un runtime contrôlé offrant des garanties de latence plus strictes.

Séquence client :

1. Lire la note avec `obsidian_read_note` et conserver son `sha256`.
2. Appeler `obsidian_note_replace_plan` avec `path`, `nextContent`, `idempotencyKey` et l’empreinte lue dans `expectedBeforeSha256`.
3. Appeler `obsidian_note_replace_apply(planRef, idempotencyKey)`.
4. Après un timeout ou une réponse perdue, appeler `obsidian_note_replace_status`.
5. Appeler `obsidian_note_replace_recover` uniquement si le reçu autorise la
   récupération du plan exact.

Le `planRef` est opaque. Apply et recover n’acceptent jamais une nouvelle cible,
un nouveau contenu ou un nouveau hash. Recover réconcilie ou reprend le même
plan scellé ; ce n’est pas un undo. La politique MCP courante, le frontmatter
protégé et le write gate désactivé par défaut de l’Atomic Write Bridge restent
actifs au planning et avant chaque effet possible.

Avant merge ou release, activer l’Atomic Write Bridge uniquement dans un coffre
Desktop jetable, créer une note canary `.md` existante et dédiée, désactiver les
plugins qui modifient automatiquement le frontmatter de modification, puis
exécuter dans PowerShell :

```powershell
$env:OBSIDIAN_ATOMIC_NOTE_CANARY_PATH="Canary/Atomic Note.md"
$env:OBSIDIAN_ATOMIC_NOTE_CANARY_CONFIRM="I_UNDERSTAND_THIS_NOTE_WILL_BE_TEMPORARILY_REPLACED"
$env:OBSIDIAN_API_KEY="<cle-local-rest-api>"
$env:MCP_WRITE_MODE="guarded"
npm run smoke:atomic-note-mcp-live
```

Le canary sauvegarde le contenu initial avant sa première mutation, prouve les
quatre outils MCP, le refus d’un CAS Bridge périmé, l’apply nominal, le replay,
status, un conflit déterministe et la restauration. Un succès écrit la preuve
JSON expurgée directement sous la racine temporaire du système, affiche son
`evidenceFile` exact, puis supprime le dossier privé qui contenait journal, logs
et sauvegarde. Un échec géré avant mutation supprime aussi ce dossier après
avoir vérifié que la note est inchangée. Une interruption brutale ou une
restauration non vérifiée conserve le dossier privé au chemin de récupération
affiché au démarrage ; ne restaurer qu’à partir des métadonnées explicites de sa
sauvegarde. Ne jamais viser une note utilisateur ordinaire. Le canary à
restauration octet pour octet refuse avant mutation si le Bridge annonce une
intégration de modification automatique active. La réactiver ensuite et lancer
le canary de settlement dédié ci-dessous : ces deux gates prouvent volontairement
deux contrats distincts.

Atomic Write Bridge `0.3.0` ou ultérieur expose les propriétés actives de création,
modification et dernière vue prises en charge. Le MCP dérive leur protection
structurelle sans doublon dans `MCP_PROTECTED_FRONTMATTER_KEYS`, qui reste
additif pour les champs personnalisés. La gate live utilise volontairement une
clé statique sentinelle afin de prouver la propriété dérivée du Bridge. Elle ne
passe que si le reçu est `committed`, conserve le hash de la cible scellée et le
hash réellement observé après settlement, et si une dérive supplémentaire du
corps ou du frontmatter reste `outcome_unknown`.
Ce canary à réponse perdue vérifie donc le contrat dérivé, pas une allowlist
d’environnement dupliquée.

Le dépôt fournit cette gate live discriminante pour les plugins pris en charge :

```powershell
$env:OBSIDIAN_MODIFIED_TIME_CANARY_PATH = "Canary/modified-time-settlement.md"
$env:OBSIDIAN_MODIFIED_TIME_CANARY_CONFIRM = "I_UNDERSTAND_THIS_DISPOSABLE_NOTE_WILL_BE_MUTATED_AND_RESTORED"
$env:OBSIDIAN_MODIFIED_TIME_CANARY_VAULT = "operon-bridge-pilot-vault"
$env:OBSIDIAN_MODIFIED_TIME_CANARY_PLUGIN_ID = "frontmatter-date-manager"
$env:OBSIDIAN_MODIFIED_TIME_CANARY_PROPERTY = "modification"
$env:OBSIDIAN_API_KEY = "<cle-local-rest-api>"
$env:MCP_WRITE_MODE = "guarded"
npm run smoke:modified-time-settlement-live
```

Le cas positif par défaut conserve la réponse CAS réussie et prouve que le MCP
attend la vraie écriture du plugin avant de retourner `committed`. Le cas
négatif perd volontairement la réponse CAS réussie et la première relecture de
réconciliation, puis prouve que le même comportement accompagné d’une dérive du
corps reste `outcome_unknown`. Avant chaque mutation, le script attend le
prochain tick que le format configuré, à la minute ou à la seconde, peut
réellement représenter, puis franchit la marge de fraîcheur du plugin supporté.
Il ne désactive le plugin de date que pour la restauration exacte, rétablit son
état activé, écrit une preuve JSON expurgée sous la racine temporaire du système
et ne conserve les éléments privés de récupération que si la restauration
exacte ne peut pas être vérifiée.

La fixture d’opération déterministe reproduit ce chemin à réponse normale. Elle
prouve aussi les noms personnalisés de création/modification/dernière vue, le
refus d’une création absente et la revalidation des réglages au moment de
l’apply. Elle prouve aussi que chaque rôle de date actif dont le nom configuré
n’est pas source-stable est exposé comme configuration non supportée et refusé
avant CAS, y compris si ce réglage apparaît entre plan et apply.

`Ctrl-C` et `SIGTERM` exécutent cette même restauration protégée avant la sortie
du processus. Les mainteneurs peuvent prouver ce chemin d’interruption de façon
déterministe avec
`OBSIDIAN_MODIFIED_TIME_CANARY_SELF_SIGNAL=SIGTERM_DURING_POSITIVE_APPLY` : le
signal est injecté après l’acceptation du CAS par le Bridge mais avant la fin de
l’apply MCP. Le code de sortie attendu est `143`, tandis que le hash de la note
et l’état activé du plugin doivent tous deux être identiques à leurs valeurs
initiales.

## Frontmatter gouvernée P1

P1 accepte des intentions top-level `set`/`delete` bornées et les compile sans
resérialiser globalement le YAML. Tous les bytes hors cible restent identiques.
La séquence sûre est `obsidian_frontmatter_patch_plan → apply → status →
recover` ; après une réponse incertaine, appeler d’abord status. Le reçu P1
projette le même child plan et le même journal P0.

Gates déterministes :

```bash
npm run test:governed-frontmatter
```

Canary live sur une note explicitement jetable :

```powershell
$env:OBSIDIAN_FRONTMATTER_CANARY_PATH = "Canary/Frontmatter P1.md"
$env:OBSIDIAN_FRONTMATTER_CANARY_CONFIRM = "I_UNDERSTAND_THIS_NOTE_WILL_BE_TEMPORARILY_PATCHED"
$env:OBSIDIAN_API_KEY = "<cle-local-rest-api>"
$env:MCP_WRITE_MODE = "guarded"
npm run smoke:governed-frontmatter-live
```

Le script annonce un dossier temporaire système de récupération, écrit un
backup privé avant mutation, prouve add/set/delete, replay/status/conflit périmé
et la restauration exacte du SHA, puis ne supprime le dossier privé qu’après
vérification de la restauration.

Si un plugin de date pris en charge fait avancer la propriété de modification
protégée après l’écriture enfant P1, le même settlement borné P0 s’applique. La
gate live P1 doit toujours prouver que le cas timestamp seul commit et que toute
seconde dérive YAML ou du corps ne le fait pas.

## Formules Base gouvernées P2

P2 expose `bases_formula_patch_plan → apply → status → recover` pour les
formules top-level nommées d’un seul `.base` existant. Tous les bytes hors des
plages autorisées restent identiques et l’effet passe par Bases Bridge Atomic
V1. Dans les réglages du Bridge, activer **Autoriser le CAS atomique des
Bases** pour le pilote et laisser la compatibilité legacy désactivée afin que
`bases_upsert_config` ne contourne pas le chemin gouverné.

Les plans de formules et de configuration sont vérifiés par le moteur Bases
d’Obsidian avant scellement quand le Bases Bridge expose sa route moteur et
qu’Obsidian tourne. Un plan qui casse une formule est refusé avec le message du
moteur ; si le moteur est indisponible, le plan continue avec
`engineCheck.status: "unverified"` et sa raison. Voir
[Vérification par le moteur d’Obsidian](docs/governed-base-formula-p2.fr.md#vérification-par-le-moteur-dobsidian).
Les outils en lecture seule `bases_check` (une Base ou toutes, 100 au plus) et
`bases_functions` (registre de l’Obsidian installé) utilisent la même route ;
ils ne sont enregistrés qu’en modes live et hybrid-live.

Gates déterministes :

```bash
npm run test:governed-base
```

Le canary de release doit utiliser le coffre pilote Operon Bridge et une copie
jetable exacte de `PROJETS.base`. Ne jamais viser la Base canonique. Conserver
le dossier temporaire système de récupération jusqu’à preuve du conflit de
plan périmé, de la restauration exacte du backup et de l’égalité finale du SHA.

## Canvas gouverné P3

P3 expose `obsidian_canvas_patch_plan → apply → status → recover` pour des
intentions bornées sur les nœuds et edges d'un `.canvas` existant. Il préserve
les valeurs JSON inconnues, valide le graphe avant/après et applique via le gate
CAS Canvas séparé d'Atomic Write Bridge 0.4.0. Activer **Autoriser les écritures
Canvas atomiques** uniquement dans le coffre pilote jetable ; le gate Markdown
reste indépendant.

Gates déterministes :

```bash
npm run test:governed-canvas
```

Le canary live de release doit viser un Canvas jetable dans le coffre pilote
Operon Bridge, conserver son backup privé temporaire système après interruption
et ne le supprimer qu'après restauration exacte du SHA-256. Voir
[le contrat P3](docs/governed-canvas-p3.fr.md).

Le lancer depuis le commit candidat exact après avoir activé **Autoriser les
écritures Canvas atomiques** dans ce coffre pilote. Le script prouve le rejet
d'un graphe invalide, le recovery après interruption avant envoi, la
réconciliation après perte de réponse post-écriture, le conflit d'un plan
périmé et la restauration exacte. Il affiche le chemin du JSON de preuve dans
le dossier temporaire de l'OS ; une exécution interrompue conserve et affiche
son dossier privé de récupération.

```powershell
$env:OBSIDIAN_CANVAS_CANARY_PATH = "Canary/Governed Canvas P3.canvas"
$env:OBSIDIAN_CANVAS_CANARY_CONFIRM = "I_UNDERSTAND_THIS_DISPOSABLE_CANVAS_WILL_BE_MUTATED_AND_RESTORED"
$env:OBSIDIAN_API_KEY = "<clé API Local REST du coffre pilote>"
$env:OBSIDIAN_BASE_URL = "http://127.0.0.1:27123"
$env:MCP_WRITE_MODE = "guarded"
npm run smoke:governed-canvas-live
```

## Tasks : comment ça marche maintenant

Tasks n’est plus un MCP séparé requis pour Codex.

Le MCP principal expose maintenant :

- `list_all_tasks`
- `query_tasks`

Chemin d’exécution :

1. le contenu des notes est synchronisé dans `file_cache`
2. le parsing Tasks réutilise ce contenu
3. les tâches parsées sont écrites dans `task_file_cache`
4. les requêtes Tasks réutilisent cette couche persistée au lieu de rescanner tout le vault sur le chemin chaud

Résultat :

- une seule entrée MCP dans Codex
- un seul backend local
- un seul modèle de données persisté

Le repo legacy `optimike-obsidian-tasks-mcp` peut encore exister, mais Codex n’en a plus besoin quand ce serveur principal est utilisé.

## Recherche sémantique : ce qui est persisté et ce qui ne l’est pas

La recherche sémantique est plus rapide et plus stable qu’avant, mais une dépendance reste toujours vivante au moment de la requête.

Persisté :

- manifest sémantique
- métadonnées vecteurs
- dimension dominante et état de cache associé
- snapshot sémantique en mémoire pendant `SMART_ENV_CACHE_TTL_MS`
- normes de vecteurs pour accélérer les classements répétés

Toujours vivant au moment de la requête :

- le provider d’embedding pour la requête

Exemples :

- si ton vault sémantique repose sur Ollama, Ollama doit toujours être joignable pour exécuter une requête sémantique
- si Ollama tombe, le MCP renvoie maintenant une erreur propre au lieu de sembler bloqué
- si ton vault utilise le modèle intégré de Smart Connections, le paquet optionnel `@huggingface/transformers` doit être installé à côté du MCP (`npm install @huggingface/transformers`) ; le modèle (environ 66 Mo pour BGE Micro) est téléchargé une fois depuis Hugging Face, puis tourne en local sur le CPU

Au démarrage, le backend préchauffe la recherche sémantique en chargeant le snapshot et en envoyant une petite requête d’embedding au provider configuré. Avec le modèle intégré, c’est ce préchauffage en arrière-plan qui télécharge et charge le modèle la première fois : la première requête d’un agent ne l’attend pas. Désactivation possible avec `SEMANTIC_SEARCH_PREWARM=false` ; texte de warmup surchargeable avec `SEMANTIC_SEARCH_PREWARM_TEXT`.

Le [producteur d’index sémantique autonome](docs/semantic-index-producer.fr.md)
prépare des générations Smart Environment v3 hors du coffre, sans Obsidian Desktop.

Les [générations externes](docs/semantic-vector-cache-encoding.md#external-smart-env-v3-generations)
utilisent le pointeur et l’identifiant de génération pour actualiser le cache.
Un chargement à froid vérifie les deux fichiers de vecteurs, y compris lors
d’une recherche de notes seules ou du préchauffage.
Utiliser un seul mode sémantique par cache SQLite partagé. Attribuer des
valeurs `OBSIDIAN_SHARED_CACHE_DB_PATH` distinctes aux backends qui utilisent
le pointeur externe et `SMART_ENV_DIR`. Leurs snapshots se remplacent dans une
base commune, ce qui provoque des lectures à froid répétées.

### Recherche par sections

Le chargement décrit ici s’applique à `SMART_ENV_DIR`.

`granularity: sections` ou `both` charge les vecteurs de sections à la première requête de ce type, jamais au préchauffage : un runtime qui ne cherche que des notes garde son empreinte mémoire précédente. Les vecteurs de sections restent en mémoire dans un seul tableau float32 pendant toute la vie du processus. Le premier chargement à froid lit une seule fois les enregistrements sources de Smart Connections pour les notes et les sections ; ensuite, les références des sections viennent du store partagé et seuls les vecteurs sont relus dans `smart_blocks/<empreinte du modèle>`. Le cache des sections se rafraîchit quand les enregistrements sources, le modèle actif ou ce fichier de vecteurs de blocs (date de modification ou taille) changent, avec le même TTL que les notes. Chaque résultat de section lit sa note pour vérifier ses lignes, même sans `with_snippets`. La recherche d’une section déplacée est bornée par requête (200 000 lignes hachées) ; au-delà, les sections déplacées restantes indiquent `lines_verified: false` (une section encore à ses lignes indexées reste vérifiée). La recherche ne va jamais au-delà de la fin de la note.

Mesure locale du 16 novembre 2026 (pas un engagement de service) : un coffre de 6 889 notes avec 44 924 vecteurs de sections de 640 dimensions. Premier chargement à froid des notes et des sections : 7,7 à 8,2 s (notes seules : 5,5 s). Chargement depuis le store partagé dans un nouveau processus : 0,45 à 0,56 s pour les sections, après 0,7 à 0,9 s pour les notes. Classement des sections : 50 à 85 ms par requête, en plus de l’embedding de la requête. Les sections ajoutent environ 123 Mo de mémoire résidente (110 Mo de vecteurs, 13 à 15 Mo de références).

## Services Sync et index sémantique headless

Planifiez une passe Sync à instance unique et gardez le producteur d’index au
premier plan sous son superviseur. Les deux services et le lecteur MCP
utilisent le même coffre. Placez le reçu, l’index et le cache SQLite partagé
hors du coffre. Réglez séparément `OBSIDIAN_CACHE_REFRESH_INTERVAL_MIN` si
les lectures de notes doivent refléter les changements plus vite.

Sous Linux, utilisez les [unités et le timer systemd utilisateur](OPERATIONS.md#systemd-user-units).
Renseignez votre fichier d’environnement avec les chemins absolus vers les
scripts installés, le point d’entrée JS du CLI Obsidian, le coffre et les
répertoires d’état, ainsi que les paramètres de l’encodeur. Exécutez
`ob sync-setup` sous le compte de service avant d’activer le timer.
Le producteur redémarre en cas d’échec. Un arrêt normal annule l’encodage en
cours. Placez l’index sur un système de fichiers local à la machine.

Sous Windows, créez deux tâches dans le Planificateur de tâches. Utilisez le
chemin absolu de `node.exe` comme programme. Dans les arguments, reprenez le
chemin absolu du script installé et les options des exemples systemd, en
plaçant chaque chemin entre guillemets. Utilisez le compte qui possède le cache
dédié et a configuré Obsidian Headless. Pour Sync, déclenchez toutes les
minutes. Pour le producteur, déclenchez au démarrage, réessayez en cas d’échec
et désactivez la durée maximale d’exécution. Sélectionnez **Ne pas démarrer une
nouvelle instance** pour les deux tâches. En premier plan, Ctrl+C annule
l’encodage. Après un arrêt forcé, prévoyez un intervalle d’au moins une minute
avant le redémarrage pour laisser expirer le bail. Voir la
[reprise du producteur](docs/semantic-index-producer.fr.md#publication-et-reprise).

Configurez le lecteur MCP avec `OBSIDIAN_SYNC_HEARTBEAT_FILE`,
`SMART_ENV_GENERATION_POINTER` pointant vers `CURRENT`,
`SMART_ENV_QUERY_FINGERPRINT` et l’encodeur de requête correspondant. Voir le
[profil serveur](docs/headless-server-profile.fr.md#preuve-de-synchronisation-amont)
et le [mode service du producteur](docs/semantic-index-producer.fr.md#mode-service).

### Réconciliateur d'écrasements Sync (expérimental)

Un envoi Obsidian Sync ne porte aucune version parente. Quand deux appareils
envoient la même note à quelques secondes d'intervalle, le dernier envoi peut
remplacer le précédent sans fusion ni copie de conflit. Une écriture gouvernée
de ce serveur peut effacer la modification d'une personne, et un autre appareil
peut effacer une écriture gouvernée. Le réconciliateur détecte les deux cas
après coup. Il n'applique jamais de réparation.

- **Journal.** Chaque publication gouvernée vérifiée note les octets remplacés
  (base) et les octets publiés dans `<journal gouverné>.sync-reconciler.sqlite`,
  hors du coffre, dans l'ordre de publication. Avant qu'une écriture gouvernée
  change la note sur disque, le journal gouverné inscrit une intention de
  publication avec son rang ; si cette intention ne peut pas être rendue
  durable, la publication est refusée avant de toucher la note. Ce rang
  décide de l'ordre, jamais l'horloge, et il est conservé à travers un arrêt
  et une reprise tardive (les entrées antérieures aux rangs passent d'abord,
  sans réordonner les autres). Une intention d'un propriétaire encore actif (ce
  processus, ou un autre dont le battement de bail a changé pendant la dernière
  période de bail, 30 s, mesurée avec l'horloge du lecteur) est une publication
  en vol : un contrôle n'y touche pas pendant 2 minutes, mesurées sur une
  horloge monotone (une horloge du lecteur qui recule ne les allonge pas).
  Au-delà, elle est surveillée, mais pas jugée tant que son propriétaire vit
  et que ses octets ne la montrent pas publiée : une écriture légitime lente ne
  déclenche pas d'alerte. Elle est jugée comme non confirmée dès que son
  propriétaire est arrêté, dès que sa propre publication a rendu la main sans
  confirmation (dans ce processus), et en tout cas 30 minutes après avoir été
  vue (cette première observation est gardée dans le journal gouverné : un
  lecteur qui redémarre ne repart pas de zéro) : aucune intention ne reste
  muette indéfiniment. Une confirmation qui
  rencontre le verrou d'un autre processus est retentée (trois essais, chacun
  attendant le délai d'attente SQLite) ; un plan que son propre processus a
  laissé `applying` est marqué interrompu après une période de bail, comme après
  un arrêt. Une instance dont l'horloge avance ne peut cacher une publication
  arrêtée que pendant une période de bail au plus. Sa confirmation suit le reçu gouverné, dans une
  même transaction : une publication confirmée ne reste jamais en vol. Chaque
  publication en attente est reprise isolément : une erreur persistante sur
  l'une (comptée dans `pendingImportErrors`, son message gardé dans
  `lastPendingImportError` jusqu'à ce que cette publication soit reprise) ne
  bloque pas la suivante, et une publication déjà inscrite ne relance jamais
  sa surveillance. Une
  proposition et sa notification sont enregistrées dans une même
  transaction ; chaque notification reste consultable par proposition. Un
  contrôle qui a vu une tête plus ancienne qu'une tête déjà enregistrée ne la
  remplace jamais. Une surveillance ne se termine qu'après un dernier contrôle
  complet (ni en échec, ni tronqué) ; tant que l'historique est indisponible,
  elle continue, et une perte est citée dès qu'elle peut l'être. Un contrôle
  qui échoue encore est retenté selon les mêmes intervalles, au plus toutes les 30 minutes : une perte
  est citée au plus 30 minutes après le retour de l'historique, même si
  l'horloge murale a reculé (une échéance plus lointaine que tout intervalle
  est due aussitôt). Un contrôle
  réussi ailleurs remet aussitôt à l'heure un contrôle en échec, une fois par
  épisode d'échec : un chemin qui échoue seul suit son propre espacement (au
  plus deux essais par heure une fois le plafond atteint), et un changement
  local d'une note en échec ne le contourne pas.
  Un épisode de perte ne se clôt qu'après un contrôle complet, occurrence par
  occurrence ; un historique incomplet ne donne pas de texte de réparation. L'intention passe
  à publiée quand la publication est confirmée, et disparaît une fois inscrite
  par le réconciliateur. Elle n'est retirée sans inscription que si la
  publication elle-même l'a réglée « non publiée » (`failed` ou `conflict`)
  avant que l'échange ou le lien ne mette les octets du serveur en place. Un
  plan réglé `failed` ou `conflict` plus tard (par la reprise après un arrêt,
  ou après l'échange) ne prouve rien : son intention est surveillée comme non
  confirmée, puis quitte le journal gouverné. Après un
  arrêt à n'importe quel moment, le réconciliateur la reprend de là. Une
  intention jamais confirmée est reprise aussi et reste dans le journal
  gouverné jusqu'à ce que sa publication soit réglée : ses pertes sont
  signalées `check_unverified` avec `reason: "publication_unconfirmed"`, jamais
  réparées, jusqu'à ce que le journal gouverné la confirme : publication
  marquée publiée (son propre retour), accusé de publication, ou plan
  `committed` après le contrôle vérifié de la reprise, qui vérifie l'identité
  du fichier publié. Rien d'autre ne confirme une écriture. Des octets égaux,
  jamais : les octets exacts de l'écriture (SHA-256) dans une version Sync
  envoyée par un appareil serveur, ou dans la note sur le disque, peuvent venir
  d'un outil de l'appareil du serveur, hors du journal gouverné (qui les
  restaure), et l'historique qui permettrait de les distinguer peut être purgé
  ou muet au mauvais moment. Ces octets mettent seulement fin à l'état « en
  vol » : l'écriture est jugée aussitôt et reste non confirmée. Quand une autre
  écriture de la note a laissé les mêmes octets, qu'une écriture antérieure les
  avait trouvés (un retour arrière les remet), ou que Sync les montre avant
  cette écriture (envoyés par un appareil qui n'est pas un serveur, ou par un
  serveur plus de 30 s avant l'heure propre de l'écriture ; l'historique entier
  est lu pour une écriture en vol), seul un envoi serveur de ces octets après le
  dernier envoi de l'écriture qui précède celle-ci met fin à l'état « en vol ».
  La confirmation remplace alors « non confirmée », et une perte prouvée
  notifie. D'ici là, une perte d'une écriture non confirmée notifie comme une
  perte prouvée, sans regroupement : le coût de cette règle, ce sont des
  alertes `publication_unconfirmed` en plus pour des écritures légitimes dont
  le producteur s'est arrêté avant de confirmer (du bruit, jamais du silence).
  Un registre écrit par une version antérieure de cette branche garde
  confirmées les écritures qu'elle a confirmées sur des octets égaux : le
  registre n'a jamais noté comment une écriture a été confirmée, on ne peut donc
  pas les distinguer (sa table morte des intentions jeunes est supprimée à
  l'ouverture). Les corps sont gardés jusqu'à
  8 Mio, au-dessus des 5 Mio que Sync accepte pour une note ; au-delà, seules
  les empreintes sont gardées et chaque contrôle de la note le signale
  `check_unverified` avec `reason: "ledger_body_missing"`. Le journal gouverné
  garde chaque publication jusqu'à son inscription par le réconciliateur :
  quand cette inscription échoue, le réconciliateur la reprend depuis le
  journal gouverné à son passage suivant, et la note est surveillée.
- **Historique.** Après chaque écriture, le réconciliateur relit l'historique
  Sync de la note à intervalles croissants (15 s, 45 s, 2 min, 5 min, 15 min,
  puis toutes les 30 min : une perte que seul Sync montre, sans que le disque du
  serveur la reçoive, est citée au plus 30 minutes après). Il relit aussi après un changement local, au plus toutes les
  10 s, pendant `MCP_SYNC_RECONCILER_WATCH_HOURS` après la dernière écriture
  du serveur (168 h, soit 7 jours, par défaut). Un contrôle lit au plus les
  400 versions les plus récentes et 16 Mio de texte. Les versions plus
  anciennes ne sont pas jugées, et le contrôle le dit (voir **Contrôles non
  vérifiés**).
- **Fins de ligne.** Une note entièrement en CRLF et une marque d'ordre des
  octets en tête sont normalisées avant comparaison : une note enregistrée en
  CRLF sur un appareil et en LF sur un autre n'est pas une perte. L'équivalence
  vaut pour le document entier, jamais ligne par ligne : dans une note à fins
  mixtes, un CR isolé, une ligne CRLF devenue LF ou un U+FEFF retiré au milieu
  du texte est un changement d'une ligne du serveur. Une proposition garde les
  octets de la tête (ses CRLF quand la tête est entièrement en CRLF).
- **Détection.** Le réconciliateur reconstruit le document que Sync aurait dû
  produire, puis le compare à la tête. Il rejoue chaque version sur le résultat
  précédent, par une fusion à trois versions avec la base de cette version, et
  compte les lignes par section.
  - Une écriture gouvernée du serveur a pour base les octets exacts qu'elle a
    remplacés.
  - Une autre version part au moins de la version précédente du même appareil.
    Une version plus ancienne que `MCP_SYNC_RECONCILER_WINDOW_SECONDS` (12 s)
    est supposée reçue. Dans cette fenêtre, la plus proche par le contenu
    l'emporte.
  - Une fusion pure faite par un client Sync n'apporte rien et est ignorée.
    Une version du serveur sans écriture gouvernée est une telle fusion, et ses
    suppressions ne sont jamais rejouées.
  - Une seconde lecture compare les versions deux à deux, comme dans l'étude.
    Elle rattrape une fusion qui a perdu une ligne dans une chaîne que le rejeu
    a crue. Un appareil n'écrase jamais sa propre version précédente.
  - Une valeur n'est pas perdue quand son auteur l'a remplacée ensuite, en
    partant d'une version qui la contenait encore. Une modification faite sur
    une copie périmée ne compte pas comme un remplacement.
  - Les répétitions ne comptent que pour les lignes répétables par intention :
    présentes dans la première version, ou écrites deux fois par une écriture
    gouvernée. Les autres lignes comptent par présence, car Sync duplique
    lui-même des lignes.
  - Une ligne gardée dans une copie de conflit compte comme présentée. Une copie
    de conflit qui supprime une ligne encore présente dans la note est signalée
    `conflict_copy_pending`.
  - Une note supprimée ou déplacée moins d'une fenêtre après une écriture du
    serveur est signalée `unknown`, sauf si les lignes écrites existent dans
    une autre note du dossier.
  - Les valeurs gérées par Frontmatter Date Manager ne sont pas du contenu. Leur
    présence indique tout de même quelle version un appareil avait.
- **Contenu écrit par le serveur.** Le serveur vérifie aussi la note contre les
  octets exacts de ses propres écritures, pas seulement contre l'historique
  Sync.
  - Une place est l'intervalle entre deux lignes voisines des octets écrits
    par le serveur, sans compter les lignes vides ni les copies de la ligne
    elle-même. Les voisines s'élargissent (plus de lignes au-dessus et
    au-dessous, puis les bords du fichier, qui sont des repères explicites)
    jusqu'à désigner un seul intervalle : un modèle répété (« ## Mardi /
    ### Matin » sous chaque jour) ne peut pas désigner un autre jour.
  - Une place est suivie d'un texte à l'autre en alignant les lignes : le
    résultat de chaque écriture du serveur, les octets dont part l'écriture
    suivante (les changements des autres), puis la tête. Quand une voisine a
    changé, la série collée à l'autre est la place ; quand les deux ont changé,
    les voisines uniques trouvées dans les octets du serveur la retrouvent.
    Quand la place disparaît entre deux écritures du serveur, la ligne est
    comptée partout dans les octets dont part l'écriture suivante, et un manque
    est une perte. Une place introuvable autrement est signalée
    `check_unverified` avec `reason: "place_not_found"`, jamais comme
    présente ; seule une écriture gouvernée qui retire la ligne y met fin sans
    constat.
  - Le frontmatter est lu comme du YAML et vérifié par chemin de clé complet,
    par valeur et par type (le nombre `12` n'est pas la chaîne `"12"`), dans
    n'importe quel ordre et n'importe quelle présentation. Un alias compte pour
    ce qu'il désigne, un bloc par sa valeur décodée (`|` et `>` diffèrent) et
    par ses lignes, un objet de liste par le premier champ dont la valeur est
    distincte dans la liste (`id: froid` ; sans un tel champ, le rattachement
    est signalé invérifiable), et une clé entre guillemets est retrouvée pour la
    réparation. Une construction
    que le modèle ne couvre pas (étiquette personnalisée, clé complexe ou de
    fusion) est signalée `check_unverified` avec `reason: "yaml_unmodeled"` et
    sa ligne : un
    plugin qui trie les clés, ou qui réécrit `tags: [a, b]` en liste à puces, ne
    perd rien, alors qu'une valeur passée sous une autre clé est perdue
    (`workflow.qa` n'est pas `workflow.prod` ; une liste sans indentation est lue
    comme telle). Une clé dont la valeur est une liste, un dictionnaire ou un
    bloc compte aussi, et un bloc compte ligne par ligne. Une valeur écrite par
    le serveur doit rester dans les octets dont part l'écriture suivante et dans
    la tête (ou une copie de conflit). Seuls les vrais délimiteurs du
    frontmatter et les clés de dates gérées sont exclus : une ligne `---` ou
    `updated: …` dans le corps est du contenu.
  - Le nombre attendu à une place est le nombre d'occurrences que les octets du
    serveur y contiennent, pas seulement celles qu'il a insérées : une copie
    déjà présente ne peut pas remplacer une occurrence perdue. Entre deux
    écritures du serveur, l'écriture suivante doit partir d'autant
    d'occurrences que la précédente en a laissé, sauf si elle change ce nombre
    elle-même ; la tête doit en contenir autant que la dernière écriture en a
    laissé. Une occurrence rétablie plus tard à sa place annule la perte.
  - Quand d'autres occurrences partageaient la place, celle qui manque peut
    être celle d'une personne : le constat porte
    `reason: "ambiguous_occurrence"`.
  - Une fusion Sync ne garde qu'un exemplaire d'une même ligne insérée au même
    endroit par deux auteurs, et aucune version ne montre l'autre. C'est
    signalé avec la même raison quand la copie du serveur a fusionné la version
    d'une personne avant l'écriture suivante, ou quand le serveur a envoyé son
    résultat par-dessus une version qu'il n'avait pas reçue. Quand la version
    d'une personne envoyée dans la fenêtre après celle du serveur (réception
    non prouvée) a changé les voisines de la ligne du serveur et contient cette
    ligne à cet endroit (sa version précédente ne la contenait pas), mais pas
    plus que la version du serveur, le constat porte
    `reason: "reception_not_proven"`. Les octets ne distinguent pas ce cas
    d'une personne qui ajoute une ligne à côté de celle du serveur juste après
    l'avoir reçue : une partie de ces constats sont de fausses alertes.
  - Une valeur n'est remplacée que si une écriture gouvernée l'a retirée (sa
    propre différence). Une autre valeur pour la même clé, même dans les octets
    d'une écriture suivante du serveur, ne prouve rien : elle peut venir d'une
    personne.
  - Du contenu écrit par le serveur qui ne survit que dans une copie de
    conflit est signalé aussi, avec `reason: "kept_in_conflict_copy"` : il
    n'est pas perdu, mais sans ce constat aucune alerte ne l'enregistrerait.
  - Une disparition est signalée `server_content_missing`, avec
    `certainty: "intent_unknown"` : « une ligne ajoutée par l'agent a disparu :
    voulu ? ». Le reçu de l'écriture passe à `content_missing` et pointe vers
    la proposition.
  - Ce signal part aussi quand une personne a supprimé la ligne exprès : une
    alerte de trop coûte un clic, une perte silencieuse casse la promesse. Le
    contenu écrit par des personnes garde la règle de la fenêtre et reste
    silencieux après une suppression volontaire.
- **Gravité.** Un constat est une `alert`, sauf si l'historique prouve qu'une
  personne a reçu la ligne puis l'a changée : une version de cet appareil
  contenait la ligne à sa place, telle que le serveur l'avait laissée, et la
  version suivante du même appareil, sans rien envoyé entre les deux, en
  contient moins et n'ajoute aucune ligne qu'un autre appareil avait déjà
  envoyée (sinon, elle a fusionné une version reçue en retard, et la perte
  peut venir de cette fusion). Il va alors au récapitulatif quotidien
  (`digest`). Une base déduite du contenu n'est jamais une preuve.
- **Invariant du journal.** Exact, fondé sur le seul journal du serveur, et
  jamais neutralisé par les règles ci-dessus. Pour chaque note, entre le
  résultat de l'écriture serveur N et la base de l'écriture N+1, puis de la
  dernière écriture à l'état final, chaque occurrence d'un jeton écrit par le
  serveur et disparu doit être couverte par un constat. Pour une note
  renommée, les liens de renommage sont suivis (jusqu'à 8), en lisant la tête
  Sync de chaque destination avant son fichier. Les jetons sont
  exacts : lignes du corps avec leurs répétitions, valeurs du frontmatter par
  chemin YAML complet. Seul le retrait fait par une écriture gouvernée arrête
  le compte d'une occurrence, et seulement une fois cette écriture confirmée :
  ce qu'une écriture non confirmée aurait retiré reste compté. Une écriture non
  confirmée ne coupe pas la chronologie (sa base est une observation passée) et
  ne possède que ce qu'aucune autre écriture ne possède déjà. Une occurrence
  qu'une écriture gouvernée a retirée, puis retrouvée dans la base d'une
  écriture serveur suivante (un outil l'a remise), est de nouveau comptée pour
  l'écriture qui l'avait ajoutée. La suppression d'une note dont le texte
  serveur a atteint Sync va au récapitulatif, même quand l'écriture qui a
  laissé ce texte n'est pas confirmée. L'état final est la tête Sync ; pour une note
  renommée ailleurs, la note au chemin que Sync donne comme lié ; pour une note
  supprimée ailleurs, rien (les lignes du serveur vont au récapitulatif avec
  `reason: "ledger_invariant_deleted"`, une alerte quand la suppression suit de
  près l'écriture) ; sans historique Sync, la copie du serveur. Quand l'état
  final ne peut pas être lu (note renommée introuvable, tête dont les octets ne
  sont pas de l'UTF-8 valide, ni historique ni copie), la note est signalée
  `check_unverified` (`renamed_target_unknown`, `head_bytes_unreadable`,
  `final_state_unknown`), jamais comme contrôlée. Une écriture encore dans son
  délai de grâce est jugée dès que Sync la montre. La couverture se compte par
  écriture et par occurrence : un constat d'une autre écriture, ou un constat
  `check_unverified` (comme `place_not_found`), ne couvre jamais une perte. Une
  perte qu'aucun autre constat ne couvre est signalée `server_content_missing`
  avec `reason: "ledger_invariant"`. Parmi des occurrences identiques,
  `max(0, occurrences écrites par le serveur − occurrences restantes)` sont
  forcément celles du serveur : c'est une perte prouvée, notifiée comme telle,
  et seul un constat qui n'est pas incertain la couvre. Seul le reste est
  `ledger_invariant_ambiguous` (toujours une alerte, notification regroupée).
  La borne vaut sur plusieurs intervalles : des occurrences perdues de façon
  ambiguë, au plus `final − encore détenues` peuvent être la copie d'un autre
  auteur, le reste devient prouvé.
  Une occurrence qu'une
  personne a remise ensuite, vérifiée contre le manque enregistré, est un
  `digest` avec `ledger_invariant_restored`. Les heuristiques peuvent ajouter
  du contexte ou baisser la gravité ; elles ne suppriment jamais ces
  constats.
- **Plancher texte brut.** Après tout le reste, chaque ligne brute ajoutée par
  une écriture gouvernée se compte par occurrence, quel que soit son rôle :
  YAML, commentaire YAML, bloc de code, tableau, ligne d'indentation. Une
  occurrence absente de l'état final et qu'aucun autre constat ne cite est
  signalée `server_content_missing` avec `reason: "raw_floor"` (une alerte ;
  `raw_floor_ambiguous`, `raw_floor_restored`, `raw_floor_deleted` comme pour
  l'invariant). Pour une date gérée du vrai frontmatter, seule sa valeur est
  écartée (un commentaire à côté compte) ; une ligne vide compte dans un bloc
  de code. Rien ne le fait taire : réécrire `tags: [a, b]` en liste à puces
  garde toutes les valeurs mais est signalé, car la ligne écrite par le serveur
  a disparu. Ses lignes vont dans un bloc de conflit de la proposition.
- **Notifications.** Une notification est une alerte enregistrée dans le
  registre et consultable par l'API (`notified` dans `GET /sync-reconciler` ;
  `/statusz` compte les propositions ouvertes). Le réconciliateur n'envoie lui-même aucun
  message : « notifie » ne veut jamais dire qu'une alerte a été livrée ou lue ;
  les notes d'alerte ci-dessous sont sa seule livraison.
  Les constats incertains d'une note (occurrence ambiguë,
  réception non prouvée, place introuvable, gardé en copie de conflit, copie
  du serveur différente de la tête, absente ou illisible) sont regroupés : au
  plus une notification par note et par 24 heures. Une perte prouvée pas
  encore notifiée notifie toujours, même si la note a déjà été notifiée dans la
  journée ; de même pour une perte d'une écriture dont la publication n'est pas
  confirmée (`publication_unconfirmed`) : rien ne prouve qu'elle soit fausse. Une proposition qui ne contient que des entrées du récapitulatif ne
  notifie pas. La raison, la gravité et la certitude d'un constat, et le texte
  proposé, font partie de son identité : quand une perte gardée en copie de
  conflit devient une perte prouvée (la copie a été supprimée), la proposition
  est remplacée et notifie. Un contrôle qui trouve la note intacte clôt
  l'épisode de perte (une écriture dont la publication n'est pas confirmée ne le
  garde jamais ouvert) : une perte suivante notifie de nouveau, même le jour
  même. L'épisode se clôt perte par perte : une occurrence rétablie puis
  reperdue notifie de nouveau pendant qu'une autre perte reste ouverte.
- **Alertes et notes d'alerte.** Chaque constat qui n'est pas un récapitulatif
  est une alerte. Une alerte qui cite des lignes appartient à une
  **disparition** : le contenu d'une note trouvé perdu ensemble (les lignes
  qu'une alerte cite, ou que citent les alertes d'une même écriture gouvernée,
  dans un contrôle). Un ordre des lignes perdu compte comme une disparition.
  Une disparition a un identifiant stable (`sra-` et 24 chiffres
  hexadécimaux) dérivé du chemin de la note et des lignes qu'elle contenait à
  son premier enregistrement, jamais du type d'alerte, des versions Sync ni de
  ce qui manque encore plus tard : plusieurs types d'alerte qui citent ses
  lignes, ou un écrasement dont la dernière version Sync change, gardent cet
  identifiant et donnent une seule note. Tant que sa note n'est pas écrite, les
  lignes trouvées perdues avec les siennes la rejoignent : un même retrait vu
  en plusieurs fois reste une seule note. Une ligne perdue après l'écriture de
  la note est une nouvelle disparition, avec sa propre note. Une alerte qui ne
  cite aucune ligne (un contrôle non vérifié, par exemple) a son propre
  identifiant, dérivé du chemin de la note, du type et de l'opération
  gouvernée. Aucune orthographe du chemin du coffre n'entre dans un
  identifiant : un lien, une autre casse de la lettre de lecteur ou un coffre
  déplacé donnent le même identifiant. Renommer la note surveillée donne de
  nouvelles alertes (son chemin fait partie de leur définition). La même alerte
  revue (redémarrage, nouvel essai, second passage) garde son identifiant et ne
  devient jamais une seconde alerte. Trois mots, trois états :
  - **enregistrée** : l'alerte est dans le registre et consultable aussitôt par
    l'outil MCP `obsidian_sync_alerts` (alertes ouvertes par défaut, closes
    avec `state: "closed"` ou `"all"`), avec son identifiant. Une page contient
    jusqu'à 200 alertes, dans l'ordre de leur premier enregistrement. Renvoyer
    `nextCursor` tel quel comme `cursor` avec le même `state` jusqu'à ce qu'il
    soit nul. Chaque identifiant apparaît au plus une fois, et toute alerte
    qui correspond au filtre pendant tout le parcours apparaît. Chaque page
    utilise l'état courant. Une alerte qui se ferme avant sa lecture disparaît
    de la liste des alertes ouvertes. Si une alerte commence à correspondre
    au filtre après le passage du curseur, elle est visible lors d'un nouveau
    parcours. Les nouvelles alertes peuvent rejoindre les pages restantes.
    Le registre fixe la place de chaque alerte à son insertion, quelle que
    soit la version du serveur qui l'insère : une version encore en marche
    pendant une mise à niveau ne cache jamais une alerte d'un parcours. Un
    curseur nomme le registre qui l'a émis : il reste valable après un
    redémarrage sur ce registre, et un autre registre le refuse
    (`alerts_cursor_ledger_mismatch`). Après une mise à niveau depuis un
    ancien format de curseur, repartir sans curseur.

    La liste affiche jusqu'à 20 lignes de chaque tableau de citations. Pour
    toutes les lire, passer le `sync_alert_id` de la note dans `alertId`.
    Chaque page contient uniquement cette alerte, ouverte ou close, avec
    jusqu'à 20 entrées dans chacun des tableaux `missingLines` et
    `revivedLines`. Renvoyer `nextCursor` avec le même `alertId` jusqu'à ce
    qu'il soit nul. Les paramètres `limit` et `state` de la liste sont sans
    effet sur cette lecture. Un identifiant inconnu renvoie une liste vide ;
  - **écrite dans la note** : avec `MCP_SYNC_RECONCILER_ALERT_FOLDER` réglé,
    une alerte dont l'épisode de perte a duré
    `MCP_SYNC_RECONCILER_ALERT_STABLE_MINUTES` (30 par défaut, en temps
    observé : l'arrêt du serveur ne compte pas) est écrite dans une note,
    `<dossier>/<identifiant>.md`, en français, par le chemin gouverné (création
    exclusive indexée par l'identifiant, avec son plan et son reçu). Chaque
    alerte appartient à un épisode qui porte son début, et toutes les
    échéances se comptent depuis ce début. Une disparition est son propre
    épisode : il commence à son premier enregistrement et garde ce début tant
    qu'elle reste ouverte, et quand elle se rouvre moins de 30 minutes
    observées après sa fermeture (des lignes d'elle seule perdues de nouveau).
    Une alerte sans ligne citée, ou la partie en retard d'une alerte
    (ci-dessous), rejoint l'épisode d'une alerte de la note qui partage son
    opération ou une ligne citée (perdue ou revenue), ouverte ou fermée depuis
    moins de 30 minutes observées, et garde son début quand elle se rouvre dans
    ce délai. Après une
    fermeture d'au moins 30 minutes observées, ou après qu'une personne a
    supprimé la note d'alerte, un nouvel épisode attend son propre délai. Une
    vraie perte (ci-dessous) est écrite dès sa détection, sans attendre.
    La note dit quelle note, ce qui a disparu, depuis quand, et comment
    le récupérer ; Obsidian Sync la porte sur tous les appareils.
    `note.state: "open"` (ou `"closed"`), `note.operationId` et
    `note.receipt: "governed"` dans l'outil MCP sont le reçu de cette écriture
    gouvernée : c'est ce que « livrée » veut dire ici
    (`note.receipt: "existing"` : une note déjà présente portait cet
    identifiant, d'une tentative antérieure dont le reçu s'est perdu). Rien ne
    dit si quelqu'un l'a lue ;
  - **traitée** : une disparition ne se ferme que quand tout son contenu est
    revenu : plus aucune alerte de la note ne cite ses lignes, et chacune de
    ses lignes perdues est de nouveau dans la copie du serveur (ou une écriture
    gouvernée du serveur l'a retirée elle-même). Un retour partiel la laisse
    ouverte, avec la même note. Une alerte sans ligne citée se ferme quand un
    contrôle suivant ne la trouve plus. Sa note reçoit alors un patch de frontmatter gouverné
    (`sync_alert_state: closed`, `sync_alert_closed_at`) qui ne change que ces
    clés : les modifications d'une personne dans la note d'alerte sont gardées.
    Supprimer la note d'alerte vaut aussi traitement : elle n'est pas réécrite,
    sauf si la perte revient après la fermeture (un nouvel épisode reçoit une
    nouvelle note). L'alerte reste listée avec `state: "closed"`.
  Une alerte qui se ferme avant le délai (un envoi Sync arrivé en retard, une
  coupure réseau de quelques minutes) n'est jamais écrite dans une note : elle
  reste consultable par MCP. Une perte qui dure est écrite au plus
  `MCP_SYNC_RECONCILER_ALERT_STABLE_MINUTES` de temps observé après le début de
  son épisode, plus un passage, quand l'écriture réussit. Une vraie perte est
  écrite au passage qui l'enregistre, sans délai ; rien ne le désactive
  (l'ancien réglage `MCP_SYNC_RECONCILER_ALERT_LOSS_IMMEDIATE` a disparu et
  est ignoré). Une écriture qui
  échoue apparaît dans l'outil MCP (`note.write: "retrying"`, puis `"failing"`
  après trois échecs de suite, avec `note.error`) et est retentée après 30 s,
  en doublant jusqu'à toutes les 30 minutes, aussi longtemps que l'alerte le
  demande. Une tentative terminée sans commit (par exemple un conflit parce
  qu'une personne a modifié la note entre-temps) ne réutilise jamais sa clé :
  la suivante replanifie sur la note telle qu'elle est. Une note indexée par
  l'identifiant n'est créée qu'une fois : un nouvel essai, un redémarrage, ou un
  arrêt entre le commit gouverné et la mise à jour du registre redonne la même
  opération, et la création exclusive par chemin n'écrit jamais une seconde
  note. Le dossier doit exister : la création gouvernée ne crée jamais de
  dossier (`alert_folder_missing` tant qu'il manque). Il ne devrait contenir
  que des notes d'alerte : le réconciliateur n'ignore que ses propres notes
  d'alerte (nommées par un identifiant et le portant dans leur frontmatter) ;
  toute autre note de ce dossier reste surveillée, et `/statusz` les compte
  dans `alertNotes.otherEntries`. Les échecs de lecture de l'historique sans
  ligne citée ni opération partagent une note d'incident par coffre et par
  coupure. Elle liste les notes concernées, est datée à l'ouverture de
  l'incident, est écrite après le même délai de stabilité et se ferme au
  retour de l'accès. Un incident qui se rouvre moins de 30 minutes observées
  après sa fermeture garde son identifiant, sa note et son échéance ; après
  une fermeture plus longue, un nouvel incident attend son propre délai. Les
  historiques incomplets ou trop volumineux et les disparitions ont leurs
  propres notes. Avec un dossier d'alertes configuré, chaque ligne citée par
  une alerte est **en retard** ou **disparue** (règle 1). Une ligne n'est en
  retard que si l'alerte peut venir d'un envoi tardif (une écriture jamais
  publiée, un contenu manquant d'intention inconnue, une copie du serveur en
  avance sur la tête Sync, `reason: "server_copy_differs_from_sync_head"`, ou
  un ordre qui diffère entre la copie du serveur et la tête Sync, `reason:
  "local_copy_order_differs"`), si la copie du serveur la garde à sa place
  (autant d'occurrences que la dernière écriture gouvernée du serveur en a
  laissé, dans le même ordre), si aucune version Sync d'un contrôle complet ne
  l'a jamais eue à cette place, et si aucune disparition ouverte ne la
  contient. Les lignes en retard partagent une note d'incident de retard Sync
  par coffre, sous l'identifiant de la partie en retard de l'alerte ; le MCP
  liste toujours chacune avec ses lignes et l'identifiant de l'incident dans
  `groupedIn`. Toute autre ligne citée a disparu : un ordre de lignes perdu,
  une perte faite dans Sync (même avant que le serveur la reçoive), une ligne
  que la copie du serveur a perdue. Une ligne reconnue perdue ne retourne
  jamais dans l'incident de retard. Une disparition est une **vraie perte**
  (`realLoss: true`) quand les octets la prouvent : la copie du serveur a
  perdu la ligne à sa place (`localLoss: true`) ou Sync l'a perdue, une
  version l'avait à cette place et la plus récente ne l'a plus
  (`syncLoss: true`), et l'alerte peut juger (pas un contrôle non vérifié, pas
  une lecture incertaine comme `ambiguous_occurrence` ou `place_not_found`).
  Une ligne que la copie du serveur et la version Sync la plus récente ont
  toutes deux n'est jamais prouvée perdue. Sa note est écrite au passage qui l'enregistre. Les
  autres disparitions (copie illisible, historique incomplet, lecture
  incertaine) attendent le délai de stabilité depuis leur propre début. Entre
  deux contrôles, chaque passage juge de nouveau les alertes de chaque note qui
  a une ligne en retard, ou une disparition pas encore prouvée ni notée, sur
  sa copie telle qu'elle est : une ligne que la copie perd quitte l'incident
  au même passage, et une disparition que la copie prouve désormais réelle est
  écrite à ce passage, même quand la lecture de l'historique attend. Quand l'historique n'a pas été lu en entier, une ligne
  ne reste en retard que si elle l'était déjà. La note de retard est due dès
  que l'épisode d'un membre dure depuis 30 minutes observées. Comme l'incident
  d'historique, l'incident de retard se rouvre dans les 30 minutes observées
  avec son identifiant et sa note. Si une ligne est encore en retard six
  heures observées après avoir été trouvée en retard (compté par ligne, jamais
  par épisode), une note d'incident de
  coffre de plus dit que Sync est en retard depuis plus de six heures
  (`reason: "sync_delay_exceeded"`, écrite aussitôt, fermée quand plus aucune
  ligne n'attend depuis si longtemps) ; aucun membre ne quitte l'incident de
  retard, la borne n'écrit donc jamais une rafale de notes. Sans dossier
  d'alertes, il n'y a pas d'incident de retard : chaque ligne citée appartient
  à une disparition, et le réconciliateur retire le regroupement dès son
  démarrage, avant que l'outil MCP puisse le lire ; le premier appel après un
  redémarrage ne montre alors aucun membre `groupedIn` ni incident de retard
  ouvert. `/statusz` donne `openAlerts`,
  `alertNotesWritten` et `alertNotes`.
- **Aucun récapitulatif sans preuve exacte.** Le constat exact est toujours
  gardé. Sans savoir qui a modifié une ligne, le serveur ne distingue pas un
  changement voulu d'une perte : une heure de téléversement, deux versions
  consécutives d'un même appareil ou une lecture « de forme » ne prouvent
  rien (espaces, indentation, casse et marqueurs portent souvent du sens en
  Markdown). Tout changement d'une ligne écrite par le serveur notifie donc
  tout de suite : valeur, date, négation, case de tâche, lien, casse,
  espaces, indentation, marqueur de liste, paragraphe replié, ligne vide
  retirée. Les seules équivalences sont les fins de ligne (CRLF/LF) et la
  marque d'ordre des octets, pour tout le document. Quand une ligne proche se
  trouve au même endroit, la proposition présente le choix entre les deux
  versions et ne remet jamais l'ancienne à côté de la nouvelle. Une preuve
  exacte du journal client de sauvegardes expliquera plus tard un tel
  changement (`retouchExplainedByClientJournal`) ; d'ici là, aucun ne l'est.
  Une liste YAML est ordonnée (par position), sauf `tags`, `aliases`,
  `cssclasses` ; des clés dupliquées sont invérifiables (`yaml_duplicate_keys`).
- **Contrôles non vérifiés.** Un contrôle qui ne peut pas juger le dit ; il
  n'est jamais silencieux. Quand l'historique dépasse le budget de versions ou
  d'octets, quand le lecteur renvoie un historique incomplet ou quand un
  contrôle échoue, le réconciliateur ouvre une proposition `unverified` avec
  un constat `check_unverified` (une alerte) et sa raison (`reason`) :
  `history_too_large`, `history_truncated`, `ledger_body_missing`,
  `renamed_target_unknown`, `head_bytes_unreadable`, `final_state_unknown`,
  `rename_chain_too_long`, `rename_chain_loop`, `related_bytes_unreadable`,
  `related_history_incomplete`, `head_body_missing`, `final_yaml_unparseable`,
  `publication_unconfirmed`, `yaml_unmodeled` ou l'erreur. Quand l'état final
  ne peut pas être vérifié, la proposition n'a pas de texte de réparation. Un contrôle dont les constats n'ont pas de texte de réparation
  ouvre quand même une proposition `unverified`.
- **Copie du serveur.** Quand la copie du serveur reste différente de la tête
  Sync, elle est comparée aussi et signalée `local_copy_diverged`, avec les
  lignes qui diffèrent (`reason: "server_copy_differs_from_sync_head"` quand
  le rejeu n'explique rien). Les mêmes lignes dans un autre ordre sont
  signalées avec `local_copy_order_differs` ; une copie absente avec
  `local_copy_missing` ; une copie dont les octets ne sont pas de l'UTF-8
  valide avec `local_copy_unreadable` (son texte décodé pourrait ressembler à
  une ligne qu'elle ne contient pas). Le serveur écrit à partir de cette
  copie : c'est important. En mode `conflict`, le client `obsidian-headless` peut garder
  durablement une version locale d'un fichier, sur n'importe quel appareil y
  compris le serveur, alors que l'état distant de Sync est cohérent : les
  répliques ne convergent alors jamais sur ce fichier.
- **Proposition.** Le document reconstruit, avec les dates gérées de la tête.
  Une ligne non répétable n'y figure qu'une fois. Les copies de conflit en
  attente y sont fusionnées. Quand seul du contenu du serveur manque, la
  proposition est la tête avec les lignes perdues remises à leur place. Une
  valeur de frontmatter revient à son chemin YAML sans rien retirer de
  présent : un élément de liste s'ajoute à la liste (en ligne ou à puces), une
  clé absente est recréée sous ses parents, et une valeur simple ne remplace
  celle de la tête que si la tête contient encore la valeur que l'écriture du
  serveur avait remplacée. Sinon, la valeur est présentée dans un bloc de
  conflit et la proposition est un `conflict`. Quand la place a disparu, les
  lignes vont en fin de note et la proposition est un `conflict` : une
  personne les place. Une proposition dont le frontmatter ne serait pas un YAML
  valide (clé en double) n'est pas proposée, même quand la tête est vide : le
  constat reste, en `unverified`, sans réparation. Une note dont l'état final
  est illisible n'a pas de texte de réparation non plus. Une proposition garde
  les octets de la tête : une tête entièrement en CRLF reçoit des CRLF partout ;
  dans une tête à fins mixtes, chaque ligne restaurée revient avec ses propres
  octets. Une écriture gouvernée qui applique
  ensuite une proposition de ce réconciliateur compte comme cette
  restauration.
  Pour une note supprimée ou déplacée juste après une écriture du serveur, la
  proposition est le dernier contenu écrit par le serveur, en `conflict`. Une
  tâche qu'une personne a changée pendant que le serveur la changeait aussi
  peut figurer deux fois dans une proposition (les deux versions) : la relire
  avant de l'appliquer.
- **Coût.** La détection tourne dans un worker avec un budget de 60 s et un tas
  de 512 Mo : un contrôle ne bloque jamais la boucle d'événements MCP, et une
  grosse note ne peut pas épuiser la mémoire du serveur. Mesuré sur une note
  quotidienne synthétique :
  - 0,4 s pour 2 000 lignes et 30 versions ;
  - 2,0 s pour 100 versions ;
  - 6 à 8 s environ pour 5 000 lignes.

  Une note d'environ 900 Ko avec un long historique épuisait la mémoire du
  worker ; elle est désormais contrôlée sur ses 16 Mio les plus récents et
  signalée `history_too_large`.
- **Exposition.** `/statusz` donne `syncReconciler`, dont `openUnverified`.
  Une écriture gouvernée validée donne `upstreamReconciliation.state` :
  `awaiting_upload`, `uploaded`, `overwritten`, `content_missing` ou
  `never_published`, avec son `proposalId`.
  - Un reçu lu au moment de la validation dit toujours `awaiting_upload` :
    relisez-le avec `status`.
  - `GET /sync-reconciler?limit=50&offset=0` liste les notes surveillées et les
    propositions ouvertes, avec `severity` (`alert`, `digest` ou
    `unverified`), `notified` (alerte enregistrée et consultable ici, pas une
    livraison), le texte proposé et `expectedBeforeSha256`.
  - `POST /sync-reconciler/check` contrôle tout de suite chaque note surveillée.
  - Les deux routes utilisent l'authentification de `/statusz` et renvoient le
    contenu des notes : ne les ouvrez qu'aux clients autorisés à lire le coffre.
  - Pour appliquer une proposition, passez vous-même par un plan gouverné lié à
    cette empreinte.

L'API d'historique est interne au client propriétaire `obsidian-headless`.
L'adaptateur (`scripts/obsidian-sync-history-adapter.mjs`) charge le client
installé seulement si sa version et son SHA-256 sont qualifiés (0.0.14). Il
arrête le client avant toute synchronisation de fichier et refuse les envois.
Toute autre version donne `historyClient.state: "refused"`, et aucun contrôle
ne tourne. Le lecteur doit être un appareil Sync distinct : lancez
`ob sync-setup` pour un dossier vide hors du coffre, sous un `HOME` séparé. Le
client garde une liaison par coffre distant et par `HOME` ; partager le `HOME`
du serveur délie le serveur.

```bash
MCP_SYNC_RECONCILER=true
MCP_SYNC_RECONCILER_OB_CLI=/usr/local/lib/node_modules/obsidian-headless/cli.js
MCP_SYNC_RECONCILER_READER_PATH=/data/sync-history-reader
MCP_SYNC_RECONCILER_READER_HOME=/data/sync-history-home
MCP_SYNC_RECONCILER_SERVER_DEVICES=mon-appareil-serveur
# Facultatif : une note par alerte stable, dans ce dossier existant du coffre.
MCP_SYNC_RECONCILER_ALERT_FOLDER=Agents/Sync alerts
MCP_SYNC_RECONCILER_ALERT_STABLE_MINUTES=30
```

Comportements à connaître :

- **Une alerte peut se refermer seule.** Chaque contrôle juge l'historique
  actuel. Si un contrôle suivant ne trouve plus rien (quelqu'un a remis la
  ligne, ou une copie de conflit a été fusionnée), la proposition ouverte est
  close avec `state: "cleared"` et reste listée. Lisez les propositions closes
  avant de conclure qu'il ne s'est rien passé.
- **La surveillance s'arrête.** Une note est surveillée pendant
  `MCP_SYNC_RECONCILER_WATCH_HOURS` après la dernière écriture du serveur
  (7 jours par défaut), ou après le premier envoi de cette écriture que montre
  Sync, s'il est venu plus tard : un serveur resté éteint avec son client Sync
  envoie en retard, et la fenêtre part alors de cet envoi. Elle reste bornée :
  jamais au-delà de l'envoi (ou de l'heure courante, si Sync le date dans le
  futur) plus le réglage. Tant que Sync ne montre aucun envoi d'une écriture (ni
  d'une écriture suivante de la note), la note reste surveillée, avec les mêmes
  contrôles plafonnés, jusqu'à 30 jours après cette écriture ; la surveillance
  est alors abandonnée, et c'est notifié (`check_unverified` avec
  `reason: "watch_abandoned_without_upload"`, qui cite les lignes de
  l'écriture), au premier passage après l'échéance, quel que soit le moment du
  dernier contrôle. Une surveillance ne se termine que quand l'horloge murale
  et le temps observé ont tous deux atteint son échéance. Le temps observé est
  le temps que le réconciliateur a vu passer sur son horloge monotone et sur
  l'horloge murale, au plus une heure par passage, conservé d'un redémarrage à
  l'autre (le temps d'arrêt n'est pas compté), compté une seule fois quand
  plusieurs processus du serveur partagent le registre (un passage ajoute au
  plus le temps mural écoulé depuis la dernière avance, par n'importe lequel
  d'entre eux), et au moins la fenêtre elle-même
  doit avoir été observée. Un saut d'horloge, dans un sens ou dans l'autre, ne
  ferme donc jamais une surveillance plus tôt : au pire, il la prolonge. Sync
  date ses versions avec sa propre horloge, à l'arrivée : toute heure comparée à
  une version (lecture de l'historique, preuve d'envoi, délai de grâce, ordre
  d'une écriture et d'une suppression) est prise sur l'horloge de Sync, estimée
  comme l'horloge murale corrigée des sauts que le réconciliateur a vus ; quand
  les lectures divergent, la plus ancienne l'emporte (une correction apprise ne
  date jamais une écriture après son heure murale) : une horloge douteuse fait
  lire plus d'historique et juger plus tôt, jamais plus tard. Quand Sync ne
  montre rien depuis les écritures alors que la note a changé, ou qu'une
  écriture passée son délai de grâce n'a pas d'envoi dans ce qui a été lu,
  l'historique entier est relu et les écritures sont datées par Sync : reculées
  au changement le plus récent quand tout est plus ancien, et à leur propre
  envoi quand Sync le montre ; la correction est conservée. Les propositions et les
  notifications ne sont purgées que quand les deux horloges les disent
  anciennes. Un appareil qui revient en ligne plus tard et envoie
  une copie périmée n'est pas jugé. Augmentez ce réglage si des appareils
  restent hors ligne plus longtemps.
- **Note supprimée ou renommée.** Une note supprimée ailleurs longtemps après
  une écriture du serveur est un acte voulu : les lignes du serveur vont au
  récapitulatif (`ledger_invariant_deleted`), même quand une note du dossier
  les contient.
- **Note supprimée ou renommée juste après une écriture du serveur.** Sync
  peut ramener une note supprimée quelques secondes après une écriture du
  serveur : l'envoi du serveur la recrée. Une note renommée dans les mêmes
  secondes peut laisser l'ancien chemin recréé, en doublon. Quand
  l'historique montre la suppression suivie de l'envoi du serveur, ou qu'une
  autre note du dossier contient une version de celle-ci avec les lignes du
  serveur, le réconciliateur signale `deleted_note_restored` au récapitulatif
  (`reason` : `deletion_undone` ou `rename_left_duplicate`). Quand l'appareil
  de la personne a rétabli la note avant que sa suppression n'atteigne Sync,
  aucune version ne montre la suppression, et rien n'est signalé. Vérifiez le
  dossier après avoir supprimé ou renommé une note que l'agent vient
  d'écrire.
- **Grosses notes.** Un contrôle lit au plus 16 Mio d'historique (versions
  récentes d'abord) dans un worker de 512 Mo. Au-delà, les versions anciennes
  ne sont pas jugées et la proposition est `unverified`.

Limites : pour le contenu écrit par des personnes, le serveur ne voit que
l'historique Sync et sa propre copie.

- Une modification perdue sur l'appareil d'une personne avant tout envoi
  n'existe dans aucune version. Par exemple, deux personnes insèrent la même
  ligne au même endroit à quelques millisecondes d'écart. Ou bien un client en
  mode `conflict` remplace une modification locale non envoyée par une version
  téléchargée.
- Le serveur ne peut pas observer l'appareil d'une personne dont la copie
  locale diverge de la tête Sync, alors que la tête et la copie du serveur sont
  justes.
- L'appareil d'une personne resté hors ligne plus longtemps que la fenêtre peut
  envoyer une fusion périmée qui perd la ligne d'une autre personne. La perte
  est prise pour un geste volontaire. Si la ligne perdue avait été écrite par
  le serveur, elle est signalée.
- Un appareil qui efface ou retape sa propre ligne : dans la fenêtre, ce geste
  est indiscernable d'une perte par Sync.
- Une suppression volontaire de la ligne d'une personne, faite dans la fenêtre
  après réception, est signalée comme perte (fausse alerte).

Par conception, une suppression volontaire du contenu du serveur est toujours
signalée : au récapitulatif quand l'historique prouve la suppression, en
alerte sinon.

Une valeur modifiée plusieurs fois sur une même ligne peut aussi donner de
fausses alertes. Enfin, la proposition peut replacer une ligne restaurée dans
une autre section que l'originale.

## Mode dégradé

Si Obsidian REST n’est plus joignable mais que le cache partagé est chaud, le backend peut encore servir des opérations de lecture seule pour :

- `obsidian_read_note`
- `obsidian_list_notes`

Le but est de garder le MCP utile quand Obsidian tombe temporairement, tout en rendant l’état explicite.

En mode `headless-readonly`, `obsidian_read_note` peut vérifier et lire sur disque un chemin Markdown exact, casse comprise, pendant la construction initiale du cache ou une reconstruction forcée. Les réponses issues de cette lecture contiennent `readPath: "direct-filesystem"` et l’horodatage `observedAt` de la note. Les exclusions et les contrôles des liens s’appliquent toujours. Pendant un rafraîchissement périodique, les lectures attendent le cache, comme les listes, les recherches et les lectures par chemin sans distinction de casse. L’état du cache décrit l’inventaire complet. Sur un gros coffre, utiliser `obsidian_runtime_maintenance` avec `refresh_all` pour attendre manuellement que le cache soit prêt.

Une lecture directe indique `provenance.partial: false` pour la note demandée,
même pendant l’actualisation de l’inventaire. Sa fraîcheur part de `observedAt`.
Les lectures servies par le cache gardent les horodatages de l’inventaire.

## Santé et maintenance

### Health HTTP

```bash
curl http://127.0.0.1:3010/healthz
```

L’endpoint public ne retourne qu’un signal de vie minimal sans chemin. Utiliser
les outils MCP authentifiés pour obtenir :

- mode runtime
- fingerprint runtime : version package, git sha, Node, chemins `dist`, hash de config non sensible
- état du mode dégradé
- stats de cache
- stats sémantiques
- résultat d’intégrité SQLite si demandé

### Fichiers de logs runtime

Les logs sont des lignes JSON dans `LOGS_DIR` (par défaut `<release>/logs`). Le `message` vaut toujours `Runtime <niveau> event.` : le texte d’un appel de log n’est jamais écrit, la partie lisible d’un événement est donc faite de ses champs structurés.

| Fichier | Contenu |
| --- | --- |
| `combined.log` | tous les événements au niveau actif ; à lire en premier |
| `error.log`, `warn.log`, `info.log` | exactement un niveau chacun, créés au premier événement de ce niveau |
| `debug.log` | n’existe que si `MCP_LOG_LEVEL=debug`, et ne contient que des événements debug |

Aucun fichier n’est créé vide. Les fichiers tournés sont `nom1.log`, `nom2.log`, etc.

| Variable | Défaut | Plage | Sens |
| --- | --- | --- | --- |
| `MCP_LOG_MAX_FILE_SIZE_MB` | `8` | 1–1024 | taille à laquelle un fichier de log tourne |
| `MCP_LOG_MAX_FILES` | `10` | 1–200 | fichiers conservés par famille (`combined`, `info`, ...) |
| `MCP_SQLITE_JOURNAL_SIZE_LIMIT_MB` | `64` | 0–4096 | taille à laquelle le WAL du cache partagé est tronqué après un checkpoint complet (`0` = défaut SQLite, pas de troncature) |
| `MCP_LOG_DEDUPE_WINDOW_MS` | `300000` | 0–3600000 | les événements identiques d’une même requête dans cette fenêtre sont réunis en une ligne ; `0` conserve tout |

La rétention est un budget de taille, pas une durée : les défauts conservent 80 Mio par famille. Le jour le plus chargé mesuré sur un runtime de production a écrit 8,33 Mo dans `combined.log` (3,6 Mo un jour calme) ; les défauts gardent donc au moins 8 jours de contexte en laissant 25 % pour les champs décrits ci-dessous, et environ deux semaines un jour moyen. Chaque famille est plafonnée séparément ; le pire cas est le plafond multiplié par le nombre de familles existantes (`combined` et `info` portent l’essentiel du volume).

Champs qui rendent un événement lisible, tous issus de vocabulaires fermés ou d’identifiants bornés, jamais de contenu :

| Champ | Sens |
| --- | --- |
| `toolName` | outil MCP enregistré en cours de traitement ; rempli depuis l’appel en cours quand le site de log ne l’a pas posé |
| `operation`, `module` | identifiants définis par le code, comme `ObsidianAPI_checkStatus` ; tout ce qui n’est pas un identifiant reste en empreinte |
| `routeClass`, `method`, `status` | famille de route Local REST API (`status`, `vault`, `search`, `commands`, `active`, `open`, `extension`, `other`), méthode et statut HTTP de l’appel amont |
| `errorCode` | code d’erreur public (`SERVICE_UNAVAILABLE`, `NOT_FOUND`, ...) |
| `errorClass` | où l’échec s’est produit : `upstream_unreachable`, `upstream_timeout`, `upstream_reset`, `upstream_tls`, `upstream_http_4xx`, `upstream_http_5xx`, `request_setup`, `disk_full`, `filesystem_permission`, `filesystem_missing`, `resource_exhausted`, `database_busy`, `database_error` ; lu dans le code système de l’échec ou le statut HTTP, jamais dans son message |
| `event` | libellé fermé pour les événements d’exploitation : `live_api_probe_unavailable`, `live_api_probe_recovered`, `log_events_suppressed` |
| `timestamp`, `requestTimestamp` | `timestamp` est l’instant d’écriture de la ligne ; `requestTimestamp` est l’heure de création, plus ancienne, du contexte de requête quand elle diffère |
| `suppressedRepeats`, `repeatWindowMs` | sur une ligne `log_events_suppressed` : nombre d’événements identiques réunis pendant la fenêtre |

Une valeur hors de ces vocabulaires n’est pas perdue en silence : elle devient `<champ>Fingerprint`, un HMAC propre au processus, comparable au sein d’une même exécution mais ni lisible ni réversible. Chemins, noms de notes, contenus, en-têtes, jetons, messages d’exception et champs de contexte arbitraires n’apparaissent jamais.

Lire un échec : relever le `requestId` renvoyé dans l’erreur, puis lire ses lignes dans `combined.log`. Une connexion refusée vers Local REST API ressemble à ceci (exemple synthétique) :

```json
{"level":"error","message":"Runtime error event.","operation":"ObsidianAPI_checkStatus","toolName":"obsidian_read_note","routeClass":"status","method":"GET","errorClass":"upstream_unreachable","requestId":"<uuid>","timestamp":"<heure d’émission>"}
```

Événements répétés : une boucle de longue durée qui réutilise un même contexte de requête (une sonde, une relance) écrivait le même événement aussi longtemps qu’elle tournait. Les événements identiques d’une même requête dans `MCP_LOG_DEDUPE_WINDOW_MS` sont maintenant écrits une seule fois, et une ligne `log_events_suppressed` ultérieure porte le compte. Les événements de requêtes différentes ne sont jamais réunis : un identifiant de requête figurant dans une erreur renvoie toujours à sa propre ligne.

### Supervision du backend

Rien ne surveille le backend après son démarrage, et un backend lancé par un client ou un tunnel s’arrête avec lui. [`scripts/supervise-backend.ps1`](scripts/supervise-backend.ps1) maintient le backend HTTP partagé en marche de façon autonome ; voir [Supervision du backend](docs/backend-supervision.fr.md).

### Clore les opérations incertaines

1. Installer le Bridge et le MCP de la même release, relancer Obsidian puis le
   backend.
2. Dans Obsidian, réglages de l'Atomic Write Bridge, activer **Exiger un jeton
   de fence pour toute écriture** (refuse les écritures des anciens clients MCP)
   et le laisser actif au moins 10 minutes.
3. Essai à blanc : `node scripts/close-pending-operations.mjs --launcher <launch.mjs>` ;
   lire le rapport JSON (`would_close`, refus et raisons).
4. Après accord du propriétaire : même commande avec `--apply`. Les refus ne
   sont jamais relancés automatiquement ; `closure_effect_settling` et les autres
   raisons réessayables peuvent être relancés plus tard.
5. Une note `date_preparation_unverified` se libère avec
   `obsidian_operation_close` et `datePreparationPaths` ; repli hors ligne :
   `scripts/release-date-preparation-lock.mjs`, Obsidian et backend arrêtés.
   Voir [Clôture administrative](docs/administrative-closure.fr.md).
6. `date_preparation_unverified` nomme le contrôle en échec dans
   `preparationCheck` (liste fermée, sans chemin ni valeur), aussi journalisé
   en avertissement. Les notes verrouillées avant le Bridge 0.9.2 parce que FDM
   y avait écrit leur vraie date de création, antérieure, restent verrouillées
   après la mise à jour : suivre
   [Notes verrouillées par une préparation des dates](docs/administrative-closure.fr.md#notes-verrouillées-par-une-préparation-des-dates).

### Tools MCP runtime

- `obsidian_runtime_status`
- `obsidian_runtime_maintenance`

`obsidian_runtime_status` est aussi le doctor canonique en lecture seule. Son
`capabilityManifest` versionné sépare la découvrabilité de l’outil, la
disponibilité du backend et l’autorisation, puis retourne un code de cause
stable et une prochaine action sûre. Il ne répare jamais le runtime et
n’accorde aucune capacité. Voir le
[Doctor des capacités runtime](docs/capability-doctor.fr.md).

Actions de maintenance supportées :

- `integrity_check`
- `run_maintenance` (checkpoint, `VACUUM`, `ANALYZE` ; lourd)
- `checkpoint_wal` (checkpoint WAL non destructif, sans `VACUUM` ; renvoie la taille du WAL avant/après et les pages libres)
- `refresh_vault_cache`
- `refresh_semantic_cache`
- `refresh_tasks_cache`
- `refresh_all`

### Journaux d’opérations orphelins

Chaque profil d’exécution (`sha256({mode, baseUrl, vault})`) a ses propres fichiers de journal durables dans le dossier d’état. `npm run maintenance:foreign-journals` liste ceux des autres profils sans rien ouvrir, modifier ni supprimer, et signale comme candidats au déplacement ceux sans opération non terminale ; voir [suivi d’audit](docs/audit-followups-20261027.md#2-orphan-durable-journals). Les tests qui lancent le vrai runtime importent `scripts/test-support/isolated-state.mjs` pour n’en laisser aucun.

### Vérification automatisée locale

Le script de smoke local vérifie le runtime tel qu’il est réellement utilisé :

```bash
npm run smoke:runtime
```

Il contrôle :

- le signal de vie minimal et sans chemin de `/healthz`
- la découverte des tools via MCP HTTP
- la découverte des tools via `stdio-proxy`

`npm run smoke:headless-status`, inclus dans `npm run test:runtime`, contrôle le
statut runtime authentifié, la fraîcheur du process et la disponibilité du cache
partagé.

Pour vérifier le code avant PR ou merge :

```bash
npm run test:runtime
npm run verify:code
```

`npm run test:runtime` enchaîne :

- `npm run build`
- smoke headless readonly
- smoke hybrid sans API
- smoke hybrid avec API simulée
- smoke headless guarded
- smoke headless filesystem
- smoke HTTP health/status

`npm run verify:code` enchaîne :

- `npm audit`
- `npm run build`

Pour vérifier la supply chain, lance aussi :

```bash
npm audit signatures
```

Résultat attendu sur l’arbre de dépendances verrouillé : 0 vulnérabilité npm
connue, signatures registry vérifiées et build TypeScript réussi. Traite tout
HTTP loopback direct est supporté avec limites. Tout profil LAN ou distant reste
pilote derrière un reverse proxy TLS revu, une identité JWT/OAuth réelle, des
origins explicites, une supervision et des contrôles réseau. L’exposition
publique directe du processus Node n’est pas supportée ; `0.0.0.0` ne constitue
pas une frontière de déploiement.

Ensuite, redémarre le backend si le build vient de modifier `dist`, puis lance :

```bash
npm run smoke:runtime
```

Le smoke échoue volontairement si le process backend est plus vieux que les fichiers `dist`.

## Setup Codex minimal

Codex doit pointer vers :

```toml
[mcp_servers.optimike-obsidian-mcp-stdio]
command = "node"
args = ["/path/to/optimike-obsidian-mcp/dist/stdio-proxy.js"]

[mcp_servers.optimike-obsidian-mcp-stdio.env]
# Optionnel : chemin absolu vers un JSON external-roots local à la machine
MCP_EXTERNAL_ROOTS_FILE = "/home/vous/.config/optimike/external-roots.json"
```

Variables importantes :

- `MCP_HTTP_HOST`
- `MCP_HTTP_PORT`
- `MCP_PROXY_START_TIMEOUT_MS`
- `OBSIDIAN_VAULT`
- `SMART_ENV_DIR`
- `SMART_ENV_GENERATION_POINTER` et `SMART_ENV_QUERY_FINGERPRINT` pour un [index sémantique externe](docs/semantic-vector-cache-encoding.md#external-smart-env-v3-generations) optionnel, à configurer sur le backend
- `OBSIDIAN_BASE_URL`
- `OBSIDIAN_API_KEY`
- `MCP_EXTERNAL_ROOTS_FILE`
- `MCP_VAULT_INSTRUCTIONS` : mode de ce client pour les fichiers `AGENTS.md` du coffre. `advise` (défaut) ou `off` pour un agent lancé à la racine du coffre, qui lit lui-même le fichier racine ; `enforce` pour un agent qui ne voit le coffre que par MCP. Le proxy l’envoie à chaque requête et ne le transmet jamais au backend qu’il démarre. Voir [instructions d’agent du coffre](docs/vault-instructions.fr.md).

Comportement de démarrage recommandé :

```toml
OBSIDIAN_STARTUP_BLOCKING = "false"
```

Ça garde le démarrage de Codex réactif pendant que le health check du backend finit en arrière-plan.

## Runbook des racines documentaires externes

Les racines externes forment une frontière optionnelle, default-deny et en
lecture seule pour des fichiers qui restent légitimement hors du coffre. Elles
ne sont ni un index externe, ni un moteur de synchronisation, ni une sauvegarde.

1. Copier `docs/external-roots.example.json` vers un chemin local à la machine,
   hors du dépôt.
2. Configurer les identifiants logiques, capacités, politiques include/exclude
   et limites. Ne jamais committer le vrai fichier.
3. Définir son chemin absolu dans `MCP_EXTERNAL_ROOTS_FILE` sur le processus
   `dist/stdio-proxy.js`.
4. Redémarrer le processus MCP. La configuration n’est pas rechargée à chaud.
5. Vérifier `external_runtime_status`, `external_roots_list`, un listing borné,
   une lecture UTF-8 et, seulement si nécessaire, un handoff explicite.

Pour le schéma complet, les exemples Windows et Unix, la compatibilité client,
le cycle de sécurité, le rollback, les niveaux de smoke test et le dépannage,
voir
[Racines documentaires externes — configuration et exploitation](docs/external-roots-setup.fr.md).

Pour désactiver la fonction, retirer `MCP_EXTERNAL_ROOTS_FILE`, redémarrer et
confirmer que `external_runtime_status` indique `enabled: false`. Cette opération
ne modifie aucun document source.

## Dépannage

### La recherche sémantique échoue

Vérifie :

- `SMART_ENV_DIR` ou le [pointeur et l’empreinte de la génération externe](docs/semantic-vector-cache-encoding.md#external-smart-env-v3-generations)
- la disponibilité du provider d’embedding
- l’état runtime via `obsidian_runtime_status`

En mode externe, le fichier UTF-8 `CURRENT` contient un identifiant comme
`g42` suivi d’un unique retour à la ligne LF ou CRLF. Un BOM UTF-8 est accepté.
Le serveur lit `generations/g42` à côté du pointeur. Préparer la
génération complète sur le même volume, puis remplacer le pointeur par
renommage atomique. Garder la génération précédente immuable et lisible
jusqu’à la fin des requêtes qui ont pu la sélectionner. Si le pointeur,
l’index ou l’empreinte est invalide, la recherche est indisponible.

### Les résultats Tasks semblent stale

Lance :

- `obsidian_runtime_maintenance` avec `refresh_tasks_cache`

### Les notes se lisent mais les mises à jour live échouent

État probable :

- mode dégradé lecture actif
- Obsidian REST down ou injoignable

Vérifie :

- `OBSIDIAN_BASE_URL`
- le plugin Local REST API
- `obsidian_runtime_status`

### Un agent affirme qu’Operon n’est pas chargé

Inspecter d’abord le profil d’outils stdio. Sans profil explicite, le proxy
choisit `standard`, qui n’expose volontairement aucun outil `operon_*`. Cette
absence ne prouve pas que le plugin Obsidian est désactivé. Utiliser
`--tool-profile tasks` ou `MCP_TOOL_PROFILE=tasks` pour un client centré sur les
tâches, reconnecter le client MCP, puis appeler `operon_status` et
`operon_get_configuration`. Démarrer Obsidian après Codex reste supporté : les
outils choisis par `tasks` demeurent visibles et renvoient un état structuré
indisponible ou stale jusqu’au rafraîchissement du Bridge live.

### Un HTTP 503 ferme des appels stdio sans rapport

Ce défaut du proxy a été corrigé après la 3.0.0. Vérifier le candidat avec :

```bash
npm run test:stdio-proxy-reliability
```

La fixture déterministe impose l’échec indépendant des appels `503`, maintient
les lectures sœurs admises, sérialise la reconnexion de session, draine la
génération retirée, rejoue une seule fois une rupture réseau de lecture prouvée
et ne rejoue jamais une mutation dont l’issue réseau est ambiguë.

Le gate live est plus strict. Construire et démarrer d’abord le backend dédié,
puis lancer directement le client sans reconstruire le `dist` actif :

```bash
OBSIDIAN_STDIO_BACKPRESSURE_CANARY_PATH="chemin/vers/note-jetable-ou-non-sensible.md" \
MCP_HTTP_PORT=39117 \
node scripts/smoke-stdio-backpressure-live.mjs
```

Le cibler sur un backend temporaire dédié en `readonly`, avec journaux uniques
et limites d’admission basses. Il doit observer un refus d’admission exact,
zéro appel frère `Connection closed`, puis une lecture suivante réussie. Un
`503` générique ou un rate-limit `429` fait échouer le gate ; ce dernier peut
persister 15 minutes pour une identité de développement partagée.
Le canary exige que ce backend existe et ne démarre jamais un remplacement
détaché. Après le run, arrêter le processus suivi, vérifier que le port est
libre et supprimer son état temporaire privé.

### La mémoire grimpe trop

Vérifie :

- que les clients pointent vers `dist/stdio-proxy.js` et non `dist/index.js`
- la limite du cache chaud via `OBSIDIAN_CONTENT_HOT_CACHE_LIMIT`
- qu’un ancien backend MCP ne tourne pas encore

## Modèle mental recommandé

Pense au serveur comme :

- une seule surface MCP
- un seul backend réutilisable
- un seul état local persisté
- un provider sémantique live en option

C’est la forme visée du produit.

## Documentation complémentaire

- Hub documentaire : [docs/README.fr.md](docs/README.fr.md)
- Vue produit et installation : [README.fr.md](README.fr.md)
- Sécurité et frontière de déploiement : [SECURITY.fr.md](SECURITY.fr.md)
- Matrice des capacités par mode : [docs/runtime-capability-matrix.fr.md](docs/runtime-capability-matrix.fr.md)
- Profil serveur headless dédié : [docs/headless-server-profile.fr.md](docs/headless-server-profile.fr.md)
- Notes de version : [docs/releases/](docs/releases/)
- Guide de routage agent : [docs/mcp-routing-guide.fr.md](docs/mcp-routing-guide.fr.md)
- Racines externes et handoff : [docs/external-roots-setup.fr.md](docs/external-roots-setup.fr.md)
- Guide d’exploitation anglais : [OPERATIONS.md](OPERATIONS.md)


### Pins et mise à jour par lot (Developer API V1)

`operon_set_pinned` reçoit `operonId`, `expectedRevision`, `pinned` booléen et `idempotencyKey`. Le Bridge ouvre à la première utilisation une session distincte (`tasks.read`, `tasks.pinned.preview`, `tasks.pinned.apply`). Le refus `capability_pending_approval` demande d'approuver ces capacités dans les réglages Operon ; les lectures et écritures existantes restent disponibles. Le pin vit dans les données du plugin et est vérifié par le postflight natif ; le filtre sauvegardé reste la voie de lecture des pins.

`operon_update_tasks` reçoit 2 à 64 `items` distincts (`operonId`, `expectedRevision`, `patch`). Les patches gérés suivent les règles de `operon_update_task`, sans propriétés libres, date planifiée, relations ni récurrence. Un seul plan `update-batch` utilise les autorisations `tasks.update.*` existantes. Une révision périmée refuse tout le plan avant apply ; `afterTasks` contient chaque cible après succès. Un résultat partiel ou incertain exige la récupération du même plan.

Les deux outils figurent dans les profils tasks et operational. `dryRun` vaut `true` par défaut ; employer une clé différente pour le dry-run et l'apply (`idempotency_key_reused` sinon). Les règles d'écriture et les instructions du coffre s'appliquent à tous les IDs cibles.
