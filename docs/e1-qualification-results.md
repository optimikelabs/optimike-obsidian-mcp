# E1 · 3 décembre 2026

## Périmètre

Le budget initial a été engagé dans `ede6ee6b`, puis son exigence de diversité dans `37f7be4b`. La composition produit est `ded10369` et le banc diversifié est `dad765db`. Le serveur, les journaux SQLite, le lecteur du client MCP et le worker de publication sont ceux de la composition. Les profils d'appareil, l'historique Sync, les horloges et les événements de sauvegarde sont simulés dans des répertoires temporaires.

| Source | SHA |
|---|---|
| main | 4a42ed499488f75be3b753cf34b316800a006bbc |
| Publication Markdown · #311 | 3f3e83ea814f65a77573096979611fd9af48e86f |
| Reprise Markdown · #313 | 10ba09dfd34d1e57492d3ee34998621035808abb |
| Journal client · #302 | 7a4d4beba1753605484b41724dc1c56d63c3fffc |
| Réconciliateur et dépendances directes · exp | 65f0d6245014010e20e85c0f1f7b9357373fa2c7 |
| Alertes et curseur · #331 | d61fe6ab1b0474b34b5c3d84310d24542fe769b5 |
| Modèle de synchronisation · #333 | 5c4503ada2e4e77058c30f28e319824b804d11ae |
| Détection · #335 | ce43ba949a4f2e52884be75d1abafbba4102f28f |

## Méthode et compteurs écartés

L'oracle connaît avant chaque sauvegarde les chemins recevables, l'ordre des contributions, la version distante attendue et les octets à récupérer. Il lit les fichiers réellement présents à ces chemins. Il compare séparément les octets récupérés du journal et les alertes versionnées que le client obtient par MCP. Les contrôles autorisent le texte ajouté autour de la contribution. Les doublons exigent plusieurs occurrences et les contributions sensibles à la casse ou à Unicode sont comparées sans normalisation.

Le premier montage a étalonné les huit familles et commencé un comptage. Il s'est arrêté à 675 entrées editor-save sur disque (600 dans les lots terminés). Son processus de staging simulait la publication interrompue. Le deuxième montage utilise le serveur stdio et son worker avec SIGKILL au point after_exchange, puis interroge le serveur redémarré. L'étalonnage de ce montage a été interrompu au changement de consigne sur la diversité, avant son comptage. Aucun de ces compteurs n'entre dans le résultat publié.

La diversité se mesure sur le tuple famille, paire ordonnée d'appareils, délai simulé, nombre de lignes de fond, forme Markdown et phase. Les identifiants, les chemins et les numéros de cas sont exclus de la signature. L'étalonnage utilise d'autres tuples que l'essai. Le téléphone et la tablette du générateur sont des acteurs de simulation.

## Étalonnage exécuté

| Famille | Semées | Détectées | Manquées | Contrôles | Fausses alertes |
|---|---:|---:|---:|---:|---:|
| sync | 30 | 30 | 0 | 30 | 0 |
| order | 30 | 30 | 0 | 30 | 0 |
| extension | 30 | 30 | 0 | 30 | 0 |
| folder | 30 | 30 | 0 | 30 | 0 |
| rename | 30 | 30 | 0 | 30 | 0 |
| offline | 30 | 30 | 0 | 30 | 0 |
| restart | 30 | 30 | 0 | 30 | 0 |
| clock | 30 | 30 | 0 | 30 | 0 |
| **Total** | **240** | **240** | **0** | **240** | **0** |

Les 480 scénarios ont une signature structurelle distincte. Chaque niveau de chaque dimension apparaît au moins cinq fois dans chaque famille des pertes semées et des contrôles. Les 3 000 autres signatures du comptage sont distinctes et disjointes de ces 480 signatures.

## Verdict du comptage

