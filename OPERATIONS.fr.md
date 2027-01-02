# Guide d’exploitation Optimike Obsidian MCP

Version anglaise : [OPERATIONS.md](OPERATIONS.md)

![Modèle d’exploitation Optimike Obsidian MCP avec proxy client léger et backend partagé](docs/assets/readme/operations.fr.svg)

Ce guide explique comment le serveur tourne réellement, de quoi il dépend, comment Tasks et la recherche sémantique fonctionnent, et ce qui permet de garder une faible empreinte mémoire.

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

Le fichier dédié au cache sémantique contient :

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
- `OBSIDIAN_DENIED_FOLDERS` ([interdire des dossiers à l’IA](docs/denied-folders.fr.md))
- `MCP_WRITE_MODE=readonly|guarded|full`
- `MCP_GUARDED_MAX_WRITE_CHARS`
- `MCP_GUARDED_MAX_BATCH_OPERATIONS`
- `MCP_VAULT_INSTRUCTIONS=off|advise|enforce`, `MCP_VAULT_INSTRUCTIONS_MIN`, `MCP_VAULT_INSTRUCTIONS_FILES` ([instructions d’agent du coffre](docs/vault-instructions.fr.md))
- `OBSIDIAN_READ_ONLY_FILES` : noms de fichiers qu’aucun agent ne peut écrire sans Obsidian ([fichiers en lecture seule](docs/headless-server-profile.fr.md#fichiers-que-le-propriétaire-garde-en-lecture-seule))
- `OBSIDIAN_STARTUP_BLOCKING=false` pour un démarrage non bloquant plus confortable

Le comportement d’écriture par défaut est `MCP_WRITE_MODE=full`. Les hôtes qui veulent une posture publique plus stricte peuvent définir explicitement `MCP_WRITE_MODE=guarded` ou `MCP_WRITE_MODE=readonly` ; l’agent n’a pas à choisir un mode à chaque écriture.

Pour valider sur un vrai coffre, garder `OBSIDIAN_SHARED_CACHE_DB_PATH` hors du coffre synchronisé. Cela permet de tester readonly, hybrid et les flows guarded en sandbox sans ajouter de base SQLite de validation dans le vault.

## Politique d’exclusion du vault

Le serveur embarque une politique d’exclusion pour les scans runtime filesystem. Elle évite d’indexer le bruit opérationnel et les artefacts de validation :

- `.obsidian`, `.trash`, `.git`
- `.tmp`, `tmp`, `node_modules`
- dossiers de screenshots, dossiers build/cache, fichiers SQLite/DB et fichiers log

Ajouter des règles locales avec `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`, au format gitignore séparé par virgules ou retours ligne. Exemple :

```bash
OBSIDIAN_VAULT_EXCLUDE_PATTERNS="tmp/**,**/tmp/**,Efforts/Archives/**"
npm run check:vault-exclusions -- --vault=/chemin/vers/vault
```

Cette politique protège le cache Optimike, la recherche, Tasks et le fallback local Bases. Ce n’est pas un réglage de confidentialité : avec Obsidian ouvert, une note exclue est toujours trouvée, lue et modifiée. Pour fermer un dossier, utiliser [`OBSIDIAN_DENIED_FOLDERS`](docs/denied-folders.fr.md). Elle n’empêche pas Obsidian Headless/Sync de télécharger les fichiers. Pour un serveur durable, commencer par un vault copié en pull-only, puis nettoyer le contenu côté Sync ou utiliser un profil/vault serveur spécifique avant toute validation d’écriture guarded.

## Modes runtime

- `live` : mode complet par défaut. Requiert Obsidian Desktop + Local REST API + `OBSIDIAN_API_KEY`.
- `hybrid` : Local REST API optionnelle et non bloquante. Si l’API est configurée, les tools live sont exposées ; sinon `OBSIDIAN_VAULT` est requis et la surface cache/filesystem reste disponible.
- `headless-readonly` : requiert `OBSIDIAN_VAULT`; ne requiert ni Obsidian Desktop, ni Local REST API, ni `OBSIDIAN_API_KEY`; expose lecture, liste, recherche, Tasks, sémantique, runtime et fallback local Bases en lecture seule.
- `headless-guarded` : même surface de lecture headless, plus écritures filesystem bornées pour `obsidian_update_note`, `obsidian_search_replace` et `obsidian_manage_frontmatter`. Les updates de note sont limitées à append/prepend ; overwrite reste bloqué par la politique guarded. Le fallback local Bases en lecture seule est aussi disponible.
- `headless-filesystem` : même surface que `headless-guarded`, avec des fonctions filesystem explicites pour sandbox ou vault dédié : tags frontmatter/inline, index/audit local des tags, rename en dry-run, opérations admin move/archive/delete avec `expectedHash` ou `expectedMtime`, batch frontmatter avec dry-run, création/config YAML `.base`, rows Bases comme opérations `set` de frontmatter Markdown, et helpers JSON Canvas minimaux.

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

### Reçu Sync externe

Depuis un dépôt compilé, lancer le producteur avec une CLI Obsidian Sync configurée explicitement. Le dossier du reçu doit déjà exister en dehors du coffre servi.

```text
node scripts/obsidian-sync-heartbeat.mjs --vault <coffre-absolu> --heartbeat <reçu-absolu> --ob-cli <point-entrée-cli-absolu>
```

Lancer un seul producteur à la fois par coffre et garder le reçu dans un espace local privé. Le producteur publie `running` avant d’appeler Sync et vérifie à nouveau la liaison au coffre et au client avant d’enregistrer un succès. Le délai par défaut de `--timeout-seconds` est de 300 secondes. Renseigner `OBSIDIAN_SYNC_HEARTBEAT_FILE` avec le chemin du reçu pour activer le diagnostic de lecture optionnel en mode headless.

Avant chaque passe, le producteur refuse de lancer Sync quand le coffre pourrait conduire `ob` à supprimer des fichiers sur le coffre distant. Avec obsidian-headless 0.0.14, une passe supprime sur le serveur chaque fichier que son état local répertorie et qui manque dans le dossier du coffre. Un refus ne lance aucun `ob sync`, publie un reçu `error` avec un champ `refusal` et sort avec un code non nul. Les écritures restent alors refusées en amont (`upstream_sync_write_blocked`), parce que l’état du reçu est `error`. Les refus sont :

- `vault_root_changed` : le dossier du coffre n’est pas celui de la dernière passe réussie à ce chemin (autre dossier, dossier recréé, autre montage ou montage absent). Le reçu conserve cette identité de dossier (périphérique, inode et date de création) d’un reçu à l’autre. Sur un système de fichiers qui ne fournit pas de date de création, l’identité retombe sur le périphérique et l’inode.
- `vault_missing_synced_files` : au moins la moitié d’un échantillon des notes que l’état de `ob` répertorie sur le serveur manque dans le dossier du coffre. Le producteur lit `server_files` dans `state.db` en lecture seule, tire au hasard jusqu’à 64 entrées parmi les notes que `ob` garde sur disque (`.md`, `.canvas`, `.base`, non supprimées, hors dossiers en `.` et dossiers exclus de Sync), et vérifie chaque chemin. Ce refus couvre un coffre vidé et un coffre vidé au-delà du seuil, même si le reçu a été perdu. Un volume recréé dont la racine ne contient que des sous-montages comme `Agents/` n’est couvert que tant que moins de la moitié des notes répertoriées vivent dans ces sous-montages : sinon, avec le reçu perdu, l’échantillon les trouve et la passe part (avec le reçu conservé, `vault_root_changed` la refuse). Chaque passe coûte une requête SQLite en lecture seule et au plus 64 appels `lstat`.
- `sync_state_unknown` : l’état de `ob` est illisible, un chemin répertorié ne peut pas être vérifié, ou le coffre n’a aucune entrée visible et la configuration de `ob` n’est pas là où la version 0.0.14 la range (`~/.obsidian-headless/sync/<vaultId>/config.json`, ou `$XDG_CONFIG_HOME/obsidian-headless/sync/<vaultId>/` sous Linux, avec l’environnement que le producteur transmet à `ob`). `vault_unreadable` : la lecture du dossier du coffre a échoué (`EACCES`, `EPERM`, `EIO`). Pour les deux, le journal du producteur donne entre parenthèses le code de l’erreur qui a causé le refus, sans aucun chemin ; rien entre parenthèses veut dire que la configuration de `ob` est introuvable. La passe suivante revérifie tout : une erreur passagère disparaît d’elle-même.

La garde s’applique aussi en mode `pull-only` : `ob` n’y supprime rien à distance, mais un reçu `ok` se porterait garant du mauvais dossier. La première mise en route reste possible : sans `state.db`, ou avec un `state.db` qui ne répertorie aucune note sur le serveur, la passe part même sur un coffre vide.

Pour reprendre volontairement après avoir contrôlé le contenu du coffre (restauration, migration de disque), lancer une fois le producteur à la main avec `--accept-vault-root`. L’option accepte le dossier actuel comme nouvelle référence et ne lève jamais `vault_missing_synced_files`. Ne jamais la mettre dans un service ou une minuterie. Pour reconstruire un coffre depuis le distant, remettre plutôt l’état `ob` à zéro (`ob sync-unlink`, puis `ob sync-setup`) : la passe suivante est alors une première mise en route qui télécharge au lieu de supprimer. Un déplacement local de la moitié des notes répertoriées ou plus est refusé de la même façon : faire ces déplacements depuis un client qui se synchronise normalement, pas dans la copie du serveur.

Pour être prévenu par e-mail quand une passe est refusée ou quand le producteur s’arrête, voir [Être prévenu que Sync est bloqué ou arrêté](#être-prévenu-que-sync-est-bloqué-ou-arrêté).

Non couvert : les suppressions locales sous le seuil (voulu : une suppression ordinaire se synchronise) ; un volume recréé dont les sous-montages contiennent la moitié des notes répertoriées ou plus, quand le reçu est perdu lui aussi ; un coffre dont l’état de `ob` ne répertorie aucune note (seulement des pièces jointes), vidé sur place ; un changement entre la vérification et le démarrage de `ob` ; un système de fichiers sans date de création qui réutilise l’inode d’un dossier recréé ; une autre version de `ob` que la 0.0.14, dont il faut d’abord vérifier l’emplacement de l’état, le format de `server_files` et la règle de suppression. Après une mise à jour, l’identité du dossier est enregistrée à la première passe réussie.

#### Copie modifiée seulement par le serveur

Pour une copie du coffre sans Obsidian, où seul ce serveur crée et modifie des notes et où `ob` synchronise dans les deux sens, ajouter `--server-copy` à la commande du producteur. La garde ordinaire laisse partir une passe tant que moins de la moitié des notes de son échantillon manque. Celle-ci n’en tolère aucune, parce que le serveur ne supprime et ne renomme jamais une note.

```text
ob sync-config --path <coffre-absolu> --mode bidirectional --conflict-strategy conflict
node scripts/obsidian-sync-heartbeat.mjs --vault <coffre-absolu> --heartbeat <reçu-absolu> --ob-cli <point-entrée-cli-absolu> --server-copy
```

Le reçu passe à `running` avant la lecture de la copie : le serveur refuse donc toute nouvelle écriture pendant le contrôle et la passe. Le producteur prend et relâche ensuite le verrou d’écriture du serveur, pour laisser finir une écriture déjà admise. Il partage ce verrou seulement s’il tourne avec le même compte système, le même dossier personnel et le même chemin de coffre que le serveur. Il compare enfin chaque fichier du disque à `state.db`, avec les mêmes filtres que `ob` (types de pièces jointes, réglages, dossiers exclus). Les refus fonctionnent comme ci-dessus, avec ces codes. La sortie et le reçu donnent des nombres, jamais un chemin.

| `refusal` | Sens | Sortie |
| --- | --- | --- |
| `server_copy_missing_files` | Au moins un fichier ou dossier que `ob` supprimerait sur le serveur manque, ou un fichier et un dossier portent le même nom ici et sur le serveur, même si celui du serveur est seulement annoncé. Aucune option ne l’accepte. | Remettre les fichiers manquants, ou réparer la copie (ci-dessous). |
| `server_copy_too_many_changes` | Trop de fichiers modifiés (plus de `--max-changes`, 5 par défaut) ou trop de fichiers nouveaux (plus de `--max-new-files`, 50 par défaut). Seul le contenu compte, pas les dates. | Si ces fichiers sont attendus, lancer une fois à la main avec `--accept-changes <nombre>`, le total exact des deux que le refus affiche. Sinon, réparer la copie. |
| `server_copy_diverged_file` | Un fichier ne correspond ni à la version d’avant ni à celle que le serveur a annoncée, et `ob` l’enverrait par-dessus. C’est un changement fait des deux côtés, ou un téléchargement coupé. Aucune option ne l’accepte. | Réparer la copie. Ce fichier est peut-être la seule version de son texte : ne pas le supprimer. |
| `server_copy_name_collision` | Deux fichiers ou dossiers portent un nom que `ob` lit comme un seul : seuls le type d’espace ou la forme des accents diffèrent. `ob` n’en verrait qu’un et supprimerait le contenu de l’autre sur le serveur. Les dossiers exclus sont contrôlés aussi. | Réparer la copie. |
| `server_copy_link` | La partie du coffre que `ob` lit, dossiers exclus compris, contient un lien (lien symbolique ou jonction), même interne ou cassé. `ob` peut écrire à travers lui, jusque hors du coffre : sur un disque qui ignore la casse, une note envoyée sous `privé/a.md` passe par un dossier exclu `Privé`. | Déplacer le lien hors du coffre, sans toucher à sa cible. Si un vrai fichier ou dossier doit exister à cet endroit, l’y copier. |
| `server_copy_ob_running` | Le verrou exclusif de `state.db` n’a pas pu être pris, d’habitude parce qu’un `ob` tourne encore sans son lanceur. | Attendre sa fin, ou l’arrêter. La passe suivante contrôle de nouveau. |
| `server_copy_incomplete` | Aucune passe complète avec `--server-copy` n’est connue pour cet état : le premier téléchargement a été coupé, ou les passes d’avant n’avaient pas cette garde. Rien ne dit ce qui manque, même si le reçu dit `ok`. Aucune option ne l’accepte. | Réparer la copie, une seule fois. |
| `server_copy_write_in_progress` | Une écriture du serveur tient encore le verrou après 10 secondes. | Rien à faire si la passe suivante part. Sinon, lire le statut de la dernière opération et finir sa reprise. |
| `server_copy_conflict_strategy` | `ob` fusionne les conflits au lieu de garder les deux versions. | `ob sync-config --path <coffre-absolu> --conflict-strategy conflict` |
| `server_copy_conflict_stopped` | `ob` allait envoyer la version d’ici par-dessus une autre, sans copie de conflit, et a été tué. Soit il n’a pas pu lire une des deux versions (`Merge failed`). Soit il a écarté un changement venu d’ailleurs (`Rejected server change`) : dossier et fichier du même nom, fichier autre qu’une note changé des deux côtés, note changée ici et supprimée ailleurs. Soit il envoyait un fichier qui a aussi changé ailleurs depuis le début de la passe. Toutes les passes `--server-copy` suivantes sont refusées : `ob` croit avoir reçu l’autre version. Seule la réussite d’une passe `--fresh-copy` lève ce refus. | Réparer la copie. Le texte d’ici reste dans le dossier à part, et `ob` télécharge la version du serveur. |
| `server_copy_not_fresh` | `--fresh-copy` a été demandé, mais le mode n’est pas `bidirectional`, `state.db` (ou `-wal`, `-shm`) est encore là, ou il reste un fichier ou un dossier synchronisé dans le coffre. Le refus dit lequel. | Remettre le mode `bidirectional`, ou reprendre l’étape 2 de la réparation avec un nouveau dossier à part. |
| `server_copy_deletion_stopped` | `ob` a commencé à supprimer un fichier ou un dossier sur le serveur pendant la passe, et a été tué. Une suppression a pu déjà partir. | Regarder les fichiers supprimés dans Obsidian sur un autre appareil et restaurer ce qui manque. La passe suivante contrôle de nouveau la copie. |

`vault_root_changed`, `vault_unreadable` et `sync_state_unknown` gardent leur sens.

Une passe ne compte comme réussie que si `ob` écrit `Fully synced` et sort avec le code 0. Un `ob` arrêté par un signal sort aussi avec 0 : le reçu devient alors `error`, sans `refusal`.

**Choisir les deux plafonds.** Un fichier est nouveau si `state.db` existe et si le serveur n’a jamais eu ce chemin, d’après `server_files` et `pending_files`. Il ne remplace rien, d’où le plafond plus large de `--max-new-files`. Tout le reste compte dans `--max-changes`, qui est donc aussi le nombre d’anciennes versions qui peuvent partir en une passe. Sans `state.db`, tout compte comme un changement.

Le serveur n’écrit que si le reçu est `ok` et le dernier succès assez récent. Ses nouvelles écritures ne s’accumulent donc qu’entre deux passes. Mais une passe réussie ne remet pas toujours les comptes à zéro : un fichier que `ob` n’envoie pas, par exemple trop grand, est compté de nouveau à chaque passe. Pour chaque plafond, prendre le plus grand nombre de notes que le serveur peut modifier ou créer dans un intervalle, plus ces écarts connus. Raccourcir l’intervalle avant de monter `--max-changes`.

**Espacer les passes.** Laisser au moins 60 secondes entre la fin d’une passe et le début de la suivante. Le nom d’une copie de conflit donne l’heure à la minute près : un second conflit sur la même note dans la même minute écraserait la première copie. `OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` doit alors dépasser cet intervalle plus la durée d’une passe ; 60 serait trop court. Après un transfert de quelques mégaoctets, `ob` peut rester ouvert 60 secondes de plus : les compter dans cette durée.

**Pièces jointes trop grandes.** `ob` n’envoie jamais un fichier au-dessus de la limite de taille du compte, et l’état ne le dit pas. Ce fichier compte donc à chaque passe, comme nouveau ou comme changement, même après `--accept-changes`. Le garder hors du coffre, ou exclure son dossier de Sync.

**Après une passe coupée.** Quand `ob` finit de traiter une version d’une note, il oublie toutes celles qui attendent pour cette note, même une plus récente. S’il est arrêté à ce moment, il ne la redemande jamais, et la prochaine modification faite ici part par-dessus elle. Après chaque passe complète, le producteur note donc dans `state.db` (`meta`, clé `server_copy_cursor`, que `ob` ignore) jusqu’où `ob` avait lu les annonces du serveur. Après toute autre passe, il remet `ob` à cet endroit (clé `version`), et le serveur annonce de nouveau la suite. Il ne change rien d’autre dans cet état, et seulement avec son verrou exclusif. Ce verrou ne remplace pas la règle d’un seul producteur à la fois. Le repère suit `state.db` : perdre le reçu ne l’efface pas.

Pendant cette reprise, une note peut revenir un instant à une version précédente. Si un autre programme a modifié une note depuis la coupure, ou si un téléchargement a été coupé au milieu, il peut rester une copie de conflit en trop, ou un arrêt `server_copy_conflict_stopped`.

Après une coupure, ne pas lancer de passe sans l’option, et garder les écritures du serveur suspendues jusqu’à la réussite d’une passe `--server-copy`. Une passe ordinaire réussie rouvre les écritures sans avoir retrouvé la version oubliée. Si une modification est déjà partie ainsi, le retour en arrière ne l’annule pas : comparer la note avec son historique Sync, tant que le compte le conserve.

**Arrêter le producteur.** Si le producteur est tué, `ob` peut finir sa passe sans surveillance. Le service qui le lance doit arrêter tout son groupe de processus : `KillMode=control-group` pour systemd (le défaut), `AbandonProcessGroup` absent pour launchd, ou l’arrêt du conteneur. Vérifier ensuite, là où il tourne, que `pgrep -af "sync --path"` n’affiche rien. Si le producteur a été tué pendant une passe, chercher aussi à cette heure-là, dans `sync.log`, à côté de `state.db` : `Merge failed`, `Rejected server change`, ou une ligne `Push:` et une ligne `Uploading file` pour le même fichier. Le reçu n’a pas pu le noter. Si l’un des trois y est, réparer la copie avant de relancer.

**Réparer la copie.** C’est une première installation dans le même dossier : `ob` oublie l’ancien état, télécharge tout et n’a rien à supprimer sur le serveur. Sa configuration reste, donc aucun mot de passe n’est demandé.

1. Arrêter la minuterie et le serveur, puis vérifier qu’aucun `ob` ne tourne (ci-dessus).
2. Mettre à part le contenu du coffre et `state.db`, avec ses fichiers `-wal` et `-shm`, dans un dossier neuf hors de toute synchronisation, à chaque tentative. Garder le dossier du coffre lui-même. L’état se trouve dans `~/.config/obsidian-headless/sync/<id-du-coffre>` sous Linux (ou sous `$XDG_CONFIG_HOME`), et dans `~/.obsidian-headless/sync/<id-du-coffre>` ailleurs ; `ob sync-status --path <coffre-absolu>` affiche l’identifiant. Ne pas déplacer `config.json`.

   ```text
   mkdir <à-part> <à-part>/coffre <à-part>/etat
   find <coffre-absolu> -mindepth 1 -maxdepth 1 ! -name '.*' -exec mv {} <à-part>/coffre/ \;
   mv <dossier-de-l-état>/state.db* <à-part>/etat/
   ls -A <coffre-absolu> <dossier-de-l-état> <à-part>/coffre <à-part>/etat
   ```

   `mkdir` échoue si le dossier à part existe déjà : en choisir un autre. Vérifier avec `ls` que tout a été déplacé. Si un déplacement s’est arrêté en route, garder ce qui est déjà sorti et mettre le reste dans un autre dossier neuf, sans mélanger les deux.

   Les éléments cachés à la racine restent en place : `ob` les ignore, et le serveur peut en avoir besoin (marqueur d’un coffre de test, réglages non synchronisés). Exception : si `ob` synchronise des réglages, déplacer aussi leur dossier (`.obsidian`).
3. Lancer une passe à la main : la commande du producteur, avec `--server-copy --fresh-copy`. L’option refuse la passe (`server_copy_not_fresh`) si la copie ou l’état n’a pas été mis à part en entier. Ne jamais la mettre dans un service ou une minuterie. Donner aussi un `--timeout-seconds` assez grand pour tout télécharger (par exemple 7200) : une passe coupée oblige à recommencer.
4. Exiger le code de sortie 0 et un reçu `ok` dont `lastSuccessfulPull.startedAt` est postérieur au lancement. Sinon, refaire les étapes 2 et 3 avec un nouveau dossier à part, même si `ob` a écrit `Fully synced`. Garder tous les dossiers à part.
5. Comparer chaque dossier à part : `diff -rq <à-part>/coffre <coffre-absolu>`. Remettre en place seulement ce que Sync ignore et dont le serveur a besoin : dossiers exclus, fichiers cachés, réglages non synchronisés.
6. Relancer le serveur et la minuterie. Réécrire par le serveur le texte utile qui n’existe que dans le dossier à part, sans dépasser les deux plafonds entre deux passes. Garder les dossiers à part jusque-là.

Ne jamais restaurer une sauvegarde de cette copie par-dessus elle : d’anciennes versions passeraient pour des changements récents. Une sauvegarde sert seulement à reprendre une note. Pour une première mise en route, partir d’un dossier vide, avec `--fresh-copy` pour cette passe seulement. Si elle est interrompue, les passes suivantes sont refusées (`server_copy_incomplete`) dès que le serveur a annoncé quelque chose : réparer la copie, avec un délai plus long. Sans `state.db`, ou si rien n’était encore annoncé, la passe suivante repart de zéro. Une copie qui se synchronisait déjà sans cette option demande aussi cette réparation, une seule fois.

**Quand `ob` ne garde pas deux versions.** Avec la stratégie `conflict`, une note modifiée ici et ailleurs donne une copie « Conflicted copy ». Quand `ob` annonce qu’il va garder seulement la version d’ici, la passe est arrêtée (`server_copy_conflict_stopped`). Mais l’envoi a pu partir juste avant l’arrêt : après la réparation, le coffre contient alors la version d’ici, et l’autre est dans l’historique Sync, tant que le compte le conserve. Comparer les deux avant de conclure.

Ce refus peut aussi venir d’un cas sans perte, par exemple une note changée ici et remise ailleurs à la dernière version synchronisée. La réparation est la même.

La passe s’arrête aussi quand `ob` envoie un fichier annoncé depuis le début de la passe. Une version est alors arrivée pendant l’envoi, `ob` n’a pas pu écrire la copie de conflit (disque plein), ou l’autre appareil a vidé la note. C’est un indice, pas une preuve, et l’envoi est d’habitude déjà parti. Dans `sync.log`, chercher le fichier qui a une ligne `Push:` et une ligne `Uploading file`, puis comparer avec son historique Sync.

Deux cas restent silencieux :

- un réglage synchronisé a changé des deux côtés : celui du serveur remplace celui d’ici (un fichier JSON est fusionné, et la passe s’arrête si le résultat est envoyé) ;
- la même note a deux conflits dans la même minute : la seconde copie de conflit porte le même nom et remplace la première.

**Ne manquer aucun refus.** L’[alerte](#être-prévenu-que-sync-est-bloqué-ou-arrêté) ne lit que le dernier reçu : un refus suivi d’une passe réussie avant son prochain contrôle n’est jamais annoncé. La lancer donc aussi après chaque passe, réussie ou non, par le même service et avant la passe suivante (`ExecStopPost=` pour systemd, ou un script qui lance les deux séparés par `;`, pas par `&&`). Garder aussi sa propre minuterie : elle seule voit un producteur arrêté.

Ne jamais mettre `--accept-changes` ni `--accept-vault-root` dans un service ou une minuterie. En mode `pull-only`, `ob` n’envoie rien et la garde ordinaire s’applique.

Non couvert : jusqu’à `--max-changes` anciennes versions par passe ; un fichier supprimé ailleurs puis revenu ici, compté comme nouveau dès que `ob` a oublié la suppression, ce qu’il fait d’habitude dans la passe qui la reçoit ; les deux cas silencieux ci-dessus ; un conflit arrêté quand le producteur est tué avant d’écrire le reçu, ou quand le reçu est ensuite perdu ; un changement fait par un autre programme pendant la passe, sauf les suppressions ; une version venue d’ailleurs pendant que `ob` envoie la même note d’ici, quand il n’écrit son annonce qu’après la fin de l’envoi : elle reste seulement dans l’historique Sync, tant que le compte le conserve ; en mode `pull-only`, avec ou sans l’option, une version perdue par une passe coupée : la note d’ici reste ancienne jusqu’à son prochain changement ailleurs ; une copie reliée par liens physiques : ne jamais la sauvegarder ni la relier ainsi, car `ob` écrit dans le fichier lui-même et changerait aussi l’autre nom ; une autre version de `ob` que la 0.0.14, dont il faut d’abord comparer les règles.

Le contrôle interne d’admission exige `OBSIDIAN_RUNTIME_MODE=headless-filesystem`, une politique d’écriture différente de `readonly` et un nombre entier de secondes de 1 à 600 dans `OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` (par exemple 60). Le reçu doit être un fichier ordinaire : un lien symbolique, une jonction ou un fichier à liens physiques multiples est refusé. L’âge est mesuré depuis le **début** du dernier pull réussi. Le contrôle exige un reçu v3 avec les deux liaisons et prépare les futures écritures gouvernées sur disque. Les opérations MCP et HTTP conservent leurs droits actuels.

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
  - la version 0.10.1 ou plus récente est exigée pour le remplacement de note entière et les patchs gouvernés de texte et de frontmatter, y compris sur les notes sans BOM. Un Bridge plus ancien refuse le plan avec `note_write_bridge_upgrade_required`. Si le Bridge est rétrogradé après le plan, l’application refuse avant d’envoyer une écriture et peut renvoyer un reçu terminal `rejected` avec la même raison. Mettre à jour le Bridge, puis créer un plan avec une nouvelle clé d’idempotence si le plan existant a été rejeté.

- Optimike Operon Bridge (inclus)

  - requis pour les opérations Operon live. Le [contrat MCP Operon](docs/operon-mcp-contract.fr.md) et la [lecture locale sur activation explicite](docs/headless-server-profile.fr.md#lecture-operon-depuis-le-coffre-local) détaillent les deux parcours.

- Fallback local Bases

  - disponible en modes headless pour `bases_list`, qui renvoie `source: "local-fallback"`
  - `bases_get_schema` n’a pas de repli local : sans Obsidian, il renvoie `base_schema_requires_obsidian` (`retryable: false`), car un schéma lu dans le YAML du `.base` diffère de la réponse du Bridge Bases
  - `bases_query` relit plutôt la Base et ses lignes Markdown sur disque et renvoie `source: "filesystem-selection"` ; le cache partagé ne sert jamais de lignes de Base. Une page que le [sélecteur sur disque](docs/headless-server-profile.fr.md#sélection-bases-sur-disque) ne peut pas prouver, y compris avec des formules évaluées, renvoie `base_query_requires_obsidian`.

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
bundle actuel livre Atomic Write Bridge 0.12.0, Operon Bridge 0.9.11 et Bases
Bridge 1.3.5. Le serveur accepte encore Atomic Write Bridge 0.10.1 et Bases
Bridge 1.3.2, avec ces différences :

- Avant Atomic Write Bridge 0.12.0 :
  - une note supprimée ne peut pas être rendue : l’aperçu refuse avec
    `undo_bridge_update_required`. Modifications, créations et déplacements
    s’annulent ; après un déplacement, certaines notes citantes peuvent garder
    les liens tels qu’Obsidian les a réparés, et sont listées dans
    `linksRepairedOnly` ;
  - un déplacement ne crée pas les dossiers absents (`move_destination_not_free`),
    et une note posée dans un Canvas est refusée (`move_citing_file_unsupported`).
    Les deux réponses disent que le Bridge est peut-être trop ancien ;
  - avec Frontmatter Date Manager, modifier une note sans date de création
    qu’Obsidian Sync vient d’apporter depuis moins d’une minute échoue encore
    au bout de 55 secondes, au lieu d’un refus en quelques secondes
    (`date_preparation_sync_arriving`).
- Atomic Write Bridge 0.10.1 ne peut pas prouver la racine du coffre. Avec
  `MCP_VAULT_INSTRUCTIONS_SOURCE=verified-local`, le serveur journalise
  `Vault instructions local binding failed (proof_rejected).` et lit les
  fichiers d’instructions par Local REST API.
- Bases Bridge 1.3.2 ignore le tri enregistré dans une vue. `bases_query` peut
  renvoyer d’autres lignes pour une vue limitée, sans avertissement.

Avant de basculer ou de restaurer la paire, vider les opérations en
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

Le cache sémantique dérivé utilise le fichier voisin
`<OBSIDIAN_SHARED_CACHE_DB_PATH>.semantic.sqlite`. Son verrou d’écriture est
distinct de celui du cache du coffre et d’Operon. Lors du premier préchauffage,
de la première recherche ou du premier rafraîchissement, un worker importe en
lecture seule les entrées compatibles de l’ancienne base WAL. Les signatures sont comparées aux
sources Smart Environment. Si l’ancien cache est absent, inutilisable ou en
mode journal de rollback, il se reconstitue au besoin depuis les sources.
L’ancienne base est conservée pour un retour arrière. Les contrôles d’intégrité
et la maintenance WAL du cache partagé continuent de viser ce fichier. Le
cache sémantique dédié utilise les checkpoints automatiques de SQLite.

L’import a un budget de 30 secondes. S’il expire, la première recherche
concernée réutilise un instantané dédié valide ou reconstruit le cache depuis
Smart Environment. Le manifeste des capacités indique un chargement en cours
pendant l’import et son repli. Les autres processus attendent le verrou SQLite
dédié dans leurs workers. Lors de la création simultanée d’une base neuve,
un backend peut encore recevoir un TIMEOUT transitoire pendant la création du
schéma. La requête suivante réessaie.

Pour environ 7 300 notes et 45 400 sections, prévoir environ 70 Mo pour le
fichier dédié et autant pour son WAL temporaire pendant l’import. Conserver
les tables sémantiques d’origine tant que le retour arrière doit réutiliser
le cache. L’ancienne base contient aussi les données du cache du coffre et
d’Operon. Après vérification de la migration, un nettoyage ultérieur peut
cibler les seules tables sémantiques d’origine. Une version antérieure pourra
les reconstruire depuis les sources, avec le coût d’un premier chargement.

### Recherche par sections

`granularity: sections` ou `both` charge les vecteurs de sections à la première requête de ce type, jamais au préchauffage : un runtime qui ne cherche que des notes garde son empreinte mémoire précédente. Les vecteurs de sections restent en mémoire dans un seul tableau float32 pendant toute la vie du processus. Le premier chargement à froid lit une seule fois les enregistrements sources de Smart Connections pour les notes et les sections ; ensuite, les références des sections viennent du cache sémantique dédié et seuls les vecteurs sont relus dans `smart_blocks/<empreinte du modèle>`. Le cache des sections se rafraîchit quand les enregistrements sources, le modèle actif ou ce fichier de vecteurs de blocs (date de modification ou taille) changent, avec le même TTL que les notes. Chaque résultat de section lit sa note pour comparer ses lignes par hash, même sans `with_snippets`. La recherche d’une section déplacée est bornée par requête (200 000 lignes hachées) ; au-delà, les sections déplacées restantes indiquent `lines_verified: false` (une section dont les lignes indexées concordent encore par hash garde `lines_verified: true`). La recherche ne va jamais au-delà de la fin de la note.

Mesure locale du 16 novembre 2026 (pas un engagement de service) : un coffre de 6 889 notes avec 44 924 vecteurs de sections de 640 dimensions. Premier chargement à froid des notes et des sections : 7,7 à 8,2 s (notes seules : 5,5 s). Chargement depuis le store partagé dans un nouveau processus : 0,45 à 0,56 s pour les sections, après 0,7 à 0,9 s pour les notes. Classement des sections : 50 à 85 ms par requête, en plus de l’embedding de la requête. Les sections ajoutent environ 123 Mo de mémoire résidente (110 Mo de vecteurs, 13 à 15 Mo de références).

## Mode dégradé

Si Obsidian REST n’est plus joignable mais que le cache partagé est chaud, le backend peut encore servir des opérations de lecture seule pour :

- `obsidian_read_note`
- `obsidian_list_notes`

Le but est de garder le MCP utile quand Obsidian tombe temporairement, tout en rendant l’état explicite.

Si une première lecture ou recherche arrive pendant que le cache filesystem est encore en construction, la tool attend brièvement que le cache soit prêt, puis renvoie les stats cache si le vault reste indisponible. Sur gros coffre, utiliser `obsidian_runtime_maintenance` avec `refresh_all` comme gate manuelle de readiness.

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

### Serveur de ressources OAuth 2.1 et découverte RFC 9728

Lorsque le transport HTTP fonctionne avec `MCP_AUTH_MODE=oauth`, Optimike
valide les access tokens JWT asymétriques contre le JWKS configuré
(`OAUTH_ISSUER_URL`, `OAUTH_AUDIENCE`, `OAUTH_JWKS_URI` facultatif). Conformément
à la RFC 9068, les jetons doivent porter un claim `scope`/`scp` non vide et un
identifiant client `client_id` (ou `cid`) sous forme de chaîne ; les jetons
contenant uniquement `azp` sont refusés en HTTP `401`. Si votre fournisseur
d’identité émet `azp` par défaut, activer son profil d’access token RFC 9068.

Pour activer la découverte native RFC 9728 (*Protected Resource Metadata*) des
clients MCP OAuth, configurer aussi `OAUTH_RESOURCE_URL` (utiliser la base
`.../mcp`, par exemple `https://mcp.example.com/mcp`, pour couvrir tous les
profils `/mcp/*` ; un suffixe de profil tel que
`https://mcp.example.com/mcp/operational` ne rend découvrable que ce profil) :

- `OAUTH_RESOURCE_URL` doit utiliser `https://` (`http://127.0.0.1`,
  `http://localhost` et `http://[::1]` ne sont autorisés que hors
  `NODE_ENV=production`) et ne doit contenir ni identifiants, ni paramètres de
  requête, ni fragment, ni slash final sur un chemin non racine, ni segments
  non canoniques ou hors `[A-Za-z0-9._~-]` (comme la syntaxe de routage Hono
  `:` ou `*`). Une valeur invalide arrête le démarrage avec
  `oauth_resource_url_invalid` sans réafficher la valeur.
- Lorsque la découverte RFC 9728 est active (`MCP_AUTH_MODE=oauth` avec
  `OAUTH_RESOURCE_URL`), `OAUTH_ISSUER_URL` suit la même garde stricte
  (`https://`, ou `http://` loopback hors `NODE_ENV=production`, sans
  identifiants, requête ni fragment) ; une valeur invalide arrête le démarrage
  avec `oauth_issuer_url_invalid` sans réafficher la valeur. Aligner
  `OAUTH_AUDIENCE` sur `OAUTH_RESOURCE_URL` pour la compatibilité RFC 8707
  (*Resource Indicators*, notamment pour ChatGPT et claude.ai).
- `OAUTH_ALLOWED_SUBJECTS` (facultatif) liste les comptes autorisés à utiliser
  le serveur. Sans cette variable, tout compte qui obtient de votre fournisseur
  d’identité un jeton valable pour cette audience est accepté. Voir
  [Limiter le serveur à vos comptes](#limiter-le-serveur-à-vos-comptes).
- Lorsque `MCP_AUTH_MODE=oauth` et `OAUTH_RESOURCE_URL` sont configurés, le
  serveur expose en lecture seule `GET /.well-known/oauth-protected-resource`
  et `GET /.well-known/oauth-protected-resource/mcp` (ainsi que la route
  RFC 9728 insérée avant le chemin si `OAUTH_RESOURCE_URL` emploie un suffixe
  de profil dédié tel que `/mcp/operational`) avec `resource`,
  `authorization_servers`, `bearer_methods_supported: ["header"]` et
  `scopes_supported` (uniquement si `MCP_AUTH_REQUIRED_SCOPES` est défini). Ces
  endpoints héritent du rate-limit pré-authentification, de la politique
  `MCP_ALLOWED_ORIGINS` / CORS et des en-têtes de sécurité du serveur HTTP,
  sans jamais exposer de secret ni de chemin du coffre.
- Les réponses OAuth `401` et `403` émettent `WWW-Authenticate: Bearer` avec
  `resource_metadata="<metadataUrl>"` (si `OAUTH_RESOURCE_URL` est défini) et
  `error="invalid_token"` ou `error="insufficient_scope"` selon RFC 6750 /
  RFC 9728. Le `403` d’un compte absent de la liste n’a pas de code `error`.
  Quand aucun de ces paramètres ne s’applique, l’en-tête est `Bearer realm="mcp"`.
- En mode `MCP_AUTH_MODE=jwt` ou sans authentification (développement), les
  routes `/.well-known/oauth-protected-resource*` renvoient toujours `404` et
  aucun en-tête `WWW-Authenticate` n’est émis.

#### Limiter le serveur à vos comptes

Mettre dans `OAUTH_ALLOWED_SUBJECTS` le claim `sub` de chaque compte autorisé,
séparés par des virgules ou des retours à la ligne, puis redémarrer le serveur :

```dotenv
OAUTH_ALLOWED_SUBJECTS=id-du-premier-compte,id-du-second-compte
```

- **Où trouver un `sub`.** C’est l’identifiant de l’utilisateur chez votre
  fournisseur d’identité : dans Auth0, le `user_id` sur la page de l’utilisateur.
  Si votre fournisseur donne un `sub` différent à chaque application, lister le
  `sub` de chaque jeton d’accès émis pour ce serveur, pas celui d’une autre
  application. Ne pas coller un jeton dans un site web pour le lire.
- **Comparaison.** Exacte et sensible à la casse. Un jeton sans `sub` sous forme
  de texte est refusé. Les espaces autour d’une entrée sont ignorés ; `|`, `:`,
  `/`, `;` et les espaces internes font partie de l’entrée.
- **Limites.** Un `sub` qui contient une virgule, ou qui commence ou finit par un
  espace, ne peut pas être listé : une virgule sépare toujours deux entrées. Dans
  un fichier `.env`, mettre la valeur entre guillemets si elle contient `#`, sinon
  la suite est lue comme un commentaire.
- **Démarrage.** Une variable présente mais sans aucun compte arrête le démarrage,
  tout comme une liste en HTTP dans un autre mode que `oauth`, où elle ne
  protégerait rien. Le message est `oauth_allowed_subjects_invalid` et n’affiche
  jamais la valeur. Le transport stdio ignore une liste valide.
- **À vérifier après chaque démarrage.** Sans la variable, tous les comptes sont
  acceptés : un mauvais fichier d’environnement ne provoque donc aucune erreur.
  Lire la dernière ligne `"operation":"oauthAccountAllowlist"` de `combined.log`,
  dans `LOGS_DIR` : son `timestamp` doit être celui de ce démarrage, et elle doit
  dire `"enabled":true`. `"enabled":false` veut dire qu’aucune liste n’est active.
  La ligne ne nomme jamais un compte. Elle demande `MCP_LOG_LEVEL` à `info` (par
  défaut) ou `debug`.
- **Refus.** `/mcp`, chaque profil `/mcp/*`, `/statusz` et `/external-handoff`
  répondent `403` avec `WWW-Authenticate: Bearer` et sans code `error` : le jeton
  est valable, et se reconnecter avec le même compte ne change rien. Le journal
  note l’opération `oauthAccountRejected`, sans le compte.

Vérification locale via `npm run test:http-multiclient` (qui exécute
`scripts/test-oauth-rfc9728.mjs`).

### Compatibilité des résultats HTTP directs avec ChatGPT

Les connecteurs HTTP directs de ChatGPT peuvent supprimer une clé JSON racine
`"content"` dans les résultats d’outils réussis (le même comportement client
contourné dans le proxy stdio par `MCP_PROXY_CHATGPT_RESULT_COMPAT=1`). Définir
`MCP_HTTP_CHATGPT_RESULT_COMPAT` pour activer le contournement :

- `off` (défaut) : aucune transformation n’est appliquée.
- `auto` : renomme une clé racine unique `"content"` en `"note_content"` dans
  les réponses `tools/call` réussies uniquement pour les sessions identifiées
  comme ChatGPT / OpenAI via `clientInfo.name` lors de `initialize` ou l’en-tête
  HTTP `User-Agent` (jamais pour `claude`, `anthropic`, `codex`, `antigravity`
  ni les clients MCP standards).
- `always` : applique le renommage à toutes les réponses `tools/call` HTTP
  réussies.

Les erreurs, les collisions où `note_content` existe déjà, les clés
dupliquées, les clés imbriquées et les textes non JSON restent inchangés. Une
valeur invalide arrête le démarrage avec `http_chatgpt_result_compat_invalid`
sans réafficher la valeur rejetée. Vérification locale via
`npm run test:http-chatgpt-result-compat`.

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
| `MCP_SQLITE_JOURNAL_SIZE_LIMIT_MB` | `64` | 0–4096 | taille à laquelle le WAL de chaque cache est tronqué après un checkpoint complet (`0` = défaut SQLite, pas de troncature) |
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
5. Une note `date_preparation_unverified` se libère au prochain plan de texte ou
   de propriétés après une minute de calme, ou avec `obsidian_operation_close` et `datePreparationPaths` ; repli hors ligne :
   `scripts/release-date-preparation-lock.mjs`, Obsidian et backend arrêtés.
   Voir [Clôture administrative](docs/administrative-closure.fr.md).
6. `date_preparation_unverified` nomme le contrôle en échec dans
   `preparationCheck` (liste fermée, sans chemin ni valeur), aussi journalisé
   en avertissement. Les notes verrouillées avant le Bridge 0.9.2 parce que FDM
   y avait écrit leur vraie date de création, antérieure, restent verrouillées
   jusqu'à ce prochain plan ; pour les vérifier d'abord, suivre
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

### Alertes du journal de sauvegarde (lecture seule)

`obsidian_save_journal_alerts` lit les alertes du journal de sauvegarde tenu
par l’extension Obsidian Desktop `optimike-save-journal`, en deux listes
séparées :

- `losses` : les alertes de perte (une version enregistrée qui a disparu),
  ouvertes ou closes ;
- `publicationsToVerify` : les publications d’agent qu’aucun serveur n’a
  confirmées. C’est une incertitude, pas une perte, et elle n’est jamais
  comptée comme telle. Chacune donne son plan, son état (`prepared`,
  `observed`, `diverged`, avec `abandonedAt` quand un serveur l’a abandonnée),
  la raison du store, l’empreinte SHA-256, la taille et le contrôle de la copie
  gardée, la commande `reader.cjs get`, et `obsidian_note_create_status` sur
  son plan.

Les listes sont celles du journal (`publicationsToVerify()` du store, attente
comprise). `state` vaut `open` (par défaut), `closed` (traitées, gardées comme
historique avec leur résolution) ou `all` ; `limit` borne une page et
`nextCursor` la reprend, y compris après un redémarrage, pour le même état et
le même journal seulement. Avec `alertId` et `includeBytes`, les octets gardés
d’une alerte reviennent avec leur SHA-256 recalculé.

Lecture seule : l’outil ne marque jamais une alerte comme vue ou traitée, ne
règle ni ne confirme aucun plan, et n’écrit ni dans le journal ni dans le
coffre ; il répond pendant une suspension du journal. La restauration dans le
coffre reste une écriture gouvernée : voir
[Revenir à une version du journal de sauvegarde](docs/headless-server-profile.fr.md#revenir-à-une-version-du-journal-de-sauvegarde)
pour la voie et ce qu'elle remet.

Réglages :

- `MCP_SAVE_JOURNAL_DIR` : le dossier du journal sur cette machine (celui qui
  contient `journal-generation-1.sqlite`). Sans lui, l’outil n’est pas enregistré.
  Un dossier sans journal reçoit une erreur explicite `save_journal_absent`,
  jamais une liste vide.
- `MCP_SAVE_JOURNAL_READER_MODULE` (facultatif) : le `reader.cjs` à charger.
  Par défaut, celui de ce dépôt (`plugins/optimike-save-journal`). Un module
  situé dans le coffre est refusé (`save_journal_reader_in_vault`) : aucun code
  n’est chargé depuis le coffre. Une installation npm jusqu’à la version
  3.23.5 ne le contient pas : réglez ce chemin, sinon l’outil répond
  `save_journal_reader_unavailable`.

Limite : le serveur ne voit le journal que s’il tourne sur la même machine que
l’Obsidian Desktop qui le tient. Aucun export, aucune copie ni aucun autre
canal n’apporte le journal à un serveur situé ailleurs.

### Être prévenu des alertes du journal de sauvegarde

`scripts/notify-save-journal-alerts.mjs` prévient le propriétaire que le journal de
sauvegarde a des alertes ouvertes, par exemple par e-mail, sans que personne
n’interroge le serveur. Une tâche planifiée la lance sur l’ordinateur qui tient le
journal. Elle est séparée du serveur MCP, et n’a besoin ni du serveur ni d’Obsidian.

```bash
node /path/to/optimike-obsidian-mcp/scripts/notify-save-journal-alerts.mjs \
  --journal /path/to/journal-folder --state /path/to/notifier/state.json \
  --lang fr --mail-to you@example.com -- /path/to/program argument
```

- Elle compte tout ce que `obsidian_save_journal_alerts` donne comme ouvert :
  pertes, publications à vérifier, causes de refus actives et notes non lues. Elle
  ne fait que lire le journal, et ne marque rien comme vu ni traité.
- Le message donne le nombre d’alertes et où les lire. Il ne contient jamais de nom
  de note, chemin, contenu, empreinte, nom de coffre ni nom de machine.
- Une alerte nouvelle est annoncée une fois, puis rappelée toutes les
  `--remind-hours` (24 par défaut) tant qu’une alerte reste ouverte. Rien ne part
  quand tout est traité.
- Le programme est lancé sans shell et reçoit le message sur son entrée standard.
  Après toute issue autre que le code de sortie `0`, le passage suivant renvoie : un
  message peut arriver deux fois.
- **Le programme doit sortir avec `0` seulement s’il a accepté le message.** La
  commande se fie à ce code : un programme qui sort avec `0` sans lire le message est
  compté comme l’ayant envoyé. N’utilisez pas d’enveloppe qui masque le code de sortie.
- Un journal absent, illisible, d’une version inconnue, en mode WAL, ou qui n’est pas
  celui que son registre de générations a inscrit, envoie « vérification impossible »
  au lieu de rester silencieux. Un fichier d’état abîmé aussi.
- `--state` est un petit fichier propre à la commande, un par journal. Il est refusé
  dans le coffre et dans le stockage du journal. Si le dossier du journal est déplacé,
  les alertes ouvertes sont annoncées de nouveau.
- Les erreurs de la commande sont des textes fixes, et ce que le programme affiche est
  écarté : un fichier de log ne garde ni chemin ni adresse. Quand un message n’est pas
  remis, la sortie donne l’étape en échec (`start`, `input`, `exit`, `signal`,
  `timeout`) et son code. Pour lire l’explication du programme lui-même, lancez-le à la
  main dans un terminal.
- `--dry-run` affiche ce qui partirait, sans rien lancer ni écrire. `--test-message`
  envoie un message marqué TEST et ne lit aucun journal. `--lang fr` écrit en
  français. `--help` liste les autres options.

| Code de sortie | Sens |
| --- | --- |
| `0` | vérifié ; rien à envoyer, ou message accepté par le programme |
| `1` | erreur imprévue ; rien n’est noté comme annoncé |
| `2` | mauvais usage ; rien n’a été vérifié ni envoyé |
| `3` | vérification impossible ; le propriétaire a été prévenu, maintenant ou avant |
| `4` | remise du message non certaine, ou non notée ; renvoyé au passage suivant |
| `5` | vérification impossible, et remise du message non certaine ou non notée |
| `6` | un autre passage est en cours ; rien n’a été fait |

La commande est livrée dans le paquet npm et dans le dépôt. Elle n’est pas dans
l’image Docker, qui ne contient que le serveur : lancez-la sur l’hôte qui tient le
journal.

**Un dossier privé pour l’état.** Le fichier d’état contient des clés opaques et des
dates, aucun nom de note. Gardez-le, avec le log, dans un dossier que seul votre compte
peut lire :

- macOS et Linux : `mkdir -p -m 700 /path/to/notifier`. Le fichier d’état est créé en
  mode `0600`.
- Windows : le fichier prend les droits de son dossier. Un dossier sous
  `%LOCALAPPDATA%` ne donne normalement accès qu’à votre compte, à `SYSTEM` et aux
  administrateurs. Ailleurs, retirez les droits hérités :
  `icacls "C:\path\to\notifier" /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F"`
  dans PowerShell. Vérifiez avec `icacls "C:\path\to\notifier"` qu’aucun autre
  utilisateur ni groupe, comme `Utilisateurs` ou `Tout le monde`, n’apparaît.

**E-mail avec msmtp.** La commande ne contient aucun code d’envoi.
[msmtp](https://marlam.de/msmtp/) est un programme standard qui convient, avec ce
`~/.msmtprc` (`chmod 600`) :

```text
account save-journal
host smtp.example.com
port 465
tls on
tls_starttls off
auth on
user you@example.com
from you@example.com
passwordeval "/usr/bin/security find-generic-password -s save-journal-mail -w </dev/null"
```

msmtp lit le mot de passe dans le trousseau du système ; il n’est dans aucun fichier
ni aucun argument. Enregistrez-le une fois, en le tapant à l’invite :

- macOS : `security add-generic-password -a you@example.com -s save-journal-mail -w`
- Linux : `secret-tool store --label="Save journal mail" service save-journal-mail`,
  avec `passwordeval "secret-tool lookup service save-journal-mail </dev/null"`
- Windows : un programme d’envoi qui lit son mot de passe dans le Gestionnaire
  d’identification. Un fichier `.cmd` ou `.bat` est refusé, car il exige un shell.

Utilisez un mot de passe d’application si votre fournisseur en propose. Vérifiez avec
`--test-message` avant de planifier, et planifiez la tâche pour l’utilisateur dont le
trousseau contient le mot de passe.

**macOS** : `~/Library/LaunchAgents/local.save-journal-alerts.plist`, chargé avec
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.save-journal-alerts.plist` :

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.save-journal-alerts</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>/path/to/optimike-obsidian-mcp/scripts/notify-save-journal-alerts.mjs</string>
    <string>--journal</string><string>/path/to/journal-folder</string>
    <string>--state</string><string>/path/to/notifier/state.json</string>
    <string>--lang</string><string>fr</string>
    <string>--mail-to</string><string>you@example.com</string>
    <string>--</string>
    <string>/opt/homebrew/bin/msmtp</string>
    <string>--account=save-journal</string>
    <string>you@example.com</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>900</integer>
  <key>StandardOutPath</key><string>/path/to/notifier/run.log</string>
  <key>StandardErrorPath</key><string>/path/to/notifier/run.log</string>
</dict></plist>
```

**Linux** : deux unités utilisateur, démarrées avec `systemctl --user enable --now save-journal-alerts.timer` :

```ini
# ~/.config/systemd/user/save-journal-alerts.service
[Service]
Type=oneshot
ExecStart=/usr/bin/node /path/to/optimike-obsidian-mcp/scripts/notify-save-journal-alerts.mjs --journal /path/to/journal-folder --state /path/to/notifier/state.json --lang fr --mail-to you@example.com -- /usr/bin/msmtp --account=save-journal you@example.com

# ~/.config/systemd/user/save-journal-alerts.timer
[Timer]
OnCalendar=*:0/15
Persistent=true
[Install]
WantedBy=timers.target
```

**Windows**, dans PowerShell :

```powershell
$action = New-ScheduledTaskAction -Execute 'C:\Program Files\nodejs\node.exe' -Argument '"C:\path\to\optimike-obsidian-mcp\scripts\notify-save-journal-alerts.mjs" --journal "C:\path\to\journal-folder" --state "C:\path\to\notifier\state.json" --lang fr --mail-to you@example.com -- "C:\path\to\mail-program.exe" you@example.com'
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'Save journal alerts' -Action $action -Trigger $trigger -Settings $settings
```

Limites : personne n’est prévenu si l’ordinateur est éteint ou en veille, si sa
session est fermée ou s’il n’a pas de réseau. La tâche ne peut pas signaler sa propre
absence : regardez de temps en temps son dernier passage. Elle dit ce que le
journal a enregistré : elle ne vérifie pas qu’Obsidian et l’extension tournent. Elle
compare un passage au suivant : une note redevenue lisible puis de nouveau illisible
entre deux passages n’est pas annoncée de nouveau avant le prochain rappel.

### Être prévenu que Sync est bloqué ou arrêté

La même commande surveille le reçu décrit dans [Reçu Sync externe](#reçu-sync-externe)
avec `--sync-receipt`. Elle ne fait que lire le reçu. Lancez-la sur l’ordinateur qui
fait tourner le producteur, dans une tâche planifiée séparée : un producteur arrêté ne
peut pas le signaler lui-même.

```bash
node /path/to/optimike-obsidian-mcp/scripts/notify-save-journal-alerts.mjs \
  --sync-receipt /path/to/sync/receipt.json --state /path/to/notifier/sync-state.json \
  --lang fr --mail-to you@example.com -- /path/to/program argument
```

| Ce que montre le reçu | Message |
| --- | --- |
| état `error` avec un champ `refusal`, quel que soit son code | « refusée par sécurité », tout de suite |
| plus vieux que `--sync-stale-minutes` (15 par défaut) dans tout état, `running` compris ; absent ; illisible ; daté dans le futur au-delà de ce délai | « aucun signe récent », tout de suite |
| aucune passe réussie depuis `--sync-error-minutes` (30 par défaut) à compter du premier contrôle qui n’en a pas vu, sans refus | « en échec depuis plus de 30 minutes » |
| une passe réussie après un de ces messages ; un succès absent ou antérieur, ou des dates incohérentes ou futures, ne prouvent rien | « elle a repris », une fois |

- Chaque sorte de message part une fois, puis de nouveau toutes les `--remind-hours`
  tant que cela dure. Une erreur isolée n’envoie rien.
- `--sync-stale-minutes` doit dépasser le temps entre deux passes plus le
  `--timeout-seconds` du producteur. Sinon, une synchronisation saine est annoncée
  comme silencieuse.
- Si la vérification elle-même n’a pas tourné pendant plus de `--sync-stale-minutes`
  (ordinateur en veille), les deux délais repartent, une seule fois jusqu’au retour à
  la normale : le producteur se réveille en même temps qu’elle. Un refus reste annoncé
  tout de suite. Pendant ce temps, un reçu absent ou illisible donne le code de sortie
  `0` et `"sync":"waiting"` : personne n’a encore été prévenu.
- Un refus reste ce qui est signalé tant que le reçu le montre, même si le reçu est vieux.
- Quand le reçu concerne un autre dossier ou un autre réglage du client (coffre distant,
  mode de synchronisation ou dossier de configuration), le suivi repart de zéro : la fin
  du blocage précédent n’est pas annoncée. Seules des empreintes opaques sont gardées.
- Le message et la sortie ne contiennent jamais le code du refus, un chemin ni un nom.
  Le code se lit dans le reçu.
- `--journal` et `--sync-receipt` peuvent être donnés ensemble, avec un seul fichier
  d’état et un message par sujet, ou dans des tâches séparées. `--state` est refusé à
  la place du reçu et dans un dossier qui contient `.obsidian`. Les garanties,
  `--dry-run`, `--test-message` et les codes de sortie sont ceux de la section
  précédente. Un reçu absent ou illisible, une fois annoncé, donne `3` ; un refus, une erreur ou un reçu
  trop vieux annoncé donne `0`.

**macOS**, toutes les 5 minutes : `~/Library/LaunchAgents/local.sync-alerts.plist`, chargé avec
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.sync-alerts.plist`. Le
dossier privé et msmtp se préparent comme dans la section précédente :

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.sync-alerts</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>/path/to/optimike-obsidian-mcp/scripts/notify-save-journal-alerts.mjs</string>
    <string>--sync-receipt</string><string>/path/to/sync/receipt.json</string>
    <string>--state</string><string>/path/to/notifier/sync-state.json</string>
    <string>--lang</string><string>fr</string>
    <string>--mail-to</string><string>you@example.com</string>
    <string>--</string>
    <string>/opt/homebrew/bin/msmtp</string>
    <string>--account=save-journal</string>
    <string>you@example.com</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>300</integer>
  <key>StandardOutPath</key><string>/path/to/notifier/sync-run.log</string>
  <key>StandardErrorPath</key><string>/path/to/notifier/sync-run.log</string>
</dict></plist>
```

Limites : personne n’est prévenu si l’ordinateur est éteint, en veille ou sans réseau.
Un message qui n’a pas pu partir est réessayé à chaque passage. Un blocage qui commence
et se termine entre deux passages n’est pas annoncé.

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

- `SMART_ENV_DIR`
- l’accès local lisible au coffre via `OBSIDIAN_VAULT` (requis dans tous les modes, y compris en mode `live`, pour vérifier les candidats selon la politique de lecture directe ; renvoie `semantic_vault_unavailable` si le coffre est illisible ; les fichiers `.canvas` et les extraits des fichiers liés sont exclus de la recherche sémantique même en mode `live`)
- la disponibilité du provider d’embedding
- l’état runtime via `obsidian_runtime_status`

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
