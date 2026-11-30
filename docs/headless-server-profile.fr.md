# Profil serveur headless

Version anglaise : [headless-server-profile.md](headless-server-profile.md)

Documentation liée : [Pilote Linux headless multi-client](headless-multiclient-pilot.fr.md)

Docs liées : [README](../README.fr.md), [Guide d’exploitation](../OPERATIONS.fr.md), [Matrice des capacités runtime](runtime-capability-matrix.fr.md), [Guide de routage MCP](mcp-routing-guide.fr.md)

Ce profil sert à valider un serveur dédié ou une copie Sync. Il garde une posture stable : lecture seule d’abord, écritures guarded seulement après preuve du profil en lecture seule.

## Liens filesystem facultatifs

Définir `OBSIDIAN_HEADLESS_LINK_INDEX=true` en mode `headless-readonly` pour
exposer `obsidian_note_links` quand le cache filesystem partagé est activé.
Une fois le cache prêt, un seul worker analyse l'inventaire à la fois. Les
appels simultanés identiques partagent le résultat. Jusqu'à huit demandes
distinctes peuvent être prises en charge, demande active comprise. La note
demandée est analysée en premier. Une note du dossier source l'emporte sur les
homonymes. Les liens ambigus et les pièces jointes sont signalés à part des liens cassés.
Le worker cherche dans le dossier source, à la racine et ailleurs dans le coffre,
sans tenir compte de la casse. En cas de doublon global, il retient le chemin
le plus court. Il lit au plus 32 768 entrées et ignore les liens symboliques,
.git et .obsidian. Une recherche incomplète donne une cible non indexée.
Un point dans le nom ne suffit pas. Les ancres et la fraîcheur sur disque restent
inconnues.

L'inventaire accepte jusqu'à 12 000 notes Markdown et 2 Mio de chemins. Au-delà,
`link_snapshot_capacity` renvoie `retryable: false`. Réduire le périmètre du
cache avant de relancer. Le worker limite l'analyse à 128 Mio de texte, 2 Mio par
note et 65 536 références. La réponse signale toute couverture partielle.
Le worker dispose de huit secondes et de 96 Mio pour l'ancienne génération V8.
Un délai dépassé ne se réessaie pas à périmètre identique.
Il ne persiste pas d'index.

Le réglage est désactivé par défaut. L'outil Desktop et les autres modes
gardent leur comportement.

## Contrat

- Utiliser un vault dédié ou copié, pas le vault Desktop vivant.
- Garder Obsidian Headless Sync en `pull-only` pour la première validation serveur.
- Garder Optimike MCP en `headless-readonly` tant que list/read/search/tasks/Bases/status ne sont pas verts.
- Garder le cache MCP hors du vault synchronisé.
- Utiliser les exclusions pour le bruit opérationnel, sans prétendre qu’elles bloquent les téléchargements Obsidian Sync.
- Ne pas promettre la parité Desktop. Move/delete, tags frontmatter ou inline, batch frontmatter, écritures Bases minimales, validation de format et helpers Canvas minimaux existent comme fonctions filesystem/locales bornées, pas comme comportement Obsidian Desktop.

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