**Échec sur 3 000 sauvegardes reconnues dans 3 000 scénarios distincts.** Les 3 000 images exactes ont pu être relues après perturbation. Le juge a observé 375 pertes de contribution dans les fichiers visibles. Le journal a enregistré 47 disparitions appariées à la sauvegarde par chemin, séquence et SHA. Le client a lu 0 alerte MCP. Les 375 pertes sont silencieuses pour ce client. Le dixième lot termine le budget malgré le résultat rouge. Les trois commandes du banc (qualification, rétention, parcours E1) terminent avec le code 1. La compilation réussit.

| Famille | Scénarios exécutés | Pertes observées | Pertes sans alerte MCP |
|---|---:|---:|---:|
| sync | 375 | 47 | 47 |
| order | 375 | 46 | 46 |
| extension | 375 | 47 | 47 |
| folder | 375 | 47 | 47 |
| rename | 375 | 47 | 47 |
| offline | 375 | 47 | 47 |
| restart | 375 | 47 | 47 |
| clock | 375 | 47 | 47 |
| **Total** | **3 000** | **375** | **375** |

La mesure porte sur des pertes injectées. Elle ne donne pas un taux de perte en production. Les six ordres d'appareils apparaissent dans chaque famille des 3 000 scénarios et dans ses pertes d'étalonnage. Dans le sous-ensemble des 375 injections du comptage, la rotation concentre les ordres sur bureau→téléphone (121), tablette→téléphone (128) et bureau→tablette (126). L'essai humain reste à 0/300 sauvegardes observées, dont 0/30 sur téléphone.

## Rétention

| Témoin | État | Observation |
|---|---|---|
| A1 · précédente ordinaire | Passe | Octets exacts à 30 jours moins 1 ms et purge à 30 jours plus 1 ms. |
| A2 · dernière par note | Passe | Les dernières versions de deux notes survivent au vieillissement et à la réouverture. Remplacer la seconde préserve la première et rend les nouveaux octets de la seconde. |
| A3 · alerte ouverte | Échoue | Les deux alertes locales protègent la sauvegarde et le déclencheur jusqu'au traitement explicite. Pour deux alertes serveur lues via MCP, les UID 102 et 103 restent identifiés. Lorsque l'historique distant devient indisponible, la purge ordinaire a libéré la version humaine. Ni le blob de l'appareil, ni les images d'écriture du serveur, ni la proposition ouverte ne rendent ses octets exacts. Sauts successifs de +45 puis +90 jours. |
| A4 · réconciliation indéterminée | Échoue | La file locale protège ses deux versions et produit ensuite sa disparition. Le contrôle serveur reste ouvert sur un historique indisponible, tandis que le journal purge l'image humaine. Au retour de l'historique de contrôle, le détecteur identifie effectivement la perte 102 → 103 et sa ligne. |

Les témoins serveur A3/A4 injectent l'inscription d'une publication dans l'entrée publique recordWrite pour atteindre le détecteur en aval du raccordement F3 manquant. Seul le produit crée les événements. En A3, les deux identifiants lus sont `sra-b4c7ce5e830de0d4109e55ed` et `sra-378b805296c78270c3350c51`. En A4, l'exemplaire détenu par le simulateur au retour de Sync sert uniquement de témoin indépendant.

Le journal peut prendre en charge le verrou durable des versions d'une alerte et sa libération après traitement (A3, M). Le réconciliateur peut annoncer et maintenir, avant toute purge ordinaire, les preuves encore requises par un contrôle indéterminé, avec reprise après arrêt et libération après classement (A4, M). Ces estimations supposent une identité de version partagée entre les deux composants.

## Rejeu

Avec Node 25.5.0, les commandes ont été exécutées sur macOS dans le clone de qualification.

```sh
npm ci
npm run build
node scripts/test-e1-lab.mjs --qualification
node scripts/test-e1-lab.mjs --retention
node scripts/test-e1-lab.mjs
```

