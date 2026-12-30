# Pilote Linux headless multi-client

English version: [headless-multiclient-pilot.md](headless-multiclient-pilot.md)

Documentation liée : [Profil serveur headless](headless-server-profile.fr.md), [Sécurité HTTP multi-client](http-multiclient-security.fr.md), [Concurrence et backpressure HTTP](http-concurrency-backpressure.fr.md), [Observabilité HTTP](http-observability-contract.fr.md), [Compatibilité gateway](gateway-compatibility.fr.md), [Profils de surface d’outils](tool-surface-profiles.fr.md), [Gabarit Docker multi-groupes](../deploy/multiclient-readonly/README.md)

## Décision

Le premier profil Linux multi-agent est un **pilote en lecture seule sur une
copie ou un coffre dédié**. Il ne certifie ni un coffre personnel vivant, ni une
exposition Internet distante, ni la parité avec Obsidian Desktop et ses plugins.

Les preuves automatisées créent des coffres et des caches jetables, démarrent
de vrais serveurs Streamable HTTP en `headless-readonly`, puis vérifient
plusieurs clients concurrents et l’isolation inter-instances :

```bash
npm run test:http-headless-multiclient
npm run test:multiclient-isolation
```

`test:http-headless-multiclient` s’exécute dans la CI Ubuntu et Windows
(Node 22 dans `.github/workflows/runtime.yml`). Il prouve le contrat serveur
portable ; un véritable hôte Linux reste une gate opérationnelle terrain.

## Matrice des capacités

| Capacité                                                        | Linux `headless-readonly` | Source requise                               | Verdict du pilote                                                                                                                                      |
| --------------------------------------------------------------- | ------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Streamable HTTP, sessions, identité JWT, quotas et backpressure | Oui                       | Processus Optimike MCP                       | Automatisé avec plusieurs clients concurrents distincts ; `/mcp` sans suffixe cible `standard`, `/mcp/<profil>` cible un profil (ex. `/mcp/full`)      |
| Liveness, readiness et statut expurgé                           | Oui                       | Runtime HTTP et cache filesystem             | Automatisé ; l’existence d’un chemin ne suffit pas à la readiness                                                                                      |
| Liste, lecture, clé de frontmatter et recherche globale         | Oui                       | Copie/coffre dédié et cache filesystem       | Automatisé sur fixtures jetables ; `obsidian_get_frontmatter` exige `OBSIDIAN_HEADLESS_DIRECT_READS=true`                                              |
| Liens entre notes (`obsidian_note_links`)                       | Optionnel                 | Index headless persistant des liens          | Omis sans `OBSIDIAN_HEADLESS_LINK_INDEX=true` ; la sémantique Desktop `MetadataCache` reste réservée au mode live                                      |
| Tâches Markdown legacy                                          | Oui                       | Markdown/cache filesystem                    | Lecture seule ; ce n’est pas le moteur natif de filtres Operon                                                                                         |
| Liste/requête Bases                                             | Oui                       | Fallback local `.base` et Markdown           | Fallback local en lecture seule ; `bases_get_schema` refuse avec `base_schema_requires_obsidian`                                                       |
| Lecture de racines externes et handoff HTTP par ticket          | Optionnel                 | Allowlist explicite et scope `external:read` | Couvert par les suites handoff et gateway séparées                                                                                                     |
| Outils directs d’écriture (notes, frontmatter, tags, Bases, Canvas) | Non                   | Profil d’écriture guarded/filesystem ou live | Absents (non enregistrés) en `headless-readonly`                                                                                                       |
| Diagnostics de move externe et mutations désactivées            | Non en HTTP direct        | Stdio local (diagnostics uniquement)         | Enregistrés dans `ALL_MODES` (ex. `/mcp/full`) ; refusés en HTTP direct (`capability_denied` pour scan/plan/status), apply/rollback refusent partout   |
| Lectures/écritures Obsidian live                                | Non                       | Obsidian Desktop et Local REST API           | Jamais déduit de la fraîcheur filesystem                                                                                                               |
| Filtres natifs et mutations Operon                              | Non                       | Bridge Operon vivant dans Obsidian           | Les outils de mutation restent enregistrés dans `ALL_MODES` (ex. `/mcp/full`) et échouent fermé (`SERVICE_UNAVAILABLE`, `operon_filesystem_desktop_required`, `retryable: false`) ; un snapshot validé couvre des lectures bornées |

## Environnement du pilote

