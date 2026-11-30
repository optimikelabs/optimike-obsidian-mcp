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

Le juge compare la lecture des notes, les liens, l’appartenance des lignes de
Bases et certaines données persistées d’Operon. Chaque verdict expurge le
contenu du coffre. Les codes de sortie sont 0 (succès), 1 (erreur d’exécution),
2 (divergence) et 3 (observations incomplètes). Le verdict conserve la série
des observations incomplètes, plafonnée à deux.

L’authentification HTTP, la fraîcheur de Sync, les écritures et l’ordre des lignes
de Bases sont hors périmètre.
