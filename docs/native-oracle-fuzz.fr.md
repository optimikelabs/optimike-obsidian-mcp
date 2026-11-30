# Campagnes de l’oracle natif sur des coffres générés

[Read in English](native-oracle-fuzz.md)

L’[oracle Desktop](native-oracle.fr.md) accepte une graine entière non signée sur 32 bits et une liste facultative de suppressions. La graine combine propriétés YAML, syntaxes de liens, graphies de chemins et filtres Bases. Elle ne peut ajouter de fichier arbitraire ni ouvrir un coffre existant. L’application épinglée tourne sous Xvfb dans bubblewrap. Le lanceur supprime chaque coffre de travail à la sortie.

La version 2 ajoute une note en CRLF, une note avec BOM UTF-8, une extension Markdown en majuscules, une note vide, les dossiers voisins `Group` et `Groupie`, et une vue `or` utilisant des filtres pris en charge. Les spécifications enregistrées sans version reproduisent leur corpus d’origine.

Version 5 ajoute des prédicats de fichier et de métadonnées, des opérations sur les listes, des conversions de liens, l’horloge et une Base intégrée à une note hôte. Les spécifications des graines précédentes restent rejouables.

## Campagne longue sous WSL ext4

Préparer le paquet épinglé et Xvfb selon la [procédure de capture](native-oracle.fr.md#capture), puis compiler le runtime à comparer.

```bash
seeds=()
for seed in $(seq 1000 1031); do seeds+=(--seed "$seed"); done
node scripts/native-oracle/fuzz/campaign.mjs \
  --dist /chemin/du/runtime/dist \
  --deb ~/tmp/obsidian_1.15.1_amd64.deb \
  --out ~/tmp/campagne-oracle \
  "${seeds[@]}"
```

Pour un Xvfb portable, ajouter `--xvfb-root DOSSIER`. Un sélecteur compilé séparément se déclare avec `--selector-dist DOSSIER` ou via un adaptateur `--selector MODULE`. Le replay appelle `selectHeadlessBaseRows` si disponible et utilise l’ancienne interface de prédicat sur les builds qui la fournissent encore.

La sortie va dans un nouveau dossier. Chaque graine conserve sa capture, son rapport brut et ses cas de régression nommés. Un cas contient `input.json`, `native.json` et `mismatch.json`. Le rapport brut conserve les refus, les surfaces indisponibles et la requête Bases locale historique. Cette dernière parcourt les notes sans filtre persistant et reste hors de la comparaison du sélecteur.

Le réducteur recapture dans Desktop et rejoue chaque candidat. Il supprime des fichiers, des groupes de propriétés YAML, des blocs Markdown et des clauses Bases en préservant le même écart. Le résultat est minimal pour des suppressions unitaires dans cette grammaire. Les deux notes témoins restent fixes. Une combinaison différente de suppressions peut donner un coffre plus petit. Rejouer un cas enregistré avec `replay.mjs --input FICHIER --capture FICHIER --dist DOSSIER`.

`--capture-only` produit le rapport brut sans réduction. `--seed-captures --seed-catalog DOSSIER` réutilise les captures des graines entières. Le réducteur recapture toujours les candidats plus petits distincts. Utiliser `--resume` avec le même dossier de sortie pour rejouer les cas enregistrés et poursuivre la réduction. Un changement du replay bloque la reprise.

## Mutations et CI

```bash
node scripts/native-oracle/fuzz/mutate.mjs \
  --dist /chemin/du/runtime/dist \
  --selector-dist /chemin/du/selecteur/dist \
  --seed 1729 --seed 2718 --seed 31415 --seed 17321 --out ~/tmp/mutations-oracle.json
```

Le banc applique une modification ciblée à la fois sur des copies jetables du code compilé. Un mutant est tué quand le replay ajoute ou modifie un écart, un refus ou un résultat de couverture par rapport aux builds d’origine. Un mutant qui supprime seulement un écart est signalé à part. Les modifications invalides, les points de mutation introuvables et les erreurs d’exécution sont hors score. Le score concerne les mutations et les graines jouées.

Pour éprouver l’évaluateur de vues nommées, relancez la commande avec `--area bases --seed 17321` et indiquez sa compilation avec `--dist`. Les mutations couvrent la propagation des valeurs, les comparaisons, l’inventaire et les valeurs affichées.

La CI compile la branche et rejoue les captures natives versionnées des graines 1729, 2718, 31415, 17321 et 16180. Elle vérifie les rapports complets et l’identité du corpus généré avec la capture. Elle ne démarre pas Desktop. Une nouvelle surface headless ou une amélioration de parité change la référence. Examiner les différences avant de l’actualiser. Les empreintes des rapports correspondent à un coffre Linux sensible à la casse. Sur un volume Windows insensible à la casse, les dossiers synthétiques Group et group se confondent et le rapport d’inventaire a une autre empreinte.