Chaque commande Node utilise son propre coffre temporaire. Le code de sortie 1 indique une condition E1 réfutée et le code 2 une erreur du banc. Le mode --qualification exécute d'abord l'étalonnage dans un processus isolé et conditionne le comptage à sa réussite. Un rejeu constitue un nouvel essai. Le réel exige deux appareils humains et le serveur PC éteint pendant les captures, avec au moins 300 sauvegardes dont 30 sur téléphone.

## Répartition structurelle du corpus figé

Ordre des colonnes à l’intérieur des cellules

- Appareils : bureau→téléphone, téléphone→bureau, tablette→téléphone, téléphone→tablette, bureau→tablette, tablette→bureau.
- Délais simulés : 10, 120, 800, 3 200 et 15 000 ms.
- Tailles : 2, 8, 24 et 64 lignes de fond.
- Formes : sections, listes, lignes vides, doublons, Unicode et casse.
- Moment : immédiatement, après lecture du pair, après réouverture du journal, après passage du réconciliateur.

### Laboratoire

| Famille | N | Ordre des appareils | Délai | Taille | Forme | Moment |
|---|---:|---|---|---|---|---|
| sync | 375 | 63 / 63 / 63 / 62 / 62 / 62 | 75 / 75 / 75 / 75 / 75 | 94 / 93 / 95 / 93 | 63 / 63 / 62 / 62 / 62 / 63 | 94 / 94 / 93 / 94 |
| order | 375 | 62 / 63 / 63 / 63 / 62 / 62 | 75 / 75 / 75 / 75 / 75 | 93 / 94 / 93 / 95 | 63 / 63 / 63 / 62 / 62 / 62 | 94 / 94 / 94 / 93 |
| extension | 375 | 62 / 62 / 63 / 63 / 63 / 62 | 75 / 75 / 75 / 75 / 75 | 95 / 93 / 94 / 93 | 62 / 63 / 63 / 63 / 62 / 62 | 93 / 94 / 94 / 94 |
| folder | 375 | 62 / 62 / 62 / 63 / 63 / 63 | 75 / 75 / 75 / 75 / 75 | 93 / 95 / 93 / 94 | 62 / 62 / 63 / 63 / 63 / 62 | 94 / 93 / 94 / 94 |
| rename | 375 | 63 / 62 / 62 / 62 / 63 / 63 | 75 / 75 / 75 / 75 / 75 | 94 / 93 / 95 / 93 | 62 / 62 / 62 / 63 / 63 / 63 | 94 / 94 / 93 / 94 |
| offline | 375 | 63 / 63 / 62 / 62 / 62 / 63 | 75 / 75 / 75 / 75 / 75 | 93 / 94 / 93 / 95 | 63 / 62 / 62 / 62 / 63 / 63 | 94 / 94 / 94 / 93 |
| restart | 375 | 63 / 63 / 63 / 62 / 62 / 62 | 75 / 75 / 75 / 75 / 75 | 95 / 93 / 94 / 93 | 63 / 63 / 62 / 62 / 62 / 63 | 93 / 94 / 94 / 94 |
| clock | 375 | 62 / 63 / 63 / 63 / 62 / 62 | 75 / 75 / 75 / 75 / 75 | 93 / 95 / 93 / 94 | 63 / 63 / 63 / 62 / 62 / 62 | 94 / 93 / 94 / 94 |
| Total | 3000 | 500 / 501 / 501 / 500 / 499 / 499 | 600 / 600 / 600 / 600 / 600 | 750 / 750 / 750 / 750 | 501 / 501 / 500 / 499 / 499 / 500 | 750 / 750 / 750 / 750 |

### Pertes d'étalonnage

