# Doctor des capacités runtime

Version anglaise : [capability-doctor.md](capability-doctor.md)

`obsidian_runtime_status` est la surface diagnostique canonique unique du
processus Optimike MCP actif. Elle conserve le statut runtime redacted existant
et ajoute `capabilityManifest`, un contrat JSON versionné. Aucun nouvel outil
MCP n’est ajouté.

Utilisez-la lorsqu’un outil est absent, qu’un Bridge est froid, qu’Operon semble
en lecture seule ou qu’une requête HTTP a été refusée par l’admission. Le doctor
observe seulement : il ne répare pas le runtime, n’accorde aucune capacité, ne
démarre aucun plugin et ne modifie pas le coffre.

## Contrat

Le premier contrat public est `capabilityManifest.contractVersion: 1`. Chaque
capacité expose trois faits indépendants :

- `discoverable` : au moins un outil préféré de la capacité est présent dans le
  profil MCP actif et dans l’instance serveur concrète ;
- `available` : la vérification en cours confirme que le backend ou un repli documenté est utilisable ;
- `authorized` : les identifiants, le switch du Bridge ou le grant Operon
  courant autorisent la capacité.

Ces booléens ne doivent pas être fusionnés. Par exemple, une mutation Operon
peut être découvrable et techniquement disponible avec `authorized: false`
tant que son grant Developer API reste en attente. Un Bridge Canvas sain peut
aussi être disponible et autorisé avec `discoverable: false` dans le profil
`standard`.

Chaque entrée fournit également :

- `state` : `ready`, `degraded`, `blocked`, `unavailable` ou `hidden` ;
- `reasonCode` : une cause machine fermée et stable ;
- `nextAction` : un code d’action sûre fermé ;
- `preferredTools` : des noms d’outils canoniques bornés, jamais des données du
  caller ou du backend.

Le manifeste couvre Local REST, les lectures du coffre, la recherche
sémantique, les lifecycles gouvernés remplacement de note, patch texte du corps, Frontmatter, Canvas et Base, ainsi
que les lectures et écritures Operon. La recherche sémantique n’est utilisable
que si son runtime d’index et son fournisseur de requêtes sont activés. Une
sonde terminée doit observer au moins un vecteur valide de la source actuelle.
`semantic_query_embedding_disabled` signale un switch
`ENABLE_QUERY_EMBEDDING` volontairement coupé ; `semantic_index_unavailable`
et `refresh_semantic_index` couvrent un index absent, vide, malformé ou périmé.
`semantic_embedder_unavailable` et `configure_query_embedder` signalent
un fournisseur de requêtes impossible à construire ou dont la dernière
vérification a échoué. Par exemple, un index du modèle intégré de Smart
Connections exige le paquet optionnel `@huggingface/transformers`. Pendant
un chargement de moins de deux minutes, un délai dépassé signale
`semantic_index_loading` avec `wait_for_semantic_index`. La capacité est
`degraded` et utilisable si un index déjà validé a été persisté et que le
fournisseur de requêtes peut être initialisé. Une recherche attend alors le
chargement. Sans ces preuves, `available` reste à `false`. Si un index a été
persisté et que le fournisseur est inutilisable, la raison est
`semantic_embedder_unavailable`. Dans les autres cas, un délai
dépassé signale `probe_slow`. Le doctor n’envoie jamais de requête d’embedding
de test.

**Cache sémantique froid.** La recherche sémantique lit les vecteurs de Smart
Connections à travers un cache SQLite dérivé. Après un redémarrage ou une mise
à jour, le premier chargement les relit (plusieurs secondes sur un gros coffre ;
la mise à jour vers la 3.18 reconstruit le cache une fois). Par défaut, le
serveur lance ce chargement au démarrage (`SEMANTIC_SEARCH_PREWARM=true`), garde
l’instantané chargé 60 s entre deux contrôles de la source
(`SMART_ENV_CACHE_TTL_MS=60000`), et le doctor attend sa sonde 2,5 s. Une
recherche lancée pendant le chargement l’attend et répond.

Les lectures issues du cache Operon sont
signalées `degraded` avec `operon_snapshot_fallback` ; un snapshot n’est jamais
présenté comme preuve qu’une mutation peut s’exécuter ou a été appliquée.

Sur un runtime headless, `operon-read` suit ce que servent les outils de
lecture filesystem :

- Réglages Operon présents, cache partagé prêt et aucune exclusion
  personnalisée du coffre : `ready`.
