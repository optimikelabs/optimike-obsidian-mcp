# Oracle Obsidian Desktop

[Read in English](native-oracle.md)

L’oracle capture ce qu’une version épinglée d’Obsidian Desktop renvoie pour un coffre synthétique. Le laboratoire est désactivé par défaut. Les commandes de capture, de rejeu et de fuzz exigent `OBSIDIAN_NATIVE_ORACLE_ENABLED=true`. Ce réglage s’applique uniquement à la commande de laboratoire.

La CI valide les captures et les comparateurs hors ligne. La qualification du rejeu sur le runtime et de ses empreintes est prévue en tranche 21 du portage headless.

## Capture

Utiliser Ubuntu 24.04 sous WSL 2, x86-64, avec un utilisateur non privilégié. Installer Node.js 22, `bubblewrap`, `xvfb`, `x11-xkb-utils`, `curl`, `dpkg` et les bibliothèques habituelles d’Obsidian Desktop. Le lanceur utilise findmnt, fourni par util-linux, pour identifier le système de fichiers. Exécuter depuis un checkout accessible dans WSL.

```bash
mkdir -p ~/tmp
OBSIDIAN_NATIVE_ORACLE_ENABLED=true node scripts/native-oracle/capture.mjs --out ~/tmp/obsidian-oracle.json
```