Conserver le listener HTTP en loopback pendant le premier run, définir
explicitement `NODE_ENV=production` et garder **tous** les chemins mutables hors
du coffre :

```bash
NODE_ENV=production
OBSIDIAN_RUNTIME_MODE=headless-readonly
OBSIDIAN_VAULT=/srv/obsidian/group-alpha-vault
OBSIDIAN_CACHE_SOURCE=filesystem
OBSIDIAN_ENABLE_CACHE=true
OBSIDIAN_SHARED_CACHE_DB_PATH=/var/lib/optimike-mcp/group-alpha/cache/shared-cache.sqlite
OBSIDIAN_HEADLESS_DIRECT_READS=true
OBSIDIAN_HEADLESS_SEARCH=true
OBSIDIAN_HEADLESS_BASES_SELECTION=true
OBSIDIAN_HEADLESS_READ_PROVENANCE=true
SEMANTIC_SEARCH_PREWARM=false
# LOGS_DIR doit rester sous la racine d'installation (projectRoot), sinon arrêt fatal.
LOGS_DIR=/opt/optimike-obsidian-mcp/logs/group-alpha
XDG_STATE_HOME=/var/lib/optimike-mcp/group-alpha/state
MCP_WRITE_MODE=readonly
MCP_TRANSPORT_TYPE=http
MCP_HTTP_HOST=127.0.0.1
MCP_HTTP_PORT=3010
MCP_HTTP_PORT_RETRIES=0
MCP_AUTH_MODE=jwt
MCP_AUTH_SECRET_KEY=<secret-aleatoire-unique-min-32-caracteres-hors-repo>
MCP_AUTH_JWT_AUDIENCE=urn:optimike-mcp:group-alpha
# Optionnel : exiger des scopes explicites sur /mcp, /statusz et /external-handoff.
# MCP_AUTH_REQUIRED_SCOPES=vault:read
```

Contraintes d’isolation vérifiées dans le code actuel :

- **`NODE_ENV=production` est requis.** `src/config/index.ts` prend
  `development` par défaut ; sans `NODE_ENV=production`, l’oubli de
  `MCP_AUTH_SECRET_KEY` bascule sur l’identité de développement partagée au
  lieu d’échouer fermé au démarrage.
- **`LOGS_DIR` est confiné dans le dossier d’installation (`projectRoot`).**
  `ensureDirectory(env.LOGS_DIR, projectRoot, "logs")` refuse tout chemin absolu
  hors de l’arbre d’installation (comme `/var/log/optimike-mcp`) et termine le
  processus avec le code `1`. Sur un hôte nu partageant une seule arborescence
  d’installation, utiliser un sous-dossier par groupe sous `projectRoot` (par
  exemple `/opt/optimike-obsidian-mcp/logs/<groupe>`) ou une installation
  distincte par groupe. Dans l’image Docker, `appuser`/`appgroup` a l’UID/GID
  fixe `10001:10001` avec `/var/lib/optimike-mcp/cache`,
  `/var/lib/optimike-mcp/state` et `/usr/src/app/logs` pré-créés et détenus par
  `10001:10001` ; monter directement un volume nommé de logs dédié par groupe
  sur `/usr/src/app/logs` avec `LOGS_DIR=/usr/src/app/logs`.
- **Chemins d’état, de cache et de verrou OS.**
  - `OBSIDIAN_SHARED_CACHE_DB_PATH` pointe par défaut dans le coffre
    (`<coffre>/.obsidian/optimike-mcp/shared-cache.sqlite`) ; toujours le fixer
    hors du coffre, surtout avec `ReadOnlyPaths`.
  - Les journaux d’opérations (`obsidian-note-replace`, `obsidian-base-formula`,
    `obsidian-canvas`, `vault-instructions`, `external-moves`) vont par défaut
    sous `$LOCALAPPDATA/optimike-obsidian-mcp/` si `LOCALAPPDATA` est défini
    (**même sous Linux**), sinon sous `$XDG_STATE_HOME/optimike-obsidian-mcp/`,
    sinon sous `~/.local/state/optimike-obsidian-mcp/`. Laisser `LOCALAPPDATA`
    non défini sous Linux (ou pointer `LOCALAPPDATA` et `XDG_STATE_HOME` vers
    le même dossier par groupe). `obsidian-note-replace`,
    `obsidian-base-formula`, `obsidian-canvas` et `vault-instructions` sont
    cloisonnés par un hachage de `(runtimeMode, baseUrl, vault)` ;
    `external-moves.sqlite` n’est **pas** cloisonné par ce hachage. Les
    lectures seules ne créent pas ces journaux, mais isoler le dossier d’état
    par groupe reste recommandé (notamment avec `ProtectHome=true`).
  - La racine des verrous d’écriture headless (`filesystemLockRoot()` dans
    `src/services/operations/headlessWriteAuthority.ts`) est dérivée de
    `os.userInfo().homedir` (`~/.local/state/optimike-mcp/headless/locks/<binding>`
    sous Linux, `AppData\Local\optimike-mcp\headless\locks\<binding>` sous
    Windows) et **ignore `XDG_STATE_HOME` et `LOCALAPPDATA`** (déplaçable
    uniquement avec `NODE_ENV=test` via `OPTIMIKE_TEST_HEADLESS_LOCK_ROOT`). Elle
    n’est pas sollicitée en `headless-readonly`. Avant d’ouvrir un mode
    d’écriture pour plusieurs groupes, exécuter chaque groupe sous un compte OS
    dédié ou un conteneur isolé.
