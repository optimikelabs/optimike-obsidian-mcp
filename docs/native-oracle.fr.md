# Oracle Obsidian Desktop

[Read in English](native-oracle.md)

L’oracle capture ce qu’une version épinglée d’Obsidian Desktop renvoie pour un coffre synthétique. Il compare ces résultats au runtime headless compilé. La CI rejoue la capture versionnée sans installer Desktop.

## Capture

Utiliser Ubuntu 24.04 sous WSL 2, x86-64, avec un utilisateur non privilégié. Installer Node.js 22, `bubblewrap`, `xvfb`, `x11-xkb-utils`, `curl`, `dpkg` et les bibliothèques habituelles d’Obsidian Desktop. Le lanceur utilise findmnt, fourni par util-linux, pour identifier le système de fichiers. Exécuter depuis un checkout accessible dans WSL.

```bash
mkdir -p ~/tmp
node scripts/native-oracle/capture.mjs --out ~/tmp/obsidian-oracle.json
```

Le lanceur télécharge [le paquet Debian officiel d’Obsidian 1.15.1](https://github.com/obsidianmd/obsidian-releases/releases/tag/v1.15.1), vérifie le SHA-256 épinglé et l’extrait sous `~/tmp`. L’écran Xvfb et le profil Desktop sont isolés. Bubblewrap crée des espaces de processus, de réseau et d’IPC privés. Desktop voit les bibliothèques système, le harnais en lecture seule et le dossier temporaire. Il charge uniquement le plugin de capture inclus. CDP utilise les canaux du processus enfant pour l’amorçage. Le lanceur ferme les processus et efface le dossier temporaire à la sortie.

La [procédure Xvfb sans installation système](native-oracle.md#capture) extrait les paquets Ubuntu sous `~/tmp`. L’option `--deb` réutilise une copie du paquet épinglé. Le fichier de sortie doit être nouveau. Le dossier Xvfb portable et le fichier de sortie restent sous la responsabilité de l’opérateur.

### Données lues

- Inventaire via `Vault.getFiles()` et SHA-256 du contenu lu par `Vault.read()` pour chaque chemin Markdown. La capture indique le système de fichiers du coffre synthétique.
- Frontmatter, tags, liens du corps, embeds, liens de propriétés et résolutions via `MetadataCache` et `getAllTags`. Le plugin attend que le cache soit prêt, que les compteurs internes d’indexation et de résolution de la version épinglée atteignent zéro et que chaque note possède ses deux tables de résolution. Il échoue si ces données manquent.
- Chemins produits par `BasesView.data.data` au rappel `onDataUpdated`, grâce à [l’API publique des vues Bases](https://docs.obsidian.md/plugins/guides/bases-view). Le corpus définit une vue nommée par fichier. La capture substitue le type de vue sur disque pour lire les lignes du moteur natif et conserve les filtres et le YAML à l’octet près. La capture retient la dernière mise à jour après 250 ms sans nouveau rappel, y compris si elle contient zéro ligne. Un échec d’enregistrement ou d’ouverture, l’absence de rappel ou une vue qui ne se stabilise pas est signalé comme indisponible.

## Relecture

La [campagne générée](native-oracle-fuzz.fr.md) crée de nouveaux cas à partir de graines et réduit les écarts détectés.

```bash
npm ci
npm run build
node scripts/native-oracle/replay.mjs --out ~/tmp/oracle-diff.json
```

Le comparateur exécute le lecteur du cache, la requête Bases locale et, s’ils existent dans le build, l’index de liens filesystem et le sélecteur gouverné des lignes Bases. Il conserve les graphies NFC et NFD. Le JSON distingue les écarts, les refus et les surfaces indisponibles. La comparaison des requêtes sur une vue nommée inclut tous les fichiers renvoyés par Desktop. Le comparateur du sélecteur d’écriture gouverné se limite au Markdown. Le replay compare le SHA-256 du texte servi et le frontmatter pour chaque chemin Markdown commun. Les liens sont comparés par occurrence, clé de propriété, position, résolution et compteur de backlinks. Le replay vérifie toutes les positions des références répétées quand leur nombre coïncide. Le replay utilise le fuseau America/Los_Angeles et compare la lecture par clé, le JSON de note du cache et les propriétés des lignes Bases locales lorsque ces surfaces sont disponibles. Il compare aussi les liens et leurs positions dans l’extracteur par sections.

`--capture FICHIER` relit une nouvelle capture du même corpus. `--dist /chemin/du/checkout/dist` désigne un autre build. `--scratch DOSSIER` change le parent du dossier temporaire. Un module ES de confiance fourni via `--selector` exporte `select({ basePath, view, yaml, markdownPaths })` et renvoie `{ status: "selected", paths }` ou `{ status: "refused", reason, feature? }`. Le comparateur utilise automatiquement le compilateur de #256 lorsqu’il est présent dans le build. Le sélecteur reçoit le YAML de la vue table et les candidats synthétiques.

La CI vérifie la [liste d’exceptions de l’identité des chemins](../scripts/native-oracle/fixtures/allowed-exceptions-identity.json) et l’empreinte du rejeu des espaces dans les chemins. Un nouvel écart, un résultat connu qui change ou une vue Desktop indisponible hors liste fait échouer le replay. Régénérer la capture lors d’un changement de corpus ou de version Desktop. Le build de main ne fournit ni index de liens ni extracteur par sections. Son replay CI ne juge donc aucun lien. Des tests unitaires du comparateur couvrent aussi les régressions sur les alias et les positions.

## Expressions de tables nommées

La [fixture des expressions de table](../scripts/native-oracle/fixtures/base-expressions-1.15.1.json)
capture la sélection, l’ordre et les valeurs typées via `BasesEntry.getValue`.
Elle couvre la combinaison des filtres, l’égalité souple de zéro, faux et chaîne
vide, les valeurs nulles et absentes, les frontières des dossiers, les opérations
sur listes et chaînes, l’égalité et les libellés des liens, la date de modification,
les formules et le tri multiclés stable. Les dates sont capturées en UTC.
Le rejeu strict vérifie la sélection, l’ordre et les valeurs. Deux tris observés
avec des types mélangés donnent lieu à des refus explicites.

```bash
node scripts/native-oracle/capture.mjs --base-expressions-probe --out ~/tmp/bases-oracle.json
node scripts/native-oracle/replay.mjs --base-expressions-probe \
  --capture ~/tmp/bases-oracle.json \
  --allow-exceptions scripts/native-oracle/fixtures/allowed-exceptions-base-expressions.json
```

## Corpus de relecture

Les captures natives du relecteur couvrent 28 vues en UTC et en Europe/Paris.
Elles exercent les croisements de types, les données absentes, les erreurs de
formule, les liens, l’égalité selon le jour local et les fichiers non
Markdown. Le rejeu utilise le fuseau de la capture. Les colonnes `ListValue`
sont comparées élément par élément. Les colonnes objet reprennent les clés
et les valeurs textuelles de `ObjectValue.toString()` dans Desktop.

Relancez la capture avec `--review-bases` ou `--review-bases2` et
`--timezone UTC` ou `--timezone Europe/Paris`. Rejouez avec le même corpus
et l’option `--capture`.

## Matrice de valeurs Bases

La matrice sonde les opérateurs et fonctions des vues nommées headless avec des valeurs nulles, absentes ou en erreur, des scalaires, des liens, des listes et des objets. Quatre lignes synthétiques font varier les valeurs de chaque type. Les sondes supplémentaires couvrent l’égalité au jour près, les deux changements d’heure et les comparaisons de chemins et de textes NFC/NFD.

Les captures Obsidian 1.15.1 versionnées couvrent UTC et Europe/Paris. Le rejeu exige une valeur exacte pour chaque combinaison de types certifiée et un refus explicite pour les autres. La certification porte sur les types et valeurs observés. Elle ne démontre pas le comportement de toutes les entrées possibles ou des autres versions de Desktop.

```bash
node scripts/native-oracle/capture.mjs --bases-matrix --timezone UTC --out ~/tmp/bases-matrix.utc.json
node scripts/native-oracle/replay-bases-matrix.mjs --capture ~/tmp/bases-matrix.utc.json \
  --policy src/services/baseValueOperations.json
node scripts/native-oracle/mutate-bases-matrix.mjs
```

Recapturez avec `--timezone Europe/Paris` pour vérifier les jours locaux et les changements d’heure. La commande de mutation modifie un refus à la fois dans une copie jetable de l’évaluateur compilé.

## Observations vérifiées et inférences

La fixture [obsidian-1.15.1.json](../scripts/native-oracle/fixtures/obsidian-1.15.1.json), corpus `paths-links-v4`, vérifie les observations Desktop suivantes pour cet échantillon.

| Cas | Observation Desktop |
|---|---|
| `path-ne-nfc`, `path-ne-nfd`, `path-not-nfc`, `path-not-nfd` | Les deux chemins disque canoniquement équivalents deviennent un seul chemin NFC sur ext4 sous WSL. Son SHA-256 et la propriété `spelling: NFD` identifient le fichier NFD, dont le titre est `# Decomposed`. Le choix du fichier reste à vérifier sur les autres systèmes de fichiers. Le littéral NFC l’exclut sous les deux négations. Le littéral NFD le conserve. |
| `standalone-eq-*`, `standalone-ne-*` | Le seul fichier NFD apparaît sous le chemin `Unicode/Solo/Café NFD.md`. Le hachage du contenu et la propriété `spelling: NFD-only` identifient l’unique fichier sur disque. Dans le dossier isolé, `==` sélectionne la note avec le littéral NFC uniquement. `!=` la sélectionne avec le littéral NFD uniquement. Observé sous WSL ext4. |
| `unicode-folder`, `unicode-nbsp-path`, `unicode-space-path` | La vue du dossier renvoie les deux lignes accentuées. Le fichier avec espace insécable s’affiche avec une espace ordinaire et conserve son contenu. Seul le littéral avec espace ordinaire le sélectionne. Observé sous WSL ext4. |
| `path-case`, `name-case`, `name-with-extension`, `folder-boundary` | L’égalité de chemin et de nom distingue la casse dans ces cas. `file.name` correspond à `Alpha` sans l’extension. `file.inFolder("Projets")` inclut ses descendants et exclut `Projets2`. |
| `ext-bare`, `ext-dot`, `ext-case` | `md` sélectionne le Markdown. `.md` et `MD` donnent zéro ligne. |
| `merge-root`, `merge-view`, `anchor-view` | L’ajout de `file.inFolder("Projets")` à la racine via `<<` laisse les quatorze notes Markdown. Le même filtre explicite en sélectionne deux. Le filtre fusionné dans la vue est également ignoré. L’alias direct applique son filtre et sélectionne une ligne. |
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
`path_normalization_collision`. Il projette les résultats du sélecteur sur
l’identité commune du coffre, puis compare cet ensemble aux chemins observés
dans Desktop.

**Restent inférés ou hors corpus** les cas généraux de liens YAML et de rendu des commentaires, les autres versions et systèmes de fichiers Desktop, et la normalisation Operon de datetimeStart/End. Operon ne fait pas partie de l’API de base de Desktop et le coffre synthétique ne le charge pas.

Sur le main de référence, le cache conserve les deux chemins disque et sert le texte et les propriétés du fichier composé pour le chemin NFC. Il sérialise la date seule en horodatage. La requête Bases locale suit son contrat de scan Markdown. L’index de liens headless et le sélecteur strict sont absents de ce build.

Les correctifs de métadonnées headless de [#258](https://github.com/optimikelabs/optimike-obsidian-mcp/pull/258) traitent les écarts de liens et de dates. Le replay peut comparer un build de cette branche ou d’un sélecteur avec la même capture.

## Replay d’intégration et sonde de renommage

Le workflow vérifie le profil exact de l’identité des chemins pour la fixture d’origine. Il consigne le refus de lecture ambiguë et les refus de requête Bases par vue. Une exception inattendue ou devenue obsolète fait échouer le contrôle.

Pour recapturer le renommage synthétique, ajoutez `--rename-probe` aux arguments habituels du lanceur Linux. `fixtures/rename-links-1.15.1.json` enregistre les métadonnées avant le renommage ainsi que la note avant et après `FileManager.renameFile`, avec la mise à jour automatique. Desktop réécrit les liens dans les commentaires, le HTML en ligne, une liste et un objet YAML. Il reformate aussi le frontmatter.
