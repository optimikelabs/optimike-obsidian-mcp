# Profils de surface d’outils

Version anglaise : [tool-surface-profiles.md](tool-surface-profiles.md)

Optimike Obsidian MCP sépare deux contrats indépendants :

- le **mode runtime** contrôle ce que le backend peut fournir en sécurité (`live`, `hybrid`, `headless-readonly`, `headless-guarded`, `headless-filesystem`) ;
- le **profil d’outils** contrôle ce qu’un client MCP peut découvrir et appeler avant `tools/list`.

Les profils réduisent le volume des schémas et l’ambiguïté de routage. Ils ne constituent pas une frontière d’autorisation : mode runtime, write policy, grants des Bridges, scopes, confirmations, CAS, idempotence et règles de récupération restent autoritaires.

## Profils publics

| Profil      | Usage visé                                                              | Surface complète live/hybrid |
| ----------- | ----------------------------------------------------------------------- | ---------------------------: |
| `standard`  | Lecture/recherche générale, travail courant gouverné Note/Frontmatter et réglages gouvernés des Bases (filtres, tris, vues) |                    39 outils |
| `authoring` | `standard` + tags, authoring Bases borné/formules et authoring Canvas   |                    59 outils |
| `tasks`     | Compatibilité Markdown Tasks + contrat MCP Operon live complet          |                    38 outils |
| `operational` | Usage courant complet, préférence gouvernée | 102 outils |
| `full`      | Surface complète/admin explicite du runtime actif                       |                    109 outils |

Les tailles ci-dessus excluent les trois outils optionnels d’assets : la configuration locale actuelle expose 105 outils operational et 112 full. Le lanceur local configure explicitement operational ; le défaut générique du paquet reste standard.

Ces nombres sont des projections du registre actuel et peuvent être plus faibles dans les runtimes restreints. `full` signifie tous les outils structurellement enregistrés par le runtime actif, pas toujours 109 outils. Le registre canonique couvre 117 noms uniques entre tous les runtimes, dont cinq n’existent qu’en `headless-filesystem`. Le cockpit des opérations est live-only car il lit les journaux gouvernés possédés par le processus ; sa visibilité ne remplace jamais un grant d’écriture.

`obsidian_note_links` est limité à `live` / `hybrid-live` : sa sémantique vient du `MetadataCache` public d’Obsidian Desktop. Les profils dégradés et headless l’omettent plutôt que de simuler le graphe depuis l’état filesystem.

L'[évaluation P6 du routage](tool-routing-evaluation-p6.fr.md) mesure ces
surfaces depuis les schémas `tools/list` réels et une baseline versionnée de 31
cas. Sa décision 3.8 conservait les quatre définitions de profils sur l’union
historique de 60 outils authoring/tasks. M3 la portait à 64 ; le candidat M2–M5
compte désormais 70 outils dans cette union. Ces nombres sont des projections
du registre, pas une nouvelle campagne LLM.

Le déplacement natif, la création durable et le patch d’une row Base exposent
seulement plan/apply/status. Aucun recover artificiel ni replay aveugle n’est
ajouté. Les familles remplacement, texte, Frontmatter, formules Base et Canvas
conservent leur cycle de quatre outils.

## Noms réservés à la compatibilité

Les profils modernes excluent volontairement les voies de compatibilité qui ajouteraient une décision au modèle sans apporter une capacité normale distincte.

La recherche sémantique utilise un seul nom canonique :

```text
smart_semantic_search
```

Les anciens alias `smart_search` et `smart-search` ont été physiquement supprimés en 3.0. Les clients existants doivent appeler `smart_semantic_search`.

`bases_upsert_config` reste réservé à `full`. Il remplace une configuration Base complète et n’est pas un fallback de l’édition gouvernée des formules. `standard` corrige une Base existante avec la famille gouvernée `bases_config_patch_*`. `authoring` ajoute `bases_create`, `bases_upsert_rows` et les familles gouvernées complètes `bases_formula_patch_*` et `bases_rows_patch_*`. Cette dernière modifie une row existante et ne remplace pas le contrat batch direct.