- **Authentification et liaison d’audience.** En mode `MCP_AUTH_MODE=jwt`, le
  serveur vérifie la signature, l’expiration, `cid`/`client_id` et un
  `scp`/`scope` non vide ; il ne vérifie **pas** `iss`, et ne vérifie `aud` que
  si `MCP_AUTH_JWT_AUDIENCE` est défini (rejet HTTP `401` si `aud` est absent ou
  différent). Provisionner systématiquement un `MCP_AUTH_SECRET_KEY` aléatoire
  distinct (32+ caractères) **et** un `MCP_AUTH_JWT_AUDIENCE` distinct par
  groupe. Pour la vérification d’émetteur/JWKS, utiliser `MCP_AUTH_MODE=oauth`
  (`OAUTH_ISSUER_URL` et `OAUTH_AUDIENCE` y sont obligatoires). Donner une
  identité bearer distincte à chaque agent ; un libellé d’affichage n’est jamais
  une identité d’autorisation.
- **Ports.** `MCP_HTTP_PORT` vaut `3010` par défaut et `MCP_HTTP_PORT_RETRIES`
  vaut `0` par défaut (plage `0`–`15`). Attribuer un port loopback distinct par
  groupe et garder les retries à `0`.
- **Index sémantique (optionnel).** Chaque groupe possède sa propre génération
  d’index (`SMART_ENV_GENERATION_POINTER`, `SMART_ENV_QUERY_FINGERPRINT` et
  verrou `.producer-lock.sqlite`). Les poids `TRANSFORMERS_MODEL_DIR` sont
  partageables en lecture seule, mais chaque processus charge son propre worker
  d’encodage de requêtes (libéré après `OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS`,
  défaut `60`).

## Mettre à niveau les volumes d’une ancienne image

L’image s’exécute avec l’UID et le GID `10001:10001`. Jusqu’à la 3.23.5, les
images utilisaient un identifiant choisi par Alpine. La nouvelle image peut ne
pas pouvoir écrire dans un volume créé par une ancienne image.

Arrêter le conteneur. Vérifier le nom exact des volumes avec `docker volume ls`
(Compose ajoute un préfixe de projet) : si un nom est faux, Docker crée sans
prévenir un nouveau volume vide. Lancer ensuite cette commande une fois par
volume accessible en écriture (cache, état et logs) :

```bash
docker run --rm -u 0 -v <volume>:/data <nouvelle-image> chown -R 10001:10001 /data
```

Pour un dossier de l’hôte, remplacer `<volume>` par son chemin absolu. Sous
Linux, la commande change le propriétaire des fichiers de l’hôte eux-mêmes, y
compris sur un autre disque monté sous ce dossier : n’utiliser qu’un dossier
réservé à ce serveur. Ne pas la lancer sur le coffre, qui doit seulement être
lisible par `10001`. Chaque note doit être lisible : une seule note illisible
fait échouer la recherche.

Si le volume de cache n’est pas accessible en écriture, le serveur s’arrête avec
le code `1` et indique le chemin du cache sur stderr. Si le volume de logs ne
l’est pas, le serveur démarre mais n’écrit aucun fichier de log.

## Règles d’isolation multi-groupes

Pour héberger plusieurs groupes indépendants sur un même hôte Linux :

- Utiliser **un compte Obsidian Sync pull-only dédié (ou une réplique isolée)
  par groupe**. Ne jamais partager un même coffre ni un même compte Sync entre
  deux groupes distincts.