- Pas de réglages Operon utilisables (`data.json` absent, ou anciennes
  données sans liste de pipelines) : `degraded` avec
  `operon_settings_unavailable` et `load_or_update_operon`. Les outils
  décodent les champs canoniques depuis le coffre ; le statut de workflow,
  l’état des cases des tâches-fichiers et les filtres enregistrés exigent les
  réglages du plugin.
- Le dernier rafraîchissement du cache a échoué sur certaines notes, par
  exemple une note que le serveur ne peut pas lire : `degraded` avec
  `operon_notes_unreadable` et `check_vault_filesystem`, avec ou sans réglages
  Operon. Une lecture dont la portée peut inclure une note illisible est
  refusée avec `operon_filesystem_note_unreadable` ; les autres répondent.
- Exclusions personnalisées du coffre (`OBSIDIAN_VAULT_EXCLUDE_PATTERNS`
  au-delà des motifs par défaut) : `unavailable` avec
  `operon_vault_exclusions_configured` et `use_live_runtime`, quel que soit
  l’état du cache. Les notes exclues peuvent porter des tâches dans n’importe
  quelle portée : toute lecture de tâches est refusée avec
  `operon_filesystem_inventory_incomplete` ; le Desktop Bridge les sert.
- Un fichier de configuration Operon chargé par les lectures est illisible
  comme JSON (`data.json`, le `manifest.json` du plugin, ou
  `state/pinned-tasks.json` quand `data.json` ne porte pas l’état des
  épingles) : `unavailable` avec `operon_configuration_invalid` et
  `check_vault_filesystem`, quel que soit l’état du cache. Toute lecture de
  tâches est refusée avec `operon_filesystem_configuration_invalid`. Le
  manifeste et les outils de lecture chargent et valident ces fichiers avec le
  même code.
- Aucune tâche servie : `unavailable`. C’est le cas sans cache partagé,
  pendant la construction du cache, avec un fichier de configuration Operon
  invalide, avec des exclusions personnalisées, ou quand un rafraîchissement a
  échoué sans lister toutes les notes illisibles (plus de 200 notes, ou un
  échec qui ne tient pas à une note). `operon_status`,
  `operon_get_configuration` et `operon_validate` peuvent encore répondre,
  avec des compteurs, des réglages ou des violations, mais aucune tâche.

Quand plusieurs de ces conditions sont réunies, les codes suivent un ordre
fixe. Les outils de lecture vérifient, dans cet ordre : le cache partagé
(absent : `operon_filesystem_cache_unavailable`), sa source (rafraîchi depuis
Local REST : `operon_filesystem_cache_source_unverified`), les fichiers de
configuration Operon (`operon_filesystem_configuration_invalid`), puis les
exclusions personnalisées (`operon_filesystem_inventory_incomplete`) et les
notes de la portée lue. Le manifeste signale d’abord un fichier de
configuration que les lectures refusent (illisible, pas du JSON ou de forme
inattendue), puis les exclusions personnalisées, quel que soit
l’état du cache, car les deux refusent encore toute lecture de tâches une fois
le cache prêt. Ainsi, avec des exclusions personnalisées et sans cache
partagé, le manifeste indique `operon_vault_exclusions_configured` et les
outils répondent `operon_filesystem_cache_unavailable` ; avec des exclusions
personnalisées, un `data.json` invalide et un cache de fichiers prêt, le
manifeste indique `operon_configuration_invalid` et les outils répondent
`operon_filesystem_configuration_invalid` (sans cache partagé, ils répondent
`operon_filesystem_cache_unavailable`).

`operon-write.operations` projette séparément chaque route publique de
mutation. `operon_mutations_disabled` signifie que le switch d’écriture du
Bridge est coupé. `mcp_operon_mutations_disabled` signifie que l’opt-in apply
séparé du MCP reste coupé, tandis que `write_policy_blocked` et
`operation_policy_blocked` préservent la frontière globale ou propre à
l’opération de `MCP_WRITE_MODE`. Les dry-runs peuvent rester disponibles sans
faire croire qu’apply est autorisé. La même frontière `write_policy_blocked`
s’applique aux écritures gouvernées remplacement de note, patch texte du corps, Frontmatter, Canvas et Base.
`operon_duplicate_conflicts` rend les lectures et écritures Operon
indisponibles jusqu’à résolution des identités dupliquées.
`operon_capability_not_advertised` signifie
que le dernier
snapshot de statut n’annonce pas cette opération exacte ; l’étape sûre consiste
à appeler son chemin exact de dry-run/plan afin qu’Operon ne négocie que cette
capacité. Le doctor ne demande pas lui-même le grant. Un mélange d’opérations
annoncées et froides devient `operon_partial_capabilities`, jamais une
autorisation globale d’écriture.