Le lanceur télécharge [le paquet Debian officiel d’Obsidian 1.15.1](https://github.com/obsidianmd/obsidian-releases/releases/tag/v1.15.1), vérifie le SHA-256 épinglé et l’extrait sous `~/tmp`. L’écran Xvfb et le profil Desktop sont isolés. Bubblewrap crée des espaces de processus, de réseau et d’IPC privés. Desktop voit les bibliothèques système, le harnais en lecture seule et le dossier temporaire. Il charge uniquement le plugin de capture inclus. CDP utilise les canaux du processus enfant pour l’amorçage. Le lanceur ferme les processus et efface le dossier temporaire à la sortie.

La [procédure Xvfb sans installation système](native-oracle.md#capture) extrait les paquets Ubuntu sous `~/tmp`. L’option `--deb` réutilise une copie du paquet épinglé. Le fichier de sortie doit être nouveau. Le dossier Xvfb portable et le fichier de sortie restent sous la responsabilité de l’opérateur.

Après `npm ci`, ajoutez `--bases-view-selection` pour capturer les limites de vue et les
filtres sur les fichiers. Ce corpus appelle le gestionnaire natif `base:query`
sur les vues d’origine et conserve les lignes JSON ordonnées et leur
frontmatter en cache. Après compilation du serveur, rejouez la capture avec
`node --test scripts/test-headless-bases-selection.mjs`. Dans un checkout
isolé, `node scripts/mutate-headless-bases-selection.mjs --view-selection`
éprouve les mêmes cas en modifiant le build le temps de chaque mutation.

Le [corpus des filtres enregistrés](../scripts/native-oracle/fixtures/bases-filter-lexing-1.15.1.json)
contient les notes de synthèse, les expressions et les résultats relevés hors
ligne avec l’analyseur de formules, les opérateurs et le lecteur de frontmatter
de la version épinglée. Il comprend les 691 observations de la relecture et
une série de variantes de séparateurs. Pour `"invalid"`, la CI exige un refus,
même si le filtre invalide de Desktop ne renvoie aucune ligne. Pour une
expression valide, un refus explicite est également accepté. Les captures du
prédicat de dossier vérifient les lignes indépendamment des contraintes de
langue et de tri du service.

Pour capturer la pagination et la portée de l’inventaire via la route réelle du
Bridge, compilez le plugin avec `npm ci --prefix plugins/obsidian-bases-bridge`
puis `npm run build --prefix plugins/obsidian-bases-bridge`. Passez ensuite
`--bases-bridge-query plugins/obsidian-bases-bridge/build` à la commande de
capture. Le lanceur installe ce build dans le coffre isolé et appelle le
gestionnaire de requête dans Desktop. Le même test de rejeu vérifie la capture.

### Données lues

- Inventaire via `Vault.getFiles()` et SHA-256 du contenu lu par `Vault.read()` pour chaque chemin Markdown. La capture indique le système de fichiers du coffre synthétique.
- Frontmatter, tags, liens du corps, embeds, liens de propriétés et résolutions via `MetadataCache` et `getAllTags`. Le plugin attend que le cache soit prêt, que les compteurs internes d’indexation et de résolution de la version épinglée atteignent zéro et que chaque note possède ses deux tables de résolution. Il échoue si ces données manquent.
- Chemins produits par `BasesView.data.data` au rappel `onDataUpdated`, grâce à [l’API publique des vues Bases](https://docs.obsidian.md/plugins/guides/bases-view). Le corpus définit une vue nommée par fichier. La capture substitue le type de vue sur disque pour lire les lignes du moteur natif et conserve les filtres et le YAML à l’octet près. La capture retient la dernière mise à jour après 250 ms sans nouveau rappel, y compris si elle contient zéro ligne. Un échec d’enregistrement ou d’ouverture, l’absence de rappel ou une vue qui ne se stabilise pas est signalé comme indisponible.

### Essais avec Desktop Windows

La capture Linux utilise son propre écran. Pour un essai séparé qui lance
Obsidian.exe avec un profil jetable, transmettre le PID et le profil relevés au
lancement à [`windowsWindowPlacement({ pid, profile })`](../scripts/native-oracle/windows-window.mjs).
Évaluer l’expression renvoyée par CDP dès que la page est disponible. Réessayer
pendant l’initialisation ou si l’évaluation renvoie null. En cas de succès,
elle renvoie les dimensions et la position d’une fenêtre de taille normale,
hors de tous les écrans. Obsidian recentre les positions hors écran enregistrées
dans le profil, donc la fenêtre peut apparaître brièvement avant la connexion CDP.

Pour regarder un essai Windows, définir `OBSIDIAN_ORACLE_SHOW_WINDOW=1`.
La fonction renvoie alors null côté Node. La capture Xvfb garde son écran privé.

## Relecture

La [campagne générée](native-oracle-fuzz.fr.md) crée de nouveaux cas à partir de graines et réduit les écarts détectés.

```bash
npm ci
npm run build
OBSIDIAN_NATIVE_ORACLE_ENABLED=true node scripts/native-oracle/replay.mjs --out ~/tmp/oracle-diff.json
```

Avant le rejeu, retirer `OBSIDIAN_VAULT` de l’environnement du shell. Le rejeu refuse tout coffre déclaré et vérifie que le processus de collecte pointe vers le coffre temporaire contenant exactement le corpus synthétique avant de charger le runtime.

Le rejeu fonctionne sous Windows et Linux. Pour les résultats de référence, utiliser un système de fichiers Linux sensible à la casse. Sous Windows, le contrôle du corpus ignore la casse des chemins et peut laisser passer un changement de casse seul. Le mode interne `--collect` attend l’état isolé configuré par le processus de rejeu.

Le comparateur exécute le lecteur du cache, la requête Bases locale et, s’ils existent dans le build, l’index de liens filesystem et le sélecteur gouverné des lignes Bases. Il conserve les graphies NFC et NFD. Le JSON distingue les écarts, les refus et les surfaces indisponibles. La comparaison des lignes se limite au Markdown, comme le cache local et le sélecteur gouverné. La capture brute conserve toutes les lignes Desktop. Le replay compare le SHA-256 du texte servi et le frontmatter pour chaque chemin Markdown commun. Les liens sont comparés par occurrence, clé de propriété, position, résolution et compteur de backlinks. Le replay vérifie toutes les positions des références répétées quand leur nombre coïncide. Le replay utilise le fuseau America/Los_Angeles et compare la lecture par clé, le JSON de note du cache et les propriétés des lignes Bases locales lorsque ces surfaces sont disponibles. Il compare aussi les liens et leurs positions dans l’extracteur par sections.

`--capture FICHIER` relit une nouvelle capture du même corpus. `--dist /chemin/du/checkout/dist` désigne un autre build. `--scratch DOSSIER` change le parent du dossier temporaire. Un module ES de confiance fourni via `--selector` exporte `select({ basePath, view, yaml, markdownPaths })` et renvoie `{ status: "selected", paths }` ou `{ status: "refused", reason, feature? }`. Le comparateur utilise automatiquement le compilateur de #256 lorsqu’il est présent dans le build. Le sélecteur reçoit le YAML de la vue table et les candidats synthétiques.

Pour lancer les tests hors ligne, utiliser `node --test scripts/native-oracle/replay.test.mjs scripts/native-oracle/fuzz/fuzz.test.mjs`. Ils vérifient les captures synthétiques, les comparaisons et les refus sans opt-in. Ils tournent sans runtime compilé ni Desktop.

## Observations vérifiées et inférences

La fixture [obsidian-1.15.1.json](../scripts/native-oracle/fixtures/obsidian-1.15.1.json), corpus `paths-links-v5`, vérifie les observations Desktop suivantes pour cet échantillon.

| Cas | Observation Desktop |
|---|---|
| `path-ne-nfc`, `path-ne-nfd`, `path-not-nfc`, `path-not-nfd` | Les deux chemins disque canoniquement équivalents deviennent un seul chemin NFC sur ext4 sous WSL. Son SHA-256 et la propriété `spelling: NFD` identifient le fichier NFD, dont le titre est `# Decomposed`. Le choix du fichier reste à vérifier sur les autres systèmes de fichiers. Le littéral NFC l’exclut sous les deux négations. Le littéral NFD le conserve. |
| `standalone-eq-*`, `standalone-ne-*` | Le seul fichier NFD apparaît sous le chemin `Unicode/Solo/Café NFD.md`. Le hachage du contenu et la propriété `spelling: NFD-only` identifient l’unique fichier sur disque. Dans le dossier isolé, `==` sélectionne la note avec le littéral NFC uniquement. `!=` la sélectionne avec le littéral NFD uniquement. Observé sous WSL ext4. |
| `unicode-folder`, `unicode-nbsp-path`, `unicode-space-path` | La vue du dossier renvoie les deux lignes accentuées. Le fichier avec espace insécable s’affiche avec une espace ordinaire et conserve son contenu. Seul le littéral avec espace ordinaire le sélectionne. Observé sous WSL ext4. |
| `path-case`, `name-case`, `name-with-extension`, `folder-boundary` | L’égalité de chemin et de nom distingue la casse dans ces cas. `file.name` correspond à `Alpha` sans l’extension. `file.inFolder("Projets")` inclut ses descendants et exclut `Projets2`. |
| `ext-bare`, `ext-dot`, `ext-case` | `md` sélectionne le Markdown. `.md` et `MD` donnent zéro ligne. |
| `merge-root`, `merge-view`, `anchor-view` | L’ajout de `file.inFolder("Projets")` à la racine via `<<` laisse toutes les notes Markdown. Le même filtre explicite en sélectionne deux. Le filtre fusionné dans la vue est également ignoré. L’alias direct applique son filtre et sélectionne une ligne. |
| `distinct-spaces` | Desktop conserve U+2007 et U+3000 dans les deux chemins sélectionnés par le filtre de dossier. Le rejeu principal signale tout changement de leur graphie par le sélecteur. |
| `Properties.md` | Un scalaire entier contenant deux wikilinks produit une seule référence jointe. Une valeur avec du texte autour ne produit aucun lien. Les clés de liens d’une liste incluent l’indice. Le lien vide pointe vers la note elle-même et la propriété embed ne produit aucun lien. La date seule reste une chaîne et la propriété `position` conserve la valeur `center`. |
| `Comments.md` | MetadataCache inclut les liens du commentaire en ligne fermé, du bloc fermé et du bloc non fermé, ainsi que le tag de commentaire. Cette mesure porte sur les métadonnées. |
| `ObjectProperties.md`, `InlineHtml.md` | Les liens des propriétés imbriquées portent la clé complète, indices de liste compris. Desktop indexe les wikilinks dans les balises en ligne et ignore le bloc et le commentaire HTML de ce cas. |

La [capture des espaces dans les chemins](../scripts/native-oracle/fixtures/path-spaces-1.15.1.json)
compare pour chaque note la graphie du disque et un littéral avec espace
ordinaire. Sur WSL ext4, Obsidian Desktop 1.15.1 affiche U+202F comme une
espace ordinaire et ne sélectionne la note qu’avec ce littéral. Il conserve
U+2007 et U+3000 et ne sélectionne les notes qu’avec leur graphie sur disque.
Utiliser `--path-spaces-probe` pour la capture et le rejeu.

Le rejeu enregistre une lecture ambiguë comme un refus explicite
`path_normalization_collision`. Le banc projette les résultats du sélecteur selon
les graphies observées dans les captures Desktop, puis compare cet ensemble aux
chemins des lignes Desktop. Cette projection est indépendante du runtime testé.

**Restent inférés ou hors corpus** les cas généraux de liens YAML et de rendu des commentaires, les autres versions et systèmes de fichiers Desktop, et la normalisation Operon de datetimeStart/End. Operon ne fait pas partie de l’API de base de Desktop et le coffre synthétique ne le charge pas.

Sur le main de référence, le cache conserve les deux chemins disque et sert le texte et les propriétés du fichier composé pour le chemin NFC. Il sérialise la date seule en horodatage. La requête Bases locale suit son contrat de scan Markdown. L’index de liens headless et le sélecteur strict sont absents de ce build.

Les correctifs de métadonnées headless de [#258](https://github.com/optimikelabs/optimike-obsidian-mcp/pull/258) traitent les écarts de liens et de dates. Le replay peut comparer un build de cette branche ou d’un sélecteur avec la même capture.

## Replay d’intégration et sonde de renommage

Pour un rejeu de laboratoire, `--profile main` et `--profile exp` sélectionnent les listes d’exceptions historiques. Le profil exp consigne les collisions de chemins en lecture et les refus de requête et de sélection de lignes par vue Bases. Toute exception inattendue ou devenue obsolète fait échouer le rejeu. Les empreintes expérimentales, dont celle de la sonde d’espaces dans les chemins, servent de référence historique jusqu’à la qualification du rejeu en tranche 21.

Pour recapturer le renommage synthétique, ajoutez `--rename-probe` aux arguments habituels du lanceur Linux. `fixtures/rename-links-1.15.1.json` enregistre les métadonnées avant le renommage ainsi que la note avant et après `FileManager.renameFile`, avec la mise à jour automatique. Desktop réécrit les liens dans les commentaires, le HTML en ligne, une liste et un objet YAML. Il reformate aussi le frontmatter.

La capture `--rename-property-probe` dans `fixtures/rename-property-links-1.15.1.json` ajoute des notes distinctes pour un alias, une clé numérique, un échappement Unicode, la propriété de création protégée, une valeur avec un wikilink répété et la prose YAML.
