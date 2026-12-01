# Juge de parité native pour le banc Sync

[English version](README.md)

Sur un hôte Linux x86-64, ce juge compare un même instantané du coffre
**synthétique** avec Obsidian Desktop isolé et une copie de l’image MCP du banc.
Voir le guide anglais pour préparer le conteneur, le volume de test, la version
épinglée d’Obsidian et les dépendances Linux.

Pour exécuter un cycle depuis `scripts/native-oracle`

```sh
node host-judge/run.mjs --enable-synthetic-bench --deb /path/to/obsidian_1.15.1_amd64.deb
```

Par défaut, la commande sort sans inspection Docker, copie du coffre ni
publication. L’opérateur doit configurer lui-même la planification du banc,
sur un hôte dédié. Les tests GitHub rejouent uniquement des données synthétiques
hors ligne.

L’instantané accepte par défaut 5 000 entrées visibles, racine, fichiers et
répertoires compris. `JUDGE_SNAPSHOT_MAX_ENTRIES` permet de choisir un entier
décimal entre 1 et 50 000. La limite distincte de 8 Mio de contenu reste fixe.
Les trois fichiers témoins de `banc-acceptation` sont vérifiés avant le parcours
et la lecture du coffre, puis à nouveau avant publication via un montage en
lecture seule. Un instantané refusé produit une erreur dans la console avant
la création du dossier de travail ou l’écriture d’un verdict. Le dernier verdict
publié peut alors devenir périmé.

Le juge compare la lecture des notes, les liens, l’appartenance des lignes de
Bases et certaines données persistées d’Operon. Chaque verdict expurge le
contenu du coffre. Les codes de sortie sont 0 (succès), 1 (erreur d’exécution),
2 (divergence) et 3 (observations incomplètes). Le verdict conserve la série
des observations incomplètes, plafonnée à deux.

L’authentification HTTP, la fraîcheur de Sync, les écritures et l’ordre des lignes
de Bases sont hors périmètre.
