# Oracle Obsidian Desktop

[Read in English](native-oracle.md)

L’oracle capture ce qu’une version épinglée d’Obsidian Desktop renvoie pour un coffre synthétique. Il compare ces résultats au runtime headless compilé. La CI rejoue la capture versionnée sans installer Desktop.

## Capture

Utiliser Ubuntu 24.04 sous WSL 2, x86-64, avec un utilisateur non privilégié. Installer Node.js 22, `bubblewrap`, `xvfb`, `x11-xkb-utils`, `curl`, `dpkg` et les bibliothèques habituelles d’Obsidian Desktop. Exécuter depuis un checkout accessible dans WSL.

```bash
mkdir -p ~/tmp
node scripts/native-oracle/capture.mjs --out ~/tmp/obsidian-oracle.json
```

Le lanceur télécharge [le paquet Debian officiel d’Obsidian 1.15.1](https://github.com/obsidianmd/obsidian-releases/releases/tag/v1.15.1), vérifie le SHA-256 épinglé et l’extrait sous `~/tmp`. L’écran Xvfb et le profil Desktop sont isolés. Bubblewrap crée des espaces de processus, de réseau et d’IPC privés. Desktop voit les bibliothèques système, le harnais en lecture seule et le dossier temporaire. Il charge uniquement le plugin de capture inclus. CDP utilise les canaux du processus enfant pour l’amorçage. Le lanceur ferme les processus et efface le dossier temporaire à la sortie.

La [procédure Xvfb sans installation système](native-oracle.md#capture) extrait les paquets Ubuntu sous `~/tmp`. L’option `--deb` réutilise une copie du paquet épinglé. Le fichier de sortie doit être nouveau. Le dossier Xvfb portable et le fichier de sortie restent sous la responsabilité de l’opérateur.

### Données lues

- Inventaire via `Vault.getFiles()`.
- Frontmatter, tags, liens du corps, embeds, liens de propriétés et résolutions via `MetadataCache` et `getAllTags`.
- Chemins produits par `BasesView.data.data` au rappel `onDataUpdated`, grâce à [l’API publique des vues Bases](https://docs.obsidian.md/plugins/guides/bases-view). Le corpus définit une vue nommée par fichier. La capture substitue le type de vue sur disque pour lire les lignes du moteur natif et conserve les filtres et le YAML à l’octet près. Un enregistrement, une ouverture ou un rappel indisponible est signalé. Un rappel avec zéro ligne constitue une observation.

## Relecture

```bash
npm ci
npm run build
node scripts/native-oracle/replay.mjs --out ~/tmp/oracle-diff.json
```

Le comparateur exécute le lecteur du cache, la requête Bases locale et, s’ils existent dans le build, l’index de liens filesystem et le sélecteur gouverné des lignes Bases. Il conserve les graphies NFC et NFD. Le JSON distingue les écarts, les refus et les surfaces indisponibles. La comparaison des lignes se limite au Markdown, comme le cache local et le sélecteur gouverné. La capture brute conserve toutes les lignes Desktop. Les liens sont comparés par occurrence, clé de propriété, position commune, résolution et compteur de backlinks.

`--capture FICHIER` relit une nouvelle capture du même corpus. `--dist /chemin/du/checkout/dist` désigne un autre build. `--scratch DOSSIER` change le parent du dossier temporaire. Un module ES de confiance fourni via `--selector` exporte `select({ basePath, view, yaml, markdownPaths })` et renvoie `{ status: "selected", paths }` ou `{ status: "refused", reason, feature? }`. Le comparateur utilise automatiquement le compilateur de #256 lorsqu’il est présent dans le build. Le sélecteur reçoit le YAML de la vue table et les candidats synthétiques.

La CI vérifie l’empreinte du rapport dans [main-replay.sha256](../scripts/native-oracle/fixtures/main-replay.sha256). Si un changement headless modifie le rapport, examiner le JSON face à la capture Desktop avant d’actualiser l’empreinte. Régénérer la capture lors d’un changement de corpus ou de version Desktop.

## Observations vérifiées et inférences

La fixture [obsidian-1.15.1.json](../scripts/native-oracle/fixtures/obsidian-1.15.1.json), corpus `paths-links-v1`, vérifie les observations Desktop suivantes pour cet échantillon.

| Cas | Observation Desktop |
|---|---|
| `path-ne-nfc`, `path-ne-nfd`, `path-not-nfc`, `path-not-nfd` | Les deux chemins disque canoniquement équivalents deviennent un seul chemin NFC. Le littéral NFC l’exclut sous les deux négations. Le littéral NFD le conserve. |
| `path-case`, `name-case`, `name-with-extension`, `folder-boundary` | L’égalité de chemin et de nom distingue la casse dans ces cas. `file.name` correspond à `Alpha` sans l’extension. `file.inFolder("Projets")` inclut ses descendants et exclut `Projets2`. |
| `ext-bare`, `ext-dot`, `ext-case` | `md` sélectionne le Markdown. `.md` et `MD` donnent zéro ligne. |
| `merge-root`, `merge-view`, `anchor-view` | Les filtres apportés par `<<` ne changent pas ces sélections. L’alias direct applique son filtre et sélectionne une ligne. |
| `Properties.md` | Un scalaire entier contenant deux wikilinks produit une seule référence jointe. Une valeur avec du texte autour ne produit aucun lien. Les clés de liens d’une liste incluent l’indice. Le lien vide pointe vers la note elle-même et la propriété embed ne produit aucun lien. La date seule reste une chaîne. |
| `Comments.md` | MetadataCache inclut les liens du commentaire en ligne fermé, du bloc fermé et du bloc non fermé, ainsi que le tag de commentaire. Cette mesure porte sur les métadonnées. |

**Restent inférés ou hors corpus** les cas généraux de liens YAML et de rendu des commentaires, les autres versions et systèmes de fichiers Desktop, et la normalisation Operon de datetimeStart/End. Operon ne fait pas partie de l’API de base de Desktop et le coffre synthétique ne le charge pas.

Sur le main de référence, le cache conserve les deux chemins disque et sérialise la date seule en horodatage. La requête Bases locale suit son contrat de scan Markdown. L’index de liens headless et le sélecteur strict sont absents de ce build. Rejouer un build qui les contient permet de comparer leur comportement réel.

Sur le replay de #252, Desktop relève trois liens de commentaire supplémentaires. L’index headless accepte du texte autour du lien YAML et ajoute un backlink à la cible. Ses liens de liste portent la clé racine, tandis que Desktop inclut l’indice.

Sur le replay du sélecteur de #256, cinq sélections Markdown coïncident. Le cas de l’extension sans point inclut le chemin disque NFD supplémentaire. Le sélecteur refuse les deux négations en présence du doublon NFC/NFD, les deux cas de `file.name` et les trois cas d’ancre ou de fusion. Le rapport distingue ces refus des ensembles de lignes différents.
