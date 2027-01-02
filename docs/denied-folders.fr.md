# Interdire des dossiers à l’IA

English version: [denied-folders.md](denied-folders.md)

Certains dossiers d’un coffre ne regardent pas une IA : journal intime, santé, dossiers clients. Une ligne suffit à les fermer. Nommez les dossiers à fermer : les outils de ce serveur n’en montrent pas les notes à l’IA et n’y écrivent pas. Elle peut encore vérifier un titre ou un lien qu’elle devine, ou lire ces notes par un autre accès à votre disque.

```text
OBSIDIAN_DENIED_FOLDERS=Journal intime, Clients/Santé
```

- Écrire chaque dossier depuis la racine du coffre, séparé par des virgules. Pas de guillemets autour des noms, pas de caractère générique. Un dossier ferme tout ce qu’il contient.
- Pour un dossier dont le nom contient une virgule, écrire toute la valeur comme une liste JSON : `["Clients, anciens", "Journal intime"]`. Dans la forme simple, le serveur refuse de démarrer quand une virgule pourrait appartenir au nom d’un vrai dossier.
- `OBSIDIAN_VAULT` doit aussi donner le dossier du coffre, même quand Obsidian est ouvert : le serveur y vérifie les noms.
- Redémarrer le serveur après un changement. Il affiche alors `Protection active: 2 folders closed to AI access.`, et `obsidian_runtime_status` dit la même chose : le nombre, jamais les noms.
- Donner la même valeur à chaque processus qui sert ce coffre : le serveur HTTP partagé, et chaque proxy stdio placé devant. Voir [Un serveur partagé, plusieurs clients](#un-serveur-partagé-plusieurs-clients).

**Installé avec une phrase** (`npx -y optimike-obsidian-mcp@latest`) ? Ne pas écrire cette variable : utiliser `setup --denied-folders "Journal intime"`, une fois par dossier. La commande vérifie chaque nom, donne la même liste à toutes les applications d’IA et la garde après une mise à jour. Un `OBSIDIAN_DENIED_FOLDERS` trouvé dans les réglages d’une application ne fait qu’ajouter des dossiers, et les applications risquent alors de ne plus s’accorder. Pour rouvrir un dossier : `setup --reopen-folders "Journal intime"`, puis votre clic dans Obsidian. Les noms sont gardés en clair sur cet ordinateur, hors du coffre.

Sans ce réglage, rien ne change. `OBSIDIAN_VAULT_EXCLUDE_PATTERNS` garde son sens : il écarte le bruit des parcours, et ne ferme pas une note à une lecture ou à une écriture directe.

## Ce que l’IA obtient

- **Des réponses sans les notes fermées** : la recherche, les listes, les liens, les tâches et l’état du serveur n’en donnent ni le texte, ni les titres, ni les chemins, ni les étiquettes, ni les propriétés, et ne les comptent pas. Les exceptions sont dans [Ce que le réglage ne protège pas](#ce-que-le-réglage-ne-protège-pas). Les Bases ne s’interrogent pas tant qu’un dossier est fermé : voir [Ce qui s’arrête](#ce-qui-sarrête-tant-quun-dossier-est-fermé).
- **Un refus clair** quand elle demande le dossier lui-même : `reasonCode: "denied_folder"`. La réponse est la même pour une note qui existe et pour une note qui n’existe pas. Elle confirme en revanche qu’un dossier est fermé.
- **Aucune écriture dedans**, et aucun déplacement vers ce dossier ou depuis ce dossier. Un plan préparé avant la fermeture ne peut plus être lu, appliqué ni repris, et les changements faits dans le dossier ne sont plus [annulables](undo.fr.md#avec-un-dossier-interdit-à-lia). L’annulation répond alors seulement que ce changement ne peut pas être annulé ici (`undo_not_recorded`) : donner la vraie raison révélerait qu’il touchait un dossier fermé.

La casse, les formes Unicode, `..`, les barres inversées, les points en fin de nom, les liens symboliques et les jonctions n’ouvrent pas le dossier. Sous Linux, des dossiers dont les noms ne diffèrent que par la casse sont fermés ensemble.

### Une note qui cite une note fermée

Une note ouverte qui contient `[[Mon journal de mai]]` contient ce titre dans son propre texte. Le serveur rend le texte de la note tel quel et n’ajoute rien : le lien se présente comme un lien vers une note qui n’existe pas. Si un titre est sensible, ne pas l’écrire dans une note ouverte.

### Un serveur partagé, plusieurs clients

Le proxy stdio demande au serveur partagé s’il ferme des dossiers, et compare :

- **Seul le serveur a le réglage** : le proxy refuse toute racine externe qui contient le coffre ou qui se trouve dedans, et toutes les racines externes quand il ne connaît pas le même coffre (`EXTERNAL_ROOT_PATH_NOT_ALLOWED`). Les autres racines répondent encore.
- **Seul le client a le réglage, ou les deux diffèrent** : le proxy ne démarre pas et dit pourquoi. Si le serveur change ensuite, chaque outil répond `denied_folders_mismatch` jusqu’à ce que les deux aient la même valeur. Après l’[installation en une phrase](getting-started.fr.md), cela arrive aux sessions d’IA déjà ouvertes quand vous changez une liste qui n’était pas vide : redémarrez vos applications d’IA.

Deux serveurs aux réglages différents peuvent partager un fichier de cache (`OBSIDIAN_SHARED_CACHE_DB_PATH`), mais c’est à éviter : celui qui est fermé ne sert toujours rien, tandis que l’autre continue d’écrire le texte des notes fermées dans ce fichier, et les perd dans ses propres réponses chaque fois que le premier les retire. Donner le même réglage aux deux, ou un cache à chacun.

## Quand le réglage est faux

Le serveur ne démarre pas et dit pourquoi sur sa sortie d’erreur (`denied_folders_invalid`) : dossier inexistant, caractère générique, guillemet, `..`, chemin de disque, `/` ou `.` (tout le coffre), virgule ambiguë, valeur sans aucun nom, ou `OBSIDIAN_VAULT` absent. Il refuse aussi de démarrer quand `MCP_ASSET_FOLDER` se trouve dans un dossier fermé.

Le nom du réglage est contrôlé aussi, par le serveur et par le proxy stdio. `OBSIDIAN_DENIED_FOLDER`, `OBSIDIAN_DENY_FOLDERS`, `obsidian_denied_folders` ou une espace après le nom pourraient laisser le dossier ouvert : le serveur ne démarre pas et donne le bon nom. Un nom qui n’y ressemble pas du tout ne peut pas être reconnu : [vérifier que la protection est active](#vérifier-que-la-protection-est-active).

**Dossier renommé, déplacé ou supprimé pendant que le serveur tourne** : le serveur ne peut plus savoir quelles notes étaient fermées. Chaque outil qui lit ou écrit le coffre répond `denied_folder_missing` jusqu’à ce que le dossier soit rétabli, ou le réglage corrigé et le serveur redémarré. Une note que vous sortez vous-même du dossier devient une note ordinaire. Le réglage suit le nom, pas le contenu : si un nouveau dossier reprend l’ancien nom, même vide, le dossier renommé devient ouvert sans avertissement.

## Ce qui s’arrête tant qu’un dossier est fermé

Certaines réponses sont calculées par Obsidian ou Operon sur tout le coffre et ne peuvent pas être séparées. Elles sont refusées, plutôt que rendues avec une fuite. Un outil éteint le dit (`denied_folders_tool_off`) et nomme un remplaçant quand il existe :

- **les Bases ne s’interrogent pas** : `bases_query`, `bases_check` et `bases_rows_patch_*`. Obsidian calcule les filtres, les formules et les tris d’une Base sur toutes les notes, fermées comprises, avant que ce serveur puisse en retirer une ligne ; un résultat, un compte ou un avertissement peut alors contenir ce qu’il y a lu. L’IA peut encore chercher et lire les notes ouvertes, lire le texte d’une Base (`bases_get_schema`), la modifier, et changer les propriétés d’une note. Sans Obsidian, `bases_query` répond comme avant : ce serveur écarte les notes fermées avant de calculer ;
- `obsidian_save_journal_alerts` ;
- `operon_query_saved_filter`, `operon_find_tasks`, `operon_resolve_task`, `operon_get_relationships`, `operon_build_context`, `operon_get_timer_state`, `operon_get_diagnostics`, `operon_validate`, `operon_list_pending_recoveries`, `operon_recover_mutation`, `operon_create_periodic_task`, `operon_update_periodic_scheduling` ;
- écrire un texte qui contient `<%`, le début d’une commande de Templater (`denied_folders_template_code`) : réglé pour s’exécuter à la création d’une note, ce plugin pourrait y copier une note fermée. Pour la même raison, aucun nouveau fichier n’est fait à partir d’un texte du coffre qui en contient déjà : note déplacée sans Obsidian, tâche Operon créée depuis un modèle, convertie en note ou répétée. L’[annulation](undo.fr.md#avec-un-dossier-interdit-à-lia) refuse de même de rendre une note supprimée qui en contient ;
- lire ou lister un dossier caché du coffre (`.obsidian`, `.trash`, `.smart-env`…), racines externes comprises : Obsidian et ses extensions y gardent des titres et des notes supprimées ;
- viser la note active ou une note périodique d’Obsidian : nommer la note par son chemin ;
- déplacer ou supprimer une note ouverte liée à une note fermée, ou déplacer une note vers ou depuis un nom que porte une autre note, quand une note fermée cite cette autre par un lien court, ou donner un même nom à deux notes dans un même lot quand une note fermée a un lien vers ce nom, car Obsidian réécrirait ou casserait la note fermée, et modifier une tâche Operon en relation avec une tâche fermée. Le refus est le même quand trop de notes citent la note ouverte et qu’une note fermée est parmi elles, ou quand plus de 1000 la citent, pour qu’aucun nombre ne dise rien. Ces refus révèlent qu’un tel lien existe, pas de quelle note il s’agit ;
- créer une tâche Operon sans destination quand le dossier configuré dans Operon est fermé : donner `targetPath` ;
- sans Obsidian, toute lecture de tâches Operon, comme avec n’importe quelle autre exclusion ajoutée.

## Ce que le réglage ne protège pas

- **Une IA qui a un autre accès au disque.** Un agent de code qui peut lire des fichiers ou lancer un terminal, ou un autre serveur MCP, lit toujours le dossier. Ce réglage ne ferme que ce serveur.
- Les fichiers que ce serveur a déjà écrits sur l’ordinateur : son cache, ses journaux d’anciens plans et ses logs peuvent garder des traces plus anciennes. Le serveur ne les sert plus. Supprimer le cache s’il doit oublier.
- La page `/statusz` du serveur HTTP, réservée à l’exploitant : ses chiffres peuvent compter des notes fermées. Les outils ne donnent pas ces chiffres tant qu’un dossier est fermé.
- Un index Smart Connections, une sauvegarde ou une copie synchronisée faite par un autre programme.
- Un nombre, dans un cas. Un déplacement est aussi refusé quand plus de 200 fichiers seraient réécrits parce qu’ils citent, par un lien court, une autre note du nom quitté ou pris. Les notes fermées y comptent, et la réponse est alors `move_neighborhood_limit` au lieu de `denied_folder` : une IA qui compte les notes ouvertes apprend qu’il en existe de fermées, pas lesquelles.
- Un titre que l’IA devine déjà : elle peut écrire un lien vers ce titre dans une note ouverte, puis demander à déplacer cette note. Le refus lui dit que la note fermée existe, sans rien donner de son contenu.
- **Une extension d’Obsidian qui exécute du code écrit dans une note, ou qui y copie un résultat calculé** (Templater, Dataview et ses compléments, par exemple). Elle lit tout le coffre, et ce qu’elle écrit dans une note ouverte devient lisible. Ce serveur n’écrit pas `<%`, mais il ne connaît pas toutes les extensions : ne pas leur laisser exécuter automatiquement les notes nouvelles.
- Les liens physiques : un second nom du même fichier, placé dans un dossier ouvert, est un fichier ouvert.
- Ce qu’une IA a déjà lu dans d’anciennes conversations.

## Vérifier que la protection est active

Une version de ce serveur plus ancienne que ce réglage l’ignore sans rien dire et laisse le dossier ouvert. Vérifier une fois après une installation, une mise à jour ou un changement du réglage :

1. Demander à l’IA : « Appelle `obsidian_runtime_status` et donne-moi `deniedFolders`. » Elle doit répondre `Protection active: 2 folders closed to AI access.`, avec le nombre de dossiers nommés. Le serveur affiche la même ligne au démarrage.
2. **Pas de `deniedFolders` dans la réponse : rien n’est fermé.** Le réglage n’est pas arrivé au serveur, ou le serveur est trop ancien. Le mettre à jour, le redémarrer et redemander avant de laisser une IA utiliser le coffre.
3. Demander ensuite une note du dossier fermé, puis chercher un mot qui n’existe que là. La première demande doit être refusée, la seconde ne doit rien trouver.

Pour contribuer : `src/services/deniedFolders.ts` prend la seule décision. Un nouvel outil doit déclarer sa règle dans `src/mcp-server/deniedFoldersGate.ts` et ses appels dans `scripts/fixtures/denied-folders.mjs` ; sinon `npm run test:denied-folders` échoue. Il échoue aussi quand un argument de texte d’un outil n’est classé ni comme un chemin, ni comme autre chose. La suite relève aussi chaque fichier que le serveur ouvre dans le coffre, et échoue quand du code en ouvre un qui est fermé.