## Profil, runtime et autorisation restent séparés

Le doctor distingue trois causes courantes d’absence :

| Cause                                                                       | `reasonCode`               | Action sûre           |
| --------------------------------------------------------------------------- | -------------------------- | --------------------- |
| Le profil sélectionné masque volontairement la famille                      | `profile_hidden`           | `switch_tool_profile` |
| Le mode runtime ne peut pas héberger la famille                             | `runtime_mode_unavailable` | `use_live_runtime`    |
| Le mode et le profil l’autorisent, mais son runtime ne s’est pas initialisé | `runtime_not_initialized`  | `restart_mcp_runtime` |

La création de notes et les modifications de notes, de propriétés et de lignes
de Base sont `blocked` avec
`unsupported_date_property_configuration` et `review_date_plugin_settings` quand
un plugin de dates actif utilise des réglages impossibles à vérifier après une
écriture. Les modèles et les chemins exclus de la gestion des dates restent
modifiables.

Un catalogue de profil statique ne peut donc pas déclarer qu’un outil gouverné
est découvrable lorsque le runtime du Bridge correspondant n’a pas réellement
été monté.

## Probes live bornés

Un appel de statut lance en parallèle les sondes configurées de Local REST,
Atomic Write, Bases Atomic et Operon. Il lance la sonde sémantique après la
fin des sondes HTTP, pour qu’une validation sémantique à froid ne retarde pas
les observations HTTP de cet appel. Chaque sonde a 2,5 secondes. Un délai
dépassé donne en général `degraded`, `probe_slow`,
`retry_capability_probe`, et les deux champs `available: false` et
`authorized: false`. L’état `degraded` peut aussi signaler un repli
utilisable. Lisez la raison et les deux champs avant d’agir.

Une restriction d’écriture connue conserve `blocked` et sa raison même
si la sonde est lente. Un refus d’authentification de Local REST conserve
aussi `blocked`. Une panne constatée du Bridge donne `unavailable` pour les
opérations qui en dépendent. En lecture, Operon peut toujours signaler
`operon_snapshot_fallback` si le contrôle live renvoie un échec et qu’un
instantané de lecture est utilisable. Une vérification réussie et autorisée
donne `ready`. Un profil qui masque les outils donne `hidden`.

Le résultat d’une sonde lente vaut pour l’appel de statut en cours. Pour
une lecture, relancez le contrôle ou appelez directement l’outil. Pour une
écriture, consultez le plan ou le dry-run exact et son autorisation avant
l’apply. Les erreurs HTTP brutes, réponses des Bridges et messages
d’exception restent hors du manifeste.

La projection de l’admission HTTP contient uniquement des compteurs agrégés.
`pressured` signifie que le processus courant a observé une mise en file, un
refus, un timeout ou une annulation. Si la requête du doctor ne peut elle-même
être admise, l’erreur publique d’admission fait foi : réessayer après le délai
borné annoncé.

## Frontière de confidentialité

Le doctor ne retourne jamais :

- les chemins du coffre ou des journaux ;
- les URL Local REST ou Bridge ;
- les clés API, headers d’autorisation, binding fingerprints ou hashes de
  configuration ;
- le contenu des notes, Frontmatter, Bases, Canvas, tâches ou erreurs ;
- les diagnostics Bridge bruts ou messages d’exception bruts.

Le contrat est testé par la projection pure, un véritable appel MCP en mémoire,
les routes HTTP immuables par profil et des fixtures de timeout. Exécuter :

```bash
npm run test:capability-doctor
```

Le canary de release reste en lecture seule mais doit viser le coffre jetable
Pilot 2. Il démarre le candidat exact, appelle le doctor via `standard`,
`authoring`, `tasks` et `full`, vérifie les trois Bridges ainsi qu’Operon, écrit
une preuve JSON redacted dans le dossier temporaire de l’OS et consigne
`vaultMutations: 0` :

```bash
CAPABILITY_DOCTOR_CANARY_CONFIRM=I_UNDERSTAND_THIS_IS_A_READ_ONLY_PILOT_2_CANARY \
OBSIDIAN_API_KEY=... \
OBSIDIAN_BASE_URL=http://127.0.0.1:... \
OBSIDIAN_VAULT=/chemin/absolu/vers/pilot-2 \
npm run smoke:capability-doctor-live
```

Autorités liées : [Profils de surface d’outils](tool-surface-profiles.fr.md),
[Matrice des capacités](runtime-capability-matrix.fr.md),
[Récupération du lifecycle](bridge-lifecycle.fr.md) et
[Exploitation](../OPERATIONS.fr.md).
