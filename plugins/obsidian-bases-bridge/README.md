# Obsidian Bases Bridge

Plugin compagnon pour **optimike-obsidian-mcp**. Il ajoute une vue headless « Bridge (Headless) » et étend **Obsidian Local REST API** avec des routes spécialisées pour les fichiers `.base`. Depuis 1.1.0, il fournit aussi un CAS typé lié au coffre pour la surface gouvernée de formules. La version 1.2.1 supervise durablement Local REST et la vue headless, et est distribuée dans le bundle Optimike exact-SHA : un démarrage tardif ou un reload remonte une seule génération sans redémarrer le MCP et sans modifier les gates d’écriture.

## Installation rapide

1. Télécharger l’artefact CI `obsidian-bases-bridge`, ou construire le plugin avec `npm ci` puis `npm run check` dans ce dossier.
2. Créer `.obsidian/plugins/obsidian-bases-bridge/` et y copier `main.js` et `manifest.json` depuis l’artefact ou depuis `build/`.
3. Lancer Obsidian → _Settings → Community plugins_ → activer **Bases Bridge (REST)**.
4. Vérifier que le plugin **Local REST API** est actif (v3.x) et que le coffre est autorisé.
5. Garder le plugin cœur **Bases** actif : les formules sont calculées par son moteur (voir [Requêtes](#requêtes-query)). La vue « Bridge (Headless) » n’est plus nécessaire pour obtenir des valeurs évaluées.

La CI exécute les tests, construit le plugin et publie ces deux fichiers installables. Le package MCP vérifie également qu’ils sont bien présents avant distribution.

## Endpoints exposés

Préfixe officiel (recommandé) :

- `GET /extensions/obsidian-bases-bridge/bases`
- `GET /extensions/obsidian-bases-bridge/bases/:id/schema`
- `POST /extensions/obsidian-bases-bridge/bases/:id/query`
- `POST /extensions/obsidian-bases-bridge/bases/:id/upsert`
- `POST /extensions/obsidian-bases-bridge/bases`
- `GET /extensions/obsidian-bases-bridge/bases/:id/config`
- `PUT /extensions/obsidian-bases-bridge/bases/:id/config`
- `POST /extensions/obsidian-bases-bridge/engine/evaluate`
- `GET /extensions/obsidian-bases-bridge/engine/functions`
- `GET /extensions/obsidian-bases-bridge/atomic/status`
- `POST /extensions/obsidian-bases-bridge/atomic/bases/read`
- `POST /extensions/obsidian-bases-bridge/atomic/bases/cas`

Alias legacy (compat MCP) :

- `GET /bases`
- `GET /bases/:id/schema`
- `POST /bases/:id/query`
- `POST /bases/:id/upsert`
- `POST /bases`
- `GET /bases/:id/config`
- `PUT /bases/:id/config`

Les routes héritent de l’authentification Bearer + TLS local du plugin REST.

## Moteur d’Obsidian (`/engine/*`)

Ces deux routes lisent sans écrire. Elles répondent toujours `200` avec
`available`, sauf un corps de requête invalide (`400`,
`reason: "invalid_request"`).

### `POST /engine/evaluate`

Corps : `{ "path": "Dossier/X.base", "yaml"?: string, "formulas"?: string[] }`.
Sans `yaml`, la Base est évaluée telle qu’elle est enregistrée. Sans
`formulas`, toutes les formules de la Base candidate sont évaluées.

Le calcul passe par le handler CLI natif `base:query` du plugin cœur Bases
(`app.cli.handlers`), pas par un évaluateur du Bridge. Le Bridge prépare en
mémoire une Base candidate avec `parseYaml`/`stringifyYaml` : une vue de sonde
sans filtre de vue, limitée à 100 lignes, une formule de sonde `if(false, EXPR, "PARSED")`
par formule et deux formules canari. Le handler la reçoit par une interception
unique de `app.vault.cachedRead` pour ce chemin exact, restaurée dans un
`finally`. Les appels sont sérialisés. Aucun fichier n’est modifié.

Le moteur s’exécute sur le fil principal d’Obsidian : tant qu’il calcule,
Obsidian ne répond plus. Chaque formule est donc évaluée sur au plus
100 lignes (`rowLimit`), les premières que retiennent les filtres globaux de la
Base, quelle que soit la limite des vues. Une erreur de syntaxe ou une fonction
inconnue échoue sur n’importe quelle ligne ; une erreur qui ne touche que des
lignes plus loin, ou une formule vide seulement sur ces 100 lignes, peut
échapper à l’échantillon. Mesuré sur 8 000 notes liées avec des formules
`file.backlinks` : toutes les lignes 15,9 s, Obsidian bloqué tout ce temps ;
200 lignes 0,4 s.

```json
{ "available": true, "engine": "obsidian", "obsidianVersion": "1.15.1",
  "canary": { "ok": true }, "rowLimit": 100,
  "formulas": { "total": { "status": "runtime_error", "rows": 100,
    "errorRows": 2, "nullRows": 3,
    "samples": [ { "path": "a.md", "message": "Error: ..." } ] } },
  "warnings": [] }
```

`rows` vaut le nombre de lignes évaluées : égal à `rowLimit`, la Base en a
peut-être davantage.

Statuts, par ordre de priorité :

- `syntax_error` : la sonde ne renvoie pas `PARSED` (Obsidian rend `null`
  pour une formule qu’il ne sait pas analyser).
- `runtime_error` : au moins une valeur commence par `Error:` (message
  localisé, non analysé ; au plus 3 exemples dans `samples`).
- `all_null` : des lignes existent et toutes valent `null` ou vide.
- `ok` sinon ; `not_evaluated` quand aucune ligne ne correspond, ou pour une
  formule demandée absente de la Base (avertissement
  `formula_not_found:<nom>`).

À chaque appel, une formule canari correcte doit être `ok` et une formule
canari fautive (fonction inconnue) doit être en `runtime_error`, sinon la
réponse est `{ "available": false, "reason": "canary_failed" }`. Sans ligne
dans la Base, le canari est vérifié sur une note du coffre.

Indisponibilités (`formulas: {}`) : `engine_unavailable` (handler absent, par
exemple plugin cœur Bases désactivé), `canary_failed`,
`unsupported_obsidian` (avant Obsidian 1.15.0, première version prouvée),
`base_not_found`, `invalid_yaml`.

Limites :

- Le handler natif résout la Base par l’index du coffre : le fichier `.base`
  doit exister, même quand `yaml` fournit une candidate
  (`base_not_found` sinon).
- Une valeur légitime qui commence par `Error:` compte comme une erreur
  d’exécution.
- Une exception levée pendant le calcul d’une cellule devient une cellule
  vide dans la sortie native, donc un `null`.

### `GET /engine/functions?on=<Type>`

Renvoie le registre des fonctions de formule de la version installée :

```json
{ "available": true, "obsidianVersion": "1.15.1",
  "source": "obsidian-app-bundle",
  "functions": [ { "name": "round", "on": "Number",
    "params": [ { "name": "digits", "types": ["Number"],
      "optional": true, "variadic": false } ],
    "doc": "Rounds the number to the nearest integer." } ],
  "warnings": [] }
```

Le registre n’est pas dans l’API publique. Le Bridge lit le bundle en cours
d’exécution (`fetch("app.js")`) et retrouve les enregistrements
`<id>.addGlobal(new class …)` / `<id>.addForType(<Type>,new class …)`, sans
identifiant minifié codé en dur : il exige un récepteur unique et découvre les
constructeurs de paramètres et les noms de type dans le bundle. `on` vient de
la clé de documentation (`labelStringLower` → `String`, `labelValue…` →
`Any`), `Global` pour les fonctions globales. Les fonctions d’instance ne
listent pas leur premier paramètre (`self`), comme l’autocomplétion
d’Obsidian. `doc` vient de `i18next` (`formulas.funcs.<clé>`), `null` sinon.
`on` filtre sans tenir compte de la casse.

Le résultat est mis en cache par version d’Obsidian. Garde-fou : moins de 60
fonctions, ou absence de `if`, `now` ou `link`, donne
`{ "available": false, "reason": "canary_failed", "functions": [] }` ; un
bundle illisible donne `engine_unavailable`.

## Écritures de configuration

Les écritures sont désactivées par défaut. Le réglage **Autoriser le CAS
atomique des Bases** active uniquement le contrat Atomic V1 : fichier `.base`
existant, empreinte exacte du backend, précondition SHA-256 et remplacement via
`Vault.process`. Le réglage de compatibilité legacy réactive explicitement les
remplacements complets via `PUT /config` et `POST /bases`; sans lui, ces routes
n’acceptent que la validation et refusent l’effet. La surface MCP recommandée
est `bases_formula_patch_*`, pas l’envoi de YAML arbitraire.

## Requêtes (`/query`)

`POST /bases/:id/query` accepte `view`, `filter`, `sort`, `limit`, `page` et
`evaluate`. Le filtre de requête est un objet JSON. Une table de propriétés
comme `{"status":"open","priority":{"gte":2}}` exige que chaque condition soit
vraie. Les valeurs acceptées sont les scalaires, les tableaux non vides de scalaires
(une valeur suffit) et les objets d’opérateurs `eq`, `ne`, `in`,
`contains`, `gt`, `gte`, `lt` et `lte`. Les groupes `and` et `or`
prennent un tableau non vide, et `not` prend un seul nœud. Pour une expression,
mettez les chaînes entre guillemets, par exemple `{"and":["status == \"open\""]}`.
Utilisez une table quand le nom de la propriété contient des espaces.
`in` exige au moins une valeur. Avec le moteur actif, une table peut
comparer le texte d'un résultat `formula.*` à un nombre ou un booléen.
Les résultats de formule renvoyés restent au format texte.

Le Bridge valide tout le filtre avant de sélectionner les lignes. Une chaîne
à la racine ou un nœud non pris en charge renvoie HTTP 400 et
`error.code: "INVALID_PARAMS"`. `error.node` indique la position du nœud,
avec des indices à partir de zéro. Dans le MCP, l’erreur correspondante
est `VALIDATION_ERROR`. Les tables de propriétés sont prises en charge à
partir de Bases Bridge 1.3.1, avec `filterVersion: 1` dans la réponse REST.

À partir du Bridge 1.3.2, les deux modes utilisent le moteur d’Obsidian
pour appliquer les filtres globaux, les filtres de vue et la limite de la vue
(`source: "engine"`). Le moteur évalue les formules nécessaires aux
filtres ou au tri de la vue. Le Bridge applique ensuite `filter` et `sort` de
la requête, puis la pagination. `baseSnapshot` décrit les octets exacts de la
Base fournis au moteur.

Le Bridge 1.3.3 applique le tri enregistré dans la vue avant sa limite, quand
la colonne triée est affichée dans la vue. Le Bridge 1.3.5 suit aussi un tri sur
une propriété que la vue n’affiche pas, comme l’écran ; il ajoute alors
`viewSort: "applied"` pour le serveur MCP. Le Bridge 1.3.2 ignorait ce tri sans
avertissement : une vue limitée pouvait renvoyer d’autres lignes.

Le Bridge 1.3.5 rend une vue groupée dans l’ordre de l’écran. Chaque ligne porte
`group`, le titre de son groupe en texte (`null` sans valeur). `groups` donne
`property`, `order` (`ASC`, `DESC` ou `manual`), `total` et `list` : les groupes
dans l’ordre, avec `key`, `rows` (sur toutes les pages) et `before` (lignes du
groupe sur les pages précédentes). Au-delà de 50 groupes, `list` ne contient que
ceux de la page, avec leur `position`. Un `sort` qui ne change rien, faute de valeur dans les
lignes (`file.tags`, `file.backlinks`, nom inconnu), est nommé dans `warnings`.
Un `sort` de la requête ordonne toutes les
lignes sans suivre les groupes, et `warnings` le dit. Les groupes viennent de la
classe publique `BasesQueryResult` d’Obsidian ; s’ils manquent, `groups` est
absent et l’ordre reste celui de la liste. C’est aussi le cas au-delà de 2 000
groupes, et au-delà de 1 000 fichiers pour un groupe ou un tri caché qui lit
`file.backlinks` (100 pour une formule qui lit les rétroliens d’un autre
fichier) : Obsidian ne répondrait plus pendant trop longtemps.

La réponse ne contient que des notes. Si l’écran montre aussi des Canvas, des
images ou d’autres fichiers dans la vue, `warnings` donne leur nombre. Comme à
l’écran, ils prennent leur place dans la limite de la vue.

Le Bridge 1.3.5 rend aussi les colonnes `file.*` que la vue affiche au-delà du
nom, du chemin, du dossier, de l’extension, de la taille et des dates :
`file.tags`, `file.links`, `file.backlinks`, `file.embeds`, `file.properties`,
etc. Leur valeur est le texte d’Obsidian ; une liste devient un tableau de
textes. Elles ne sont calculées que pour les lignes de la page. Pour les
rétroliens, Obsidian relit les liens de tout le coffre à chaque ligne ; le Bridge
les lit une seule fois pour la page, le groupe ou le tri. Une liste s’arrête à
20 éléments : `truncated`, sur la ligne, donne alors sa longueur réelle par
colonne, et `warnings` le dit. Le titre d’un groupe s’arrête à 20 éléments
ou 200 caractères et finit par le nombre total ; un deuxième groupe au même
début finit par `[2]`.

- `evaluate: true` renvoie les valeurs de formule des lignes de la page dans
  `computed` et dans les clés de formule de `props`, sous la forme texte que
  rend le moteur (`null` si vide).
- `evaluate: false` omet ces champs et évite le calcul des colonnes de résultat.

Dans les deux modes, un `filter` ou un `sort` de la requête sur `formula.*`
nécessite les valeurs de toutes les lignes, par lots de 100 (20 si une formule
lit des rétroliens) jusqu’à 1 000 lignes. Au-delà, le Bridge ignore les conditions et tris sur formule et émet
`formula_filter_not_evaluated:too_many_rows:<lignes>:1000`. Les autres critères
s’appliquent toujours.

Sur 8 000 notes liées avec `evaluate: true`, une page de 50 lignes prenait
0,45 s, avec une réponse d’Obsidian en 0,2 s au plus. Un filtre et un tri sur
formule sur 820 lignes prenaient 2,5 s, avec un blocage d’Obsidian de 1,2 s au
plus par lot. Le calcul de toutes les lignes en une fois bloquait Obsidian
pendant 15,9 s.

Une sélection impossible renvoie HTTP 503 (`base_query_selection_unavailable`).
Si un fichier sélectionné disparaît pendant la requête, le Bridge renvoie
HTTP 503 avec `base_query_row_disappeared` et `retryable: true`.
Une vue inconnue renvoie HTTP 404 (`base_view_not_found`). Si seules les
colonnes de résultat ne peuvent pas être calculées après la sélection, les
lignes sont renvoyées avec `formula_not_evaluated:<nom>:<raison>`.

Installez ensemble le MCP et le Bridge de la même release. Le lecteur gouverné
demande explicitement son [instantané de sélection](../../docs/base-row-patch-m5.md#sealed-selection)
sur la route qualifiée du Bridge.

## Upsert robuste

`POST /bases/:id/upsert` accepte :

- `operations` : tableau `{ file, set?, unset?, expected_mtime? }`
- `continueOnError` : poursuit le lot après une erreur individuelle
- `dryRun` : valide les fichiers, les `mtime` et les clés sans écrire

Garde-fous :

- `file.*` et `formula.*` sont refusés car ce sont des champs virtuels/calculés.
- `création`, `creation` et `modification` sont refusés car ils peuvent être auto-gérés par le coffre.
- Les timeouts `processFrontMatter` sont classés en `write_timeout`, ce qui permet au MCP de retry l’opération seule après backoff.

Usage recommandé pour les lots sensibles : commencer par `dryRun: true`, puis écrire en petits chunks côté MCP.