| Famille | N | Ordre des appareils | Délai | Taille | Forme | Moment |
|---|---:|---|---|---|---|---|
| sync | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 6 / 9 / 6 / 9 | 5 / 5 / 5 / 5 / 5 / 5 | 7 / 8 / 8 / 7 |
| order | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 9 / 6 / 9 / 6 | 5 / 5 / 5 / 5 / 5 / 5 | 7 / 7 / 8 / 8 |
| extension | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 6 / 9 / 6 / 9 | 5 / 5 / 5 / 5 / 5 / 5 | 8 / 7 / 7 / 8 |
| folder | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 9 / 6 / 9 / 6 | 5 / 5 / 5 / 5 / 5 / 5 | 8 / 8 / 7 / 7 |
| rename | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 6 / 9 / 6 / 9 | 5 / 5 / 5 / 5 / 5 / 5 | 7 / 8 / 8 / 7 |
| offline | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 9 / 6 / 9 / 6 | 5 / 5 / 5 / 5 / 5 / 5 | 7 / 7 / 8 / 8 |
| restart | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 6 / 9 / 6 / 9 | 5 / 5 / 5 / 5 / 5 / 5 | 8 / 7 / 7 / 8 |
| clock | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 9 / 6 / 9 / 6 | 5 / 5 / 5 / 5 / 5 / 5 | 8 / 8 / 7 / 7 |
| Total | 240 | 40 / 40 / 40 / 40 / 40 / 40 | 48 / 48 / 48 / 48 / 48 | 60 / 60 / 60 / 60 | 40 / 40 / 40 / 40 / 40 / 40 | 60 / 60 / 60 / 60 |

### Contrôles d'étalonnage

| Famille | N | Ordre des appareils | Délai | Taille | Forme | Moment |
|---|---:|---|---|---|---|---|
| sync | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 9 / 6 / 9 / 6 | 5 / 5 / 5 / 5 / 5 / 5 | 8 / 8 / 7 / 7 |
| order | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 6 / 9 / 6 / 9 | 5 / 5 / 5 / 5 / 5 / 5 | 7 / 8 / 8 / 7 |
| extension | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 9 / 6 / 9 / 6 | 5 / 5 / 5 / 5 / 5 / 5 | 7 / 7 / 8 / 8 |
| folder | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 6 / 9 / 6 / 9 | 5 / 5 / 5 / 5 / 5 / 5 | 8 / 7 / 7 / 8 |
| rename | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 9 / 6 / 9 / 6 | 5 / 5 / 5 / 5 / 5 / 5 | 8 / 8 / 7 / 7 |
| offline | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 6 / 9 / 6 / 9 | 5 / 5 / 5 / 5 / 5 / 5 | 7 / 8 / 8 / 7 |
| restart | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 9 / 6 / 9 / 6 | 5 / 5 / 5 / 5 / 5 / 5 | 7 / 7 / 8 / 8 |
| clock | 30 | 5 / 5 / 5 / 5 / 5 / 5 | 6 / 6 / 6 / 6 / 6 | 6 / 9 / 6 / 9 | 5 / 5 / 5 / 5 / 5 / 5 | 8 / 7 / 7 / 8 |
| Total | 240 | 40 / 40 / 40 / 40 / 40 / 40 | 48 / 48 / 48 / 48 / 48 | 60 / 60 / 60 / 60 | 40 / 40 / 40 / 40 / 40 / 40 | 60 / 60 / 60 / 60 |

## Frontières de la composition

Les lignes ci-dessous se rapportent à l'arbre `dad765db`. Les fichiers serveur de la colonne production sont sous `src/`. Le raccordement isolé en aval de F3 permet d'observer F5.