## Familles gouvernées

Les profils filtrés exposent une famille gouvernée lorsque son cycle déclaré est complet. Les familles historiques à quatre outils suivent :

```text
plan → apply → status → recover
```

Cela vaut pour le remplacement de Note, le patch texte du corps Markdown, la
projection Frontmatter, les formules Bases et le patch de graphe Canvas.

L’enregistrement est incrémental dans la factory serveur. Dans les profils filtrés, une famille reste masquée jusqu’à l’arrivée de tous ses membres déclarés : trois pour move/create/rows, quatre pour les anciennes familles. Le fallback direct légitime reste visible jusqu’à la réconciliation. La compilation statique rejette un cycle déclaré incomplet. Le profil administratif explicite `full` conserve sa surface sans suppression ; ce n’est pas une autorisation d’appeler une famille partiellement enregistrée.

Un profil ne modifie jamais le contenu scellé du plan, les journaux, l’idempotence, le binding backend ni l’autorité de récupération. Un plan durable peut être inspecté depuis une autre session exposant sa famille, sous réserve des politiques runtime et d’écriture/sécurité habituelles. La récupération n’existe que pour les familles qui définissent réellement une opération recover.

## Canonique et fallback direct

Les profils modernes ne masquent une voie directe que lorsque la famille gouvernée correspondante est structurellement complète dans le runtime courant.

- `live` / `hybrid` live : exposer `obsidian_frontmatter_patch_{plan,apply,status,recover}` et masquer `obsidian_manage_frontmatter` ;
- `live` / `hybrid` live : exposer `obsidian_text_patch_{plan,apply,status,recover}` et masquer `obsidian_update_note` / `obsidian_search_replace` seulement lorsque le quartet est complet ;
- `headless-guarded` / `headless-filesystem` : la famille Frontmatter gouvernée est absente, donc `obsidian_manage_frontmatter` reste le fallback borné ;
- dans ces deux modes, `obsidian_search_replace` écrit directement dans la note, sans plan, et cette écriture ne s’annule pas avec `obsidian_undo_*`. `MCP_WRITE_MODE=readonly` la refuse ;
- les helpers Canvas directs de `headless-filesystem` restent disponibles uniquement lorsque la famille Canvas live gouvernée est structurellement absente ;
- `bases_upsert_config` n’est jamais un fallback de formule et reste réservé à `full`.

`full` n’applique jamais cette suppression au profit de la voie canonique.

## Sélection en stdio

Le défaut de la 3.0 est `standard` lorsqu’aucun profil n’est indiqué.

Le profil est fixé pour toute la durée de vie d’un proxy stdio. Démarrer
Obsidian après Codex n’ajoute pas les outils exclus par le profil choisi.
L’absence de `operon_*` dans une session `standard` signifie donc « non exposé
par ce profil », pas « le plugin Operon n’est pas chargé ». Utiliser `tasks`
pour une session centrée sur les tâches : ses outils Operon restent découvrables
si Desktop ou le Bridge est momentanément indisponible et renvoient un état
structuré indisponible ou stale jusqu’au rafraîchissement du contrat live par
`operon_status`.

```bash
node dist/stdio-proxy.js --tool-profile standard
```

ou :

```bash
MCP_TOOL_PROFILE=standard node dist/stdio-proxy.js
```

`--tool-profile` prévaut sur `MCP_TOOL_PROFILE`. Une valeur inconnue, vide ou répétée échoue fermé au lieu de retomber sur `standard`.

Le proxy stdio applique le profil par client. Lorsqu’il démarre le backend HTTP partagé, il le démarre explicitement en `full`, puis filtre `tools/list` et `tools/call` pour son client. Un outil local du proxy masqué n’est donc pas appelable en connaissant simplement son nom.

