# Optimike Obsidian MCP

[![Dernière version](https://img.shields.io/github/v/release/optimikelabs/optimike-obsidian-mcp?display_name=tag&sort=semver)](https://github.com/optimikelabs/optimike-obsidian-mcp/releases/latest)

English version: [README.md](README.md) · [Hub documentaire](docs/README.fr.md) · [Exploitation](OPERATIONS.fr.md) · [Sécurité](SECURITY.fr.md)

![Vue d’ensemble d’Optimike Obsidian MCP entre clients agentiques, Obsidian et documents externes gouvernés](docs/assets/readme/overview.fr.svg)

Optimike Obsidian MCP fournit aux clients MCP une surface opérationnelle gouvernée au-dessus d’un coffre Obsidian : opérations Desktop live, modes headless résilients, Tasks et Operon, Bases et Canvas, recherche sémantique, observabilité runtime et accès borné à des documents externes configurés. L’historique des versions se trouve dans le [changelog](CHANGELOG.md) et les [notes de version](docs/releases/).

## Ce que ça change pour vous

Lire un coffre, n’importe quelle connexion le fait. Optimike Obsidian MCP sert quand votre IA écrit dedans : vous pouvez lui confier le coffre sans relire derrière elle.

| Vous voulez… | Ce que fait le MCP |
| --- | --- |
| Valider avant que l’IA écrive | Elle prépare un plan ; ce qui s’écrit est exactement ce que vous avez validé, puis c’est vérifié. Si la connexion coupe, l’écriture n’est pas rejouée à l’aveugle. |
| Continuer à écrire pendant qu’elle travaille | Pour un remplacement complet, l’agent peut transmettre l’empreinte de sa lecture initiale afin que le plan soit refusé si la note a changé. Une modification après le plan bloque aussi l’écriture. |
| Garder vos Bases, liens et tâches justes | Propriétés au format d’Obsidian, déplacements par Obsidian, suppression vers la corbeille, tâches Operon par Operon. |
| Que vos règles s’appliquent | Avant chaque écriture, l’IA est renvoyée vers les `AGENTS.md` qui s’appliquent, depuis Claude, ChatGPT ou Codex ; un mode strict refuse l’écriture tant qu’elle ne les a pas lus. |
| Trouver le bon passage | La recherche par le sens renvoie le passage qui répond, avec ses lignes. |

Ces garanties s’appliquent aux écritures gouvernées : Obsidian ouvert et le plugin Atomic Write Bridge, dont les écritures restent fermées tant que vous ne les ouvrez pas dans ses réglages. Si votre IA ne fait que lire votre coffre, un accès aux fichiers ou un MCP plus léger suffit.

## Carte des capacités

| Domaine                 | Ce que fournit le MCP                                                           | Dépendance principale                                |
| ----------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Notes                   | Lecture/recherche/éditions directes + opérations gouvernées Note et Frontmatter | Coffre ; Local REST API + Atomic Write Bridge        |
| Bases et Canvas         | Requêtes, vérification des formules par le moteur d’Obsidian, écritures bornées, formules et graphes Canvas gouvernés | Bases Bridge ; Atomic Write Bridge                   |
| Tâches                  | Markdown Tasks-compatible + 27 outils Operon gouvernés                          | Operon Developer API V1 via le Bridge                |
| Recherche sémantique    | Recherche dans l’index Smart Connections                                        | `.smart-env` + embedding Ollama, compatible OpenAI ou modèle intégré |
| Runtime                 | Cache SQLite partagé, santé, maintenance et modes dégradés                      | Filesystem local                                     |
| Documents externes      | Lectures/handoff default-deny + diagnostic de move local                        | Allowlist de racines                                 |
| Administration headless | Opérations métadonnées/filesystem bornées                                       | Copie ou coffre dédié                                |

Le registre canonique des outils est documenté dans [Surface des outils](docs/obsidian_mcp_tools_spec.md).

## Runtime et transport

| Besoin                                   | Runtime / transport recommandé                           |
| ---------------------------------------- | -------------------------------------------------------- |
| Agent local                              | proxy stdio                                              |
| Automatisation Obsidian Desktop          | `live` ou `hybrid`                                       |
| CI/serveur/copie synchronisée            | `headless-readonly`                                      |
| Écritures bornées sur copie/coffre dédié | `headless-guarded`, puis `headless-filesystem`           |
| HTTP sur la même machine                 | HTTP loopback authentifié                                |
| HTTP distant                             | reverse proxy TLS revu + réseau privé ; pilote seulement |

Le runtime répond à ce que le backend peut exécuter. Il ne décide pas combien d’outils le modèle doit voir.

## Profils de surface d’outils

| Besoin                                               | Profil      | Taille live/hybrid complète |
| ---------------------------------------------------- | ----------- | --------------------------: |
| Travail général, filtres, tris et vues des Bases     | `standard`  |                          39 |
| Notes, tags, Bases et Canvas                         | `authoring` |                          59 |
| Workflows Tasks / Operon                             | `tasks`     |                          38 |
| Usage courant complet, préférence gouvernée | `operational` | 102 |
| Surface complète explicite, admin et spécialisations | `full`      |                          109 |

Les tailles ci-dessus excluent les trois outils optionnels d’assets : la configuration locale actuelle expose 105 outils operational et 112 full. Le lanceur local configure explicitement operational ; le défaut générique du paquet reste standard. En 3.0, l’absence de profil sélectionne `standard`. `smart_semantic_search` est le seul nom de recherche sémantique enregistré ; les anciens alias `smart_search` et `smart-search` ont été supprimés. `full` reste disponible par opt-in explicite pour toute la surface du runtime actif. `bases_upsert_config` reste une voie de compatibilité whole-Base réservée à `full` ; l’authoring normal utilise la création/écriture de lignes bornée et la famille gouvernée des formules.

Sélectionner le profil avant `tools/list` :

```bash
node dist/stdio-proxy.js --tool-profile standard
```

Routes HTTP profilées : `/mcp/standard`, `/mcp/authoring`, `/mcp/tasks`, `/mcp/full`, `/mcp/operational`.

Le chemin `/mcp` sans qualificatif utilise désormais `standard` ; `/mcp/full` reste la route complète explicite. Voir [Profils de surface d’outils](docs/tool-surface-profiles.fr.md).

## Démarrage rapide

**Collez ceci dans Claude Code ou Codex** (Claude Desktop seul ne peut pas l’exécuter, mais il sera relié aussi). Il faut [Node.js](https://nodejs.org) 22.13 ou plus récent, dont l’installateur demande votre mot de passe administrateur, et Obsidian Desktop.

```text
Installe-moi Optimike Obsidian MCP : lance « npx -y optimike-obsidian-mcp@latest guide » et suis les instructions affichées. Si npx manque, aide-moi d’abord à installer Node.js LTS depuis https://nodejs.org.
```

Votre IA vous montre ce qui va changer, demande quel coffre relier et si elle peut y écrire, installe le serveur et les extensions, relie Claude Code, Codex et Claude Desktop, puis vérifie que tout répond. L’écriture reste coupée tant que vous n’avez pas cliqué sur **Autoriser** dans Obsidian. La page qu’elle lit est [llms-install.md](llms-install.md) (en anglais). Plus tard, collez `Mets à jour Optimike Obsidian MCP : lance « npx -y optimike-obsidian-mcp@latest update » et suis ce qui s’affiche.` Le serveur et les extensions changent ensemble : Obsidian peut recharger sa fenêtre une fois, après avoir enregistré la note ouverte. La version précédente revient seule si la vérification échoue.

**Vous préférez le faire à la main, ou depuis les sources ? Suivre [Première installation](docs/getting-started.fr.md)** : réglages d’Obsidian, serveur, extensions, interrupteurs d’écriture, Claude Desktop, Claude Code ou Codex, et une première note vérifiée.

**ChatGPT, ou Claude sur le web et au téléphone ? Suivre [Utiliser son coffre depuis ChatGPT et Claude](docs/connect-from-anywhere.fr.md)** : le tunnel d’OpenAI, ou votre propre adresse HTTPS protégée.

Depuis les sources, en bref, avec Node.js `>=22.13.0` :

```bash
git clone https://github.com/optimikelabs/optimike-obsidian-mcp.git
cd optimike-obsidian-mcp; git checkout "$(git describe --tags --abbrev=0)"  # dernière version publiée, pas main
npm install
npm run build
node dist/stdio-proxy.js --tool-profile standard
```

Binaires du package : `optimike-obsidian-mcp` (le serveur ; avec `guide`, `setup`, `update`, `rollback` ou `uninstall`, l’installateur) et `optimike-obsidian-mcp-proxy`.

Configuration Codex (`OBSIDIAN_BASE_URL` demande le serveur HTTP de Local REST API, coupé par défaut) :

```toml
[mcp_servers.optimike-obsidian-mcp-stdio]
command = "node"
args = ["/chemin/vers/optimike-obsidian-mcp/dist/stdio-proxy.js", "--tool-profile", "standard"]

[mcp_servers.optimike-obsidian-mcp-stdio.env]
OBSIDIAN_VAULT = "/chemin/vers/coffre"
OBSIDIAN_RUNTIME_MODE = "live"
OBSIDIAN_BASE_URL = "http://127.0.0.1:27123"
OBSIDIAN_API_KEY = "<cle-local-rest-api>"
```

Conserver chemins réels, clés API, journaux et configuration External Roots hors du dépôt et des contenus distribuables. Référence du tunnel pour ChatGPT : [ChatGPT via Secure MCP Tunnel](docs/chatgpt-secure-tunnel.fr.md).

## Intégrations Obsidian optionnelles

N’activer que les surfaces utilisées :

- [Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api) pour notes, métadonnées et tags en live ;
- **Bases Bridge** inclus pour Bases live et le CAS de formules gouvernées ;
- **Optimike Atomic Write Bridge** inclus pour les cycles remplacement de note, patch texte du corps, Frontmatter et Canvas `plan → apply → status → recover`, la suppression gouvernée de note, la création gouvernée de Bases et de Canvas, et l’[annulation](docs/undo.fr.md) des changements faits aux notes. Installer les Bridges de la même release que le serveur ([versions minimales](docs/installation-options.fr.md)) ;
- **Smart Connections** pour l’index sémantique local ;
- **Operon Developer API V1** et **Optimike Operon Bridge 0.9.11** pour les tâches gouvernées. Optimike MCP `3.9.1` certifie Operon officiel `3.9.3` sur Developer API V1 avec Operon CLI `1.2.0` et Local REST API `5.1.0` ; l’admission suit la [qualification proportionnée](docs/bridge-packaging.fr.md#qualification-proportionnée-des-releases), avec gate Pilot 2 au SHA exact pour les parcours modifiés ou non qualifiés. Le contrat public Developer API et la frontière task-workflow additive n’ont pas dérivé depuis `3.6.2` ; Pilot 2 vérifie preview/apply natifs, replay idempotent, refus des révisions périmées, médias typés, restauration exacte et zéro recovery en attente. Les futures releases non refusées restent `compatible-provisional` jusqu’à preuve séparée. Les trois Bridges inclus [récupèrent leurs routes Local REST après un démarrage tardif ou un rechargement](docs/bridge-lifecycle.fr.md), sans redémarrer le MCP ni modifier les autorisations d’écriture. Leur [bundle de release unique et vérifié](docs/bridge-packaging.fr.md) préserve les réglages plugin et permet un rollback clôturé.
- **Obsidian Tasks** pour le parsing Markdown Tasks-compatible.

Les mutations Operon exigent le réglage de mutation du Bridge plus :

```text
OPERON_MUTATIONS_ENABLED=true
```

Les snapshots Operon obsolètes restent read-only. Aucune route Operon ne retombe sur du Markdown brut ou des API privées. L’adoption officielle et le routage Daily/Weekly négocient leur grant additif exact au premier usage, y compris après un démarrage MCP à froid ; un grant en attente ou refusé échoue toujours fermé. Operon reste propriétaire de chaque plan opaque scellé et de sa récupération same-plan. Task Type et Task Image restent scalaires, Task Gallery reste un tableau ordonné et `__taskDataType` est read-only. Les versions certifiées/provisoires, la récupération et les gaps d’API sont détaillés dans le [Contrat MCP Operon](docs/operon-mcp-contract.fr.md) et l’[Audit CLI / Developer API](docs/operon-cli-audit.fr.md).

Operon `3.6.0` expose le plan public Task Workflow périodique uniquement sous forme de métadonnées, sans chemin de source des tâches avant apply. La canary de release sur le SHA exact négocie et prévisualise les opérations périodiques, mais saute les applies périodiques avec la raison
`public_task_source_projection_unavailable`. Cela confine la canary destructive
sans désactiver les outils runtime ; la projection publique du chemin de source reste un suivi amont non bloquant et aucune certification périodique complète n’est revendiquée. Les gates startup, adoption, médias, Frontmatter Date Manager, idempotence et restauration restent obligatoires.

## Opérations gouvernées

Les familles remplacement de note, patch texte du corps, Frontmatter, formule Base et Canvas sont exposées atomiquement :

```text
plan → apply → status → recover
```

Après timeout ou perte de transport, appeler `status` avant `recover` ; ne jamais recréer aveuglément une mutation. Les plans durables ne sont pas liés au profil qui les a créés. Quand le coffre range des règles d’agent dans `AGENTS.md`, chaque plan d’écriture liste les fichiers qui s’appliquent aux chemins qu’il écrit, et `MCP_VAULT_INSTRUCTIONS=enforce` refuse l’écriture tant que l’agent ne les a pas reçus dans leur version actuelle ; le serveur prouve qu’ils ont été servis, pas qu’ils sont respectés ([Instructions d’agent du coffre](docs/vault-instructions.fr.md)).

Si le client a perdu la référence opaque du plan, appeler `obsidian_list_pending_operations`. Ce cockpit read-only liste uniquement les reçus Obsidian gouvernés en attente ou incertains depuis les journaux déjà ouverts du runtime live, avec le `planRef` métier exact et la prochaine action sûre. Il n'expose ni cible, ni clé d'idempotence, ni contenu, ni hash, ni binding backend, et n'appelle jamais status, apply ou recovery. Voir [Cockpit des opérations en attente](docs/operation-cockpit-p5.fr.md). Les opérations incertaines que rien ne peut régler se clôturent, après revue du propriétaire, avec `obsidian_operation_close` ([Clôture administrative](docs/administrative-closure.fr.md)).

## Racines documentaires externes

Les racines externes sont désactivées par défaut. Elles forment un courtier d’autorisation, pas un index, un moteur de synchronisation ou une sauvegarde.

`external_handoff` adapte la livraison au transport :

- le stdio local retourne un `local_path` vérifié et temporaire ;
- le HTTP direct authentifié peut retourner un `http_ticket` opt-in, lié à l’identité et à usage unique ;
- aucun mode de livraison n’autorise une mutation ni ne révèle le chemin source physique.

Le stdio local expose `external_references_scan`, `external_move_plan` et
`external_move_status` pour le diagnostic d’un déplacement de fichier régulier
dans une même racine configurée. `external_move_apply`,
`external_move_rollback` et toute récupération mutante automatique sont
désactivés sur toutes les plateformes avec la raison
`native_handle_relative_mutation_unavailable`; les gates d’écriture historiques
ne peuvent pas les activer. Le profil `operational` ne liste pas ces deux points d’entrée ; `full` les garde pour les appelants qui attendent le refus stable. Les reçus redacted, le journal privé et les preuves hash/CAS restent conservés pour une future primitive auditée. Cette surface n’est pas exposée en HTTP direct et n’ajoute pas de create, replace, delete, upload ou sync générique.

Le cœur MCP n’embarque pas de moteur PDF, Office ou OCR. Le client appelant assure l’extraction binaire et vérifie taille et SHA-256.

Voir [Configuration External Roots](docs/external-roots-setup.fr.md).

## Recherche sémantique

`smart_semantic_search` est l’outil canonique. Il interroge l’index Smart Connections local. L’embedding de requête peut rester local via Ollama, utiliser un fournisseur compatible OpenAI, ou reprendre le modèle intégré de Smart Connections (BGE Micro par défaut) une fois le paquet optionnel `@huggingface/transformers` installé. Voir [embedders](README_EMBEDDERS.md). Dans tous les modes (y compris en mode `live`), `smart_semantic_search` exige un coffre local lisible (`OBSIDIAN_VAULT`, sinon erreur `semantic_vault_unavailable`) et ne renvoie que des notes Markdown existantes autorisées par la politique de lecture directe : les chemins masqués par un point ou exclus par le MCP, les liens symboliques, jonctions et liens durs, les notes supprimées et les fichiers non Markdown (y compris les fichiers `.canvas`, alors que `obsidian_read_note` les lit en mode connecté `live`) sont écartés, les fichiers liés ne fournissent plus d’extraits, et les notes suivantes remplissent les rangs libérés. Le filtre `folders` compare des segments entiers. Avec `granularity` à `sections`, l’outil renvoie les sections de titre et les paragraphes qui répondent au lieu des notes entières ; avec `both`, il classe notes et sections ensemble ; la valeur par défaut `notes` garde la forme de résultat précédente. Un résultat de section donne le `path` de la note, la `block_key` Smart Connections, le chemin de titres `headings`, les lignes `lines` `[début, fin]` (à partir de 1, bornes incluses) et le `score` ; avec `with_snippets`, `snippet` contient ces lignes (1 200 caractères au plus). Les sections utilisent les vecteurs de blocs que Smart Connections calcule déjà pour le modèle actif (`.smart-env/smart_blocks/<empreinte du modèle>`) ; les blocs de frontmatter ne sont pas cherchés, et les filtres `folders` et `tags` s’appliquent à la note de chaque section. Avant de répondre, le serveur compare chaque section à la note telle qu’elle est maintenant : `lines_verified: true` signifie que le serveur a retrouvé une plage de lignes actuelle dont le hash 32 bits correspond à celui de la section indexée, éventuellement à un nouvel emplacement si une modification plus haut l’a déplacée. Avec `false`, le serveur renvoie la plage indexée sans extrait : la plage actuelle peut être indisponible, ne présenter aucune concordance de hash ou ne pas avoir été retrouvée dans le budget de recherche. Un coffre sans vecteurs de blocs pour le modèle actif répond `semantic_sections_unavailable`. Sans magasin Smart Connections (`SMART_ENV_DIR` non réglé, ou aucun vecteur utilisable), la recherche refuse avec `semantic_index_unavailable`, dont le message dit ce qui manque.

Voir [Exploitation](OPERATIONS.fr.md) pour les providers et le cache, et le [producteur d’index autonome](docs/semantic-index-producer.fr.md) pour l’indexation sur demande.

## Validation

```bash
npm run build
npm run test:runtime
npm run test:governed-note-replace-mcp
npm run check:operon
npm run test:external-roots
npm run test:docs
npm run test:package
npm run audit:production
```

Les suites runtime utilisent des coffres jetables et s’exécutent en CI Linux/Windows.

## Documentation

- [Choix d’installation](docs/installation-options.fr.md) : profil, quota HTTP partagé et intégration FDM facultative.
- [Hub documentaire](docs/README.fr.md)
- [Profils de surface d’outils](docs/tool-surface-profiles.fr.md)
- [Surface des outils](docs/obsidian_mcp_tools_spec.md)
- [Matrice des capacités runtime](docs/runtime-capability-matrix.fr.md)
- [Doctor des capacités runtime](docs/capability-doctor.fr.md)
- [Bundle des Bridges, mise à niveau et rollback](docs/bridge-packaging.fr.md)
- [Guide de routage](docs/mcp-routing-guide.fr.md)
- [Évaluation du routage et décision sur les profils](docs/tool-routing-evaluation-p6.fr.md)
- [Contrat MCP Operon](docs/operon-mcp-contract.fr.md)
- [Configuration External Roots](docs/external-roots-setup.fr.md)
- [Profil serveur headless](docs/headless-server-profile.fr.md)
- [Compatibilité gateways](docs/gateway-compatibility.fr.md)
- [Instructions d’agent du coffre (AGENTS.md)](docs/vault-instructions.fr.md) et [interdire des dossiers à l’IA](docs/denied-folders.fr.md) (`setup --denied-folders "<dossier>"`). Nommez les dossiers à fermer : les outils de ce serveur n’en montrent pas les notes à l’IA et n’y écrivent pas. Elle peut encore vérifier un titre ou un lien qu’elle devine, ou lire ces notes par un autre accès à votre disque.
- [Index des ADR](docs/adr/README.md)

## Crédits

Créé par **Optimike — Mickaël Ahouansou**.

## Licence

Voir [LICENSE](LICENSE).