| Frontière | Producteur | Consommateur | Raccordée | Résultat |
|---|---|---|---|---|
| F1 · sauvegarde → copie | plugins/optimike-save-journal/store.cjs:678,735 | plugins/optimike-save-journal/reader.cjs:62 | Oui | Passe. Après réouverture, les octets correspondent au SHA attendu. |
| F2 · plan → publication attribuée | services/operations/headlessMarkdownPublication.ts:587 | services/operations/headlessMarkdownPublication.ts:639 | Oui | Passe. UUID, dispatch, identité du fichier et contenu sont vérifiés sur la même publication. |
| F3 · publication → observation distante | services/operations/headlessMarkdownPublication.ts:643 | services/syncReconciler/reconciler.ts:536 | Non | Échoue. L'UID distant est disponible, aucune lecture de l'historique pour la publication headless. |
| F4 · disparition → alerte disponible | plugins/optimike-save-journal/store.cjs:476 | services/syncReconciler/reconciler.ts:194 | Non | Échoue. Une disparition locale persiste, le registre serveur reste vide. La perte d'ordre suivie d'un ajout échappe même au journal local. |
| F5 · alerte disponible → client | services/syncReconciler/reconciler.ts:181 | mcp-server/tools/syncAlertsTool/registration.ts:50 puis scripts/test-e1-lab.mjs:305 | Oui | Passe. Le client lit les 201 identifiants attendus sur trois pages, reprend sur le curseur après redémarrage et déduplique durablement. |
| F6 · octets conservés → reprise | plugins/optimike-save-journal/store.cjs:322 | plugins/optimike-save-journal/reader.cjs:62 et scripts/e1-retention.mjs:106 | Non | Échoue. Restauration gouvernée, saturation et sortie des réservations passent. A3 et A4 réfutent le nouveau contrat de rétention. |

Les sept sauts du cas nominal donnent J1, J2, J3, J5 et J6 reliés. J4 échoue avant le détecteur et J7 exige le SHA privé du juge pour restituer les octets. Les variantes générée, réduite et hors ligne de la graine 1744 passent. Le journal passe le témoin local +45 jours et échoue au témoin A/B → B/A → A/B + ligne.

Les quatre pistes initiales sont confirmées. Dans `65f0d62450`, l'adaptateur d'origine importe operationReconciliation à `src/services/operations/obsidianNoteReplaceOperationAdapter.ts:37` et le consulte à la ligne 548. Le branchement de la composition lit le journal gouverné à `src/mcp-server/tools/governedNoteReplaceTools/runtime.ts:1352`. La confirmation par digest, déclarée à `src/services/operations/headlessOperationJournal.ts:652`, est appelée dans `scripts/test-headless-markdown-recovery.mjs:504` et ses autres tests. Aucun appel dans src. Le fichier upstreamSyncEvidence.ts est absent de l'arbre Git de main 4a42ed4994 et son import porté est à `src/services/syncReconciler/reconciler.ts:4`. Le journal expose sa disparition et sa revue sur l'appareil à `plugins/optimike-save-journal/main.js:580,737`. Le gestionnaire MCP parcourt uniquement le registre du réconciliateur à `src/mcp-server/tools/syncAlertsTool/registration.ts:50`.

Les deux conflits Git initiaux concernaient `src/mcp-server/tools/runtimeTools/registration.ts` (conserver les capacités de reprise et la détection du mode d'enlèvement) et `.github/workflows/runtime.yml` (garder les tests de l'autorisateur SQLite et du journal). La fusion de la nouvelle tête #313 et le port ciblé du curseur #331 sont propres. La branche expérimentale entière reste en dehors de l'ascendance du train.

## Raccordements estimés

| Taille | Raccordement | Ce qu'il débloque |
|---|---|---|
| S | Référence de blob et de version cliente dans l'alerte, une fois la version importée | Restauration J7 par l'identifiant livré. |
| M | Publication scellée → inscription idempotente et reçu portant le hash et l'UID distant | Observation F3 et détection J4 pour une écriture serveur. |
| M | Import durable des disparitions clientes, avec identité et reprise | Disponibilité serveur F4 pour une perte d'origine cliente. |
| M | Détection des contributions d'ordre au journal, y compris avec des lignes répétées | Événement local pour B/A écrasé par A/B + ligne. |
| M | Protection inter-journaux jusqu'au traitement d'une alerte (journal) | A3, y compris si Sync a perdu l'historique. |
| M | Réservation des preuves d'une réconciliation non classée (réconciliateur) | A4 pendant l'indisponibilité ou la reprise. |

S < 100 lignes, M < 500 lignes, L au-delà. Aucune rétention perpétuelle des versions ordinaires n'entre dans ce chiffrage.