- Exécuter chaque groupe sous un utilisateur OS non-root dédié (ou un conteneur
  isolé avec réseaux séparés et montages coffre en lecture seule). Voir le
  gabarit générique à deux groupes dans
  [deploy/multiclient-readonly/](../deploy/multiclient-readonly/README.md).
- Tout lien symbolique ou jonction dans un coffre provoque le refus en bloc du
  listage racine `obsidian_list_notes` et de `bases_query` (refus sûr), et
  exige `--exclude-path` côté producteur d’index sémantique.

## Modèle systemd minimal

Ce modèle n’expose volontairement que le loopback. Adapter les chemins et la
gestion des secrets à l’hôte :

```ini
[Unit]
Description=Optimike Obsidian MCP headless pilot (group-alpha)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=optimike-alpha
Group=optimike-alpha
WorkingDirectory=/opt/optimike-obsidian-mcp
EnvironmentFile=/etc/optimike-mcp/group-alpha.env
ExecStart=/usr/bin/node /opt/optimike-obsidian-mcp/dist/index.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=/srv/obsidian/group-alpha-vault
ReadWritePaths=/var/lib/optimike-mcp/group-alpha /opt/optimike-obsidian-mcp/logs/group-alpha

[Install]
WantedBy=multi-user.target
```

Valider l’unité effective et les permissions filesystem avant démarrage. Le
compte de service lit le coffre du groupe et n’écrit que dans son propre dossier
d’état/cache et dans son `LOGS_DIR` sous `projectRoot`.

## Reverse proxy ou gateway

Une gateway est optionnelle. Elle n’est utile que si un plan d’accès doit
ajouter TLS, politique réseau ou routage. Optimike MCP continue de vérifier
l’identité bearer et conserve les scopes, la politique d’écriture, les
permissions de racines, le CAS, l’idempotence et le rollback.

Pour le premier pilote gateway, utiliser la
[route HTTP transparente agentgateway testée](agentgateway.transparent.example.yaml).
Elle doit transmettre :

- `/mcp` et `/mcp/*` (routes profilées comme `/mcp/standard`,
  `/mcp/operational`, `/mcp/full`), ainsi que `/external-handoff` ;
- `Authorization`, `Mcp-Session-Id` et `X-External-Handoff-Ticket` ;
- le streaming, l’annulation, les statuts `429`/`503` et `Retry-After`.

Ne pas activer de retry des mutations. Ne pas faire confiance à `Forwarded` ou
`X-Forwarded-For` sans proxy immédiat explicitement configuré qui remplace les
valeurs non fiables. Lier Optimike directement à `0.0.0.0` sur le réseau hôte
ne fait pas partie de ce pilote (dans un conteneur Docker, publier strictement
sur `127.0.0.1`).

## Run terrain

1. Créer une copie ou un coffre dédié non sensible (un compte Sync pull-only par
   groupe si Sync est utilisé).
2. Garder le cache, l’état, les logs (sous `projectRoot`) et les secrets hors du
   coffre.
3. Définir `NODE_ENV=production`, un `MCP_AUTH_SECRET_KEY` unique et un
   `MCP_AUTH_JWT_AUDIENCE` unique par groupe.
4. Lancer `npm run test:http-headless-multiclient`.
5. Lancer `npm run test:multiclient-isolation`.
6. Lancer `npm run smoke:headless-server-profile` sur la copie.
7. Démarrer le service systemd loopback (ou le gabarit Docker Compose) et
   connecter deux vrais agents avec deux identités bearer distinctes.
8. Vérifier `/healthz`, `/readyz` et `/statusz` authentifié.
9. Tester liste, lecture, recherche, tâches et Bases pendant au moins 30 minutes.
10. Confirmer que les outils directs d’écriture (notes/frontmatter/tags/Bases/Canvas)
    sont absents, que les mutations `operon_*` échouent fermé avec
    `operon_filesystem_desktop_required` (`retryable: false`), que les outils
    `external_move_*` refusent en HTTP direct et qu’aucun fichier du coffre n’a
    changé.

Go uniquement si toutes les étapes sont vertes. Aucun enregistrement de log ne
doit contenir de token bearer, secret d’authentification ou contenu de note ;
les événements structurés de fin de requête HTTP doivent aussi omettre les
chemins physiques du coffre. Le déploiement reste pilote tant que le reverse
proxy, la gateway, l’émetteur OAuth réel ou la frontière réseau distante n’ont
pas été revus sur l’hôte cible.