## Sélection en HTTP

Le serveur expose des routes de profil immuables :

```text
/mcp              → standard (défaut 3.0)
/mcp/standard     → standard
/mcp/authoring    → authoring
/mcp/tasks        → tasks
/mcp/full         → full
```

Une session est liée à son identité vérifiée et à son profil. Un `sessionId` créé sur `/mcp/standard` ne peut pas être réutilisé sur `/mcp/full`, y compris pour POST, GET ou DELETE. Un mismatch de profil utilise la même posture générique « session invalide/expirée » qu’un mismatch d’identité.

Le contexte de profil est limité à la requête pendant la création du `McpServer` de la session ; plusieurs profils peuvent coexister sur un même backend sans mutation d’un profil global de processus.

## Installé par `setup`

Un serveur installé avec `npx -y optimike-obsidian-mcp@latest setup` n’offre que les outils `standard`, quels que soient l’adresse et l’environnement. Pour un autre profil, [installez-le à la main](getting-started.fr.md).

## Limiter l’exposition aux outils qualifiés

Définissez `MCP_TOOL_ALLOWLIST` avec les noms exacts des outils, séparés par des
virgules. Par exemple, pour exposer uniquement la lecture de notes et l’état du
serveur en mode headless :

```bash
MCP_TOOL_ALLOWLIST=obsidian_read_note,obsidian_runtime_status node dist/index.js
```

Les espaces autour des noms et les noms inconnus sont ignorés, sans erreur.
Une variable absente ou vide conserve le comportement habituel du profil.
Un outil doit être enregistré, sélectionné par le profil courant et présent
dans la liste. Avec `full`, tous les outils enregistrés sont candidats. Les
outils exclus disparaissent de `tools/list` et leurs appels directs via
`tools/call` sont refusés.

Sur le serveur en mode sans Obsidian, un appel fondé sur un catalogue périmé
peut renvoyer ces refus via MCP direct ou le proxy stdio.

| `reasonCode` | Action du client |
| --- | --- |
| `tool_not_exposed` | Actualiser `tools/list` et choisir un outil disponible. |
| `tool_requires_obsidian` | Ouvrir Obsidian Desktop, se connecter au runtime live et actualiser `tools/list`. |
| `tool_unknown` | Actualiser `tools/list` et vérifier le nom de l’outil. |

Ces refus au niveau de l’outil portent `retryable: false`. Avec le protocole
historique, les champs figurent dans `error.details`, avec le code
`SERVICE_UNAVAILABLE` pour un outil connu et `NOT_FOUND` pour un outil
inconnu. Avec le protocole moderne, en mode live comme sans Obsidian, le
refus est une erreur JSON-RPC `-32602` dont `error.data` porte les champs,
et non un résultat d’outil marqué `isError`. En mode live,
`tool_not_exposed` s’applique aussi aux outils masqués par le profil ou la
liste d’autorisation.

