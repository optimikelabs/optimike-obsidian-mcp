# Configuration gouvernée d'une Base

Version anglaise : [governed-base-config.md](governed-base-config.md)

La version 3.17.0 ajoute `bases_config_patch_plan`, `bases_config_patch_apply`,
`bases_config_patch_status` et `bases_config_patch_recover` : la modification
gouvernée d'une Base existante, en entier. Avant elle, seules les formules
(`bases_formula_patch_*`) et les propriétés des notes (`bases_rows_patch_*`)
pouvaient changer sans passer par `bases_upsert_config`, la réécriture complète
que le Bases Bridge refuse tant que l'écriture historique est coupée.

La famille est dans le profil par défaut, `standard`. Préparer et appliquer un plan
demandent un interrupteur, coupé d'origine : dans Obsidian, Réglages → Modules
complémentaires → Bases Bridge (REST) → **Autoriser le CAS atomique des Bases**
(en anglais : **Allow Base edits**). Tant qu'il est coupé, le plan est refusé avec
`base_writes_disabled`. S'il est déjà activé, tous les clients en `standard` peuvent
changer les réglages des Bases ; `MCP_TOOL_ALLOWLIST` sans ces quatre outils
l'empêche.

## Opérations

Un plan reçoit 1 à 64 opérations ordonnées, selon la
[syntaxe des Bases](https://obsidian.md/help/bases/syntax) :

| Opération | Effet |
| --- | --- |
| `set_filters` / `delete_filters` | filtres globaux : une expression comme `file.hasTag("book")` ou `{and\|or\|not: [...]}`, imbriqués |
| `set_formula` / `delete_formula` | une formule nommée |
| `set_property` / `delete_property` | un réglage d'une propriété (par exemple `displayName`), ou toute l'entrée |
| `set_summary` / `delete_summary` | un résumé personnalisé avec `values` |
| `add_view` / `delete_view` / `move_view` | une vue avec `type` et un `name` unique, à une position facultative ; une Base garde au moins une vue |
| `set_view_key` / `delete_view_key` | n'importe quelle clé de la vue nommée : `name` (renommer), `type`, `filters`, `order`, `sort`, `groupBy`, `groupOrder`, `summaries`, `limit`, ou une clé de vue ou de plugin |

Les vues se désignent par leur nom exact et unique. Une vue garde son `name` et
son `type`. Une section `formulas`, `properties` ou `summaries` vidée est retirée.
Les clés de vue documentées sont contrôlées : `order` et `groupOrder` sont des
listes, `limit` un entier positif ou nul, `groupBy` et `sort` utilisent `property`
et `ASC`/`DESC`, `summaries` associe une propriété à un nom de résumé. Les autres
clés restent du JSON libre. Les types de vue intégrés sont `table`, `cards`, `list` et `map`. Un type fourni
par un plugin (comme `kanban`) exige `pluginViewType: true` sur l'opération, ou une
Base qui en utilise déjà un ; il est signalé par l'avertissement
`base-view-type-plugin`. Une faute de frappe comme `tabel` est refusée
(`base_config_view_type_unknown`).

## Garanties

Le plan lit la Base par le Bases Bridge Atomic V1, applique les modifications au
modèle de document YAML (commentaires, ordre des clés et valeurs non touchées
conservés) et compare le résultat à un modèle indépendant de la même intention :
toute autre différence refuse le plan. Un commentaire écrit au-dessus d'une
section retirée passe à la clé suivante ; les commentaires attachés à une entrée
supprimée partent avec elle, et la preuve les compte dans `commentsDropped`. Le résultat doit passer
`obsidian_validate_format` `kind: base` sans erreur. La preuve du reçu indique
`semantic-identical-outside-authorized-paths`, liste les chemins modifiés et
donne `formattingPreserved`. Il vaut `true` quand seules les lignes des réglages
modifiés diffèrent : ailleurs, retraits, guillemets, lignes vides et commentaires
restent tels quels, même dans une Base écrite à la main. Changer une liste
(colonnes, tris, filtres) peut perdre les commentaires écrits dans cette liste ;
`commentsDropped` les compte. Quand la modification
n'est pas locale (vue déplacée, ou plusieurs changements de structure à la fois),
le fichier est réécrit ; la valeur est alors `false`, sauf si le fichier avait
déjà la mise en forme de l'outil YAML. Un fichier CRLF reste en CRLF. Les ancres,
alias, tags personnalisés, clés de fusion et fins de ligne mélangées sont refusés.

Apply, status et recover suivent le cycle des formules : même journal, même
remplacement atomique sur le SHA-256 exact et la liaison du backend, même
interrupteur (`allowAtomicBaseWrites`). Aucun changement de Bridge. La reprise ne rejoue que le
plan scellé ; ce n'est pas une annulation.

Avant de sceller, le plan passe la même vérification par le moteur d'Obsidian
que la famille des formules ([vérification par le moteur](governed-base-formula-p2.fr.md#vérification-par-le-moteur-dobsidian)) :
chaque formule est évaluée telle qu'enregistrée et telle que prévue, une formule
nouvellement cassée refuse le plan, et le reçu porte `engineCheck` (`verified`,
ou `unverified` avec une raison). Supprimer une formule dont une autre dépend
est détecté ainsi. Une Base qu'Obsidian savait lire et ne saurait plus lire après
la modification est refusée avec `base_unreadable_after_edit`.

Les filtres ne sont pas vérifiés. Le moteur évalue les formules, pas les filtres
de la Base ni de ses vues : un filtre avec une fonction ou une propriété fausse
est scellé sans erreur, et la vue peut alors être vide ou fausse. Relire la vue
après la modification.

Les refus renvoient des codes `base_*` fermés, avec une phrase qui dit ce qui ne va
pas, et ne renvoient jamais les valeurs soumises. Le refus moteur `base_formula_engine_error` fait exception :
son `formulaCheck` nomme les formules cassées et cite les messages bornés
d'Obsidian pour permettre la correction.

## Tests

```bash
npm run build && node scripts/test-base-config-patch.mjs
```