En mode sans Obsidian et en lecture seule, activer l’index de liens avec un
cache sur disque permet aussi d’utiliser `obsidian_note_links` sur les
surfaces qui l’exposent. Côté Operon, un outil disponible peut renvoyer
`operon_filesystem_desktop_required` (#353) au niveau de l’opération. Ce code
indique que l’opération exige Desktop alors que l’outil est accessible.

Dans tous les modes, un appel dont les arguments ne respectent pas le schéma
d’entrée de l’outil (champ obligatoire absent, type ou valeur invalide)
renvoie `VALIDATION_ERROR` avec `reasonCode: "invalid_tool_arguments"` et
`validationIssues`. Chaque problème donne le chemin du champ `path` (les clés
d’objets libres et les indices de listes apparaissent en `*`) et un `message`
fermé : `Required` pour un champ absent, un message tiré d’une liste fermée de
messages écrits par les auteurs (aujourd’hui les messages d’entrée Operon, comme
`Operon ids must contain exactly seven lowercase letters or digits.`), sinon
`Invalid value for this field.`. Tout autre message du schéma, même écrit par
les auteurs (par exemple une longueur minimale de requête), est remplacé par ce
texte générique, car un message de schéma peut reprendre la valeur reçue. Les
valeurs reçues ne sont jamais renvoyées. Corriger les arguments plutôt que relancer le même appel.

En mode sans Obsidian, `obsidian_runtime_status` indique
`local_rest_not_used_headless` pour Local REST dans le manifeste des
capacités. Le serveur ne sonde pas Local REST et ne demande aucune configuration.

Définissez la variable dans le processus serveur pour restreindre le stdio
direct et toutes les routes de profil HTTP. Lorsqu’il se connecte à un backend
déjà démarré, le proxy stdio s’appuie sur le profil calculé à partir de
l’inventaire complet des outils enregistrés, puis applique sa propre liste aux
outils exposés par le backend. Un outil local absent du catalogue final renvoie
`tool_not_exposed`. Un backend démarré par le proxy hérite de la variable.

Le proxy actualise le catalogue effectif avant de traiter un appel. Un
enregistrement tardif peut donc changer les outils appelables sans
actualisation côté client. Avec une liste non vide, les descriptions des
outils et de leurs schémas, les consignes de connexion, le guide de routage,
les recommandations du statut du runtime et les refus liés aux consignes
de coffre ne citent que les outils du catalogue effectif. Si les consignes
de coffre sont imposées et que leur outil de lecture est masqué, les
écritures qui requièrent ces consignes ne peuvent pas être planifiées sur
cette surface.

Avec une liste blanche active, une publication Skills en protocole moderne
est masquée si un nom de son tableau facultatif `requiredTools` est absent du
catalogue effectif. Le contrôle s’applique au listage et à la consultation
des métadonnées. Une ressource partagée avec une Skill éligible reste
lisible via son manifeste, y compris si cette publication est accessible
uniquement par URI (`listed: false`). Déclarez dans la configuration de
publication les outils indispensables à l’exécution de la Skill. Les mentions
historiques et les options proposées dans son texte restent libres. Une
liste absente ou vide conserve la politique de publication par profil.
Choisissez des outils dont vous avez qualifié le comportement dans votre
environnement d’exécution.

## Contrat serveur, optimisation client

Le profil serveur est le contrat portable. Un client peut encore réduire ou différer cette surface, mais ne devient jamais la source de vérité d’Optimike.

Mécanismes clients optionnels :

- Codex : `enabled_tools` / `disabled_tools` ;
- Gemini CLI : `includeTools` / `excludeTools` ;
- Claude Code : tool search / chargement MCP différé ; une sélection de points
  d’entrée (lectures de notes, de Bases et de canvas, outils gouvernés `*_plan`,
  outils de tâches Operon) porte un court `_meta["anthropic/searchHint"]` avec
  les mots d’usage absents de leur nom, que les autres clients ignorent. Les
  instructions du serveur commencent par une phrase qui demande au client de
  mettre le mot `obsidian` dans ses recherches d’outils : à côté d’autres
  serveurs dont les outils portent les mêmes verbes (`add_note`, `update_task`),
  ce mot peut faire passer les outils de ce serveur devant les leurs. Il
  correspond au nom configuré du serveur (y garder `obsidian`, comme dans le nom
  documenté `optimike-obsidian-mcp-stdio`) et aux noms d’outils `obsidian_*` ;
  sous un autre nom de serveur, `operon_*`, `bases_*` et `smart_semantic_search`
  n’y correspondent plus par leur nom (au mieux par leur description, qui pèse
  bien moins), et un serveur concurrent dont le nom contient
  `obsidian` en profite aussi ;
- Hermes Agent : filtres include/exclude ;
- OpenClaw : `toolFilter.include` / `toolFilter.exclude`.

Ces mécanismes peuvent évoluer indépendamment. Choisir d’abord un profil Optimike, puis utiliser le filtrage client uniquement comme optimisation supplémentaire.

## Migration depuis la 2.10

La 3.0 introduit deux ruptures volontaires :

- un profil stdio non indiqué et `/mcp` sans qualificatif sélectionnent désormais `standard` ;
- `smart_search` et `smart-search` n’existent plus ; utiliser `smart_semantic_search`.

Les clients qui ont réellement besoin de l’administration, des racines externes ou d’outils spécialisés doivent demander explicitement `MCP_TOOL_PROFILE=full`, `--tool-profile full` ou `/mcp/full`. Le profil contrôle toujours la découverte, pas l’autorisation.


## Profil operational — usage courant complet

`operational` garde les fonctions utiles de `full` : Operon, documents externes, diagnostics, import d’assets et fonctions directes distinctes. Dans un runtime live, il masque `obsidian_update_note`, `obsidian_search_replace`, `obsidian_manage_frontmatter` et `obsidian_delete_note` quand leurs familles gouvernées sont complètes ; la suppression passe par `obsidian_note_delete_plan`/`apply`/`status` ([suppression gouvernée](governed-note-delete.md)). `obsidian_undo_plan`/`apply`/`status` figurent dans `standard`, `authoring`, `operational` et `full`, seulement en mode live et tant que les anciens textes sont gardés ([annuler](undo.fr.md)). `obsidian_get_frontmatter` est une lecture de clé dédiée, sans paramètres de mutation. Les lots `bases_upsert_rows` et les opérations composites/inline sur les tags gardent leurs contrats propres ; pour les tags YAML, préférer la projection frontmatter gouvernée. Le remplacement historique de document entier `bases_upsert_config` reste réservé à `full`, comme `external_move_apply`/`external_move_rollback`, qui ne peuvent rendre que le refus « non pris en charge » ; la paire `external_move_plan`/`external_move_status` reste visible et sert seulement au diagnostic.

En lecture via Local REST, `obsidian_read_note` avec `format: "json"` et `obsidian_get_frontmatter` comparent les propriétés en cache au YAML reçu dans la même réponse. En cas d’écart, les deux outils renvoient les valeurs du Markdown et ajoutent `metadataCacheStale: { keys: [...] }` avec les clés ajoutées, supprimées ou modifiées. Le signal se trouve dans `content` pour la note en JSON et à la racine de la réponse pour la lecture d’une clé. Les dates restent des chaînes. Si le YAML est illisible, les outils conservent les propriétés fournies par REST et omettent le signal. La comparaison se fait sans requête REST supplémentaire, sans réindexation dans Obsidian et sans correction des résultats de Bases.

Le profil compte 102 outils live avec cache, contre 109 dans `full`, hors publication optionnelle de trois outils d’assets. `/mcp/operational` et `--tool-profile operational` le sélectionnent. `full` conserve la compatibilité et ses anciens outils ; aucun droit ou contrat de mutation n’est étendu. Une famille structurellement absente peut laisser un fallback borné disponible dans un runtime dédié ; un conflit, une panne du Bridge ou un effet incertain dans un runtime gouverné n’autorise jamais de basculer vers une écriture directe.

Les publications de Skills déjà explicitement autorisées pour `full` restent visibles dans `operational`, avec les mêmes racines, chemins et contrôles ; les cursors restent liés au profil. Les autres profils ne changent pas de politique. Le choix stdio reste fixe pendant la vie du proxy : une session déjà ouverte peut nécessiter une reconnexion pour son nouveau catalogue.

Le corpus de routage conserve ses 31 cas initiaux et ajoute quatre cas operational : ajout gouverné, contrôle d’un résultat incertain, lecture de clé et plan combiné corps/YAML. La validation de fixtures hors ligne ne mesure pas le comportement d’un modèle.
