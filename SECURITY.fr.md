# Sécurité et frontière de déploiement

English version: [SECURITY.md](SECURITY.md)

![Frontières de sécurité et opérations explicitement gouvernées d’Optimike Obsidian MCP](docs/assets/readme/security.fr.svg)

Optimike Obsidian MCP peut lire et, dans des profils explicitement activés,
modifier une connaissance locale importante. Le processus, son environnement et
chaque client connecté appartiennent à une même frontière de sécurité.

## Postures supportées

| Profil                     | Statut                | Frontière minimale                                                        |
| -------------------------- | --------------------- | ------------------------------------------------------------------------- |
| Proxy stdio local          | Recommandé            | Utilisateur et machine locale de confiance                                |
| HTTP local sur `127.0.0.1` | Supporté avec limites | Identité JWT/OAuth réelle pour les outils protégés ; origins étroites     |
| HTTP distant               | Pilote seulement      | Reverse proxy TLS revu, réseau privé/firewall, auth réelle et supervision |
| Serveur Node public direct | Non supporté          | Ne pas déployer                                                           |

Lier le processus Node à `0.0.0.0` n’en fait pas un service public sécurisé. Le
serveur ne fournit ni terminaison TLS ni frontière complète pour Internet.

## Secrets et configuration locale

- Conserver `OBSIDIAN_API_KEY`, `OPENAI_API_KEY`, secrets JWT et identifiants
  OAuth dans l’environnement du processus ou un coffre de secrets.
- Ne jamais committer le vrai `MCP_EXTERNAL_ROOTS_FILE` ni les chemins machine.
- Ne pas placer identifiants ou racines personnelles dans les notes
  distribuables, logs ou rapports de bug.
- Faire tourner tout identifiant accidentellement divulgué.

## Authentification HTTP

Un profil HTTP protégé doit explicitement définir :

```text
MCP_AUTH_MODE=jwt
MCP_AUTH_SECRET_KEY=<secret-fort-de-32-caracteres-minimum>
MCP_ALLOWED_ORIGINS=<origins-explicites>
```

OAuth est supporté par le transport, mais un déploiement OAuth distant reste
pilote tant que métadonnées provider et interopérabilité client ne sont pas
validées. [Utiliser son coffre depuis ChatGPT et Claude](docs/connect-from-anywhere.fr.md)
décrit le montage essayé avec Auth0, Tailscale Funnel, Claude et ChatGPT.

Toute opération external-root en HTTP direct exige `external:read`. Le handoff
binaire HTTP exige aussi :

```text
MCP_HTTP_HANDOFF_ENABLED=true
```

Le broker refuse le placeholder d’authentification de développement. Les
tickets sont liés à l’identité, éphémères, à usage unique et absents des URL.
Ils n’autorisent aucune création, modification, suppression ou synchronisation.
Le HTTP direct refuse aussi `external_references_scan` et toutes les opérations
`external_move_*`.

L’entrée HTTP fournie dans `mcp.json` est volontairement un profil de
développement Inspector non authentifié, limité au loopback et avec handoff HTTP
désactivé. Ce n’est pas une configuration de production.

Voir [Configuration des racines](docs/external-roots-setup.fr.md) et
[ADR HTTP](docs/adr/ADR-HTTP-External-Artifact-Delivery.md). La frontière du
move local est définie dans
[l’ADR Intégrité des références externes](docs/adr/ADR-External-Reference-Integrity.fr.md).

## Contrat P0 de confidentialité des erreurs et des logs

Exception explicite pour les plans de création et de remplacement complet :
en cas de `frontmatter_not_obsidian_canonical`, `expectedFrontmatter` contient
la forme canonique du seul frontmatter fourni dans cette même requête. Il ne
contient ni corps de note, ni contenu lu du coffre, ni diagnostic du parseur,
ni chemin. Les données de l’appelant restent interdites dans les logs ; les
autres erreurs gardent l’enveloppe fermée ci-dessous.

La frontière P0 est appliquée aux sinks MCP d’erreur et de journalisation
partagés :

- Les erreurs MCP et Bridge passent par leurs enveloppes publiques canoniques :
  un `code` fermé, un `message` stable du catalogue et seulement des champs de
  diagnostic autorisés. Les messages d’exception bruts, stacks et détails
  arbitraires ne franchissent aucune de ces frontières publiques.
- Chaque erreur normalisée par la frontière MCP partagée reçoit un UUID généré
  de façon cryptographique. Le même identifiant est conservé dans l’enveloppe
  de diagnostic publique et les logs structurés afin de corréler cette erreur
  entre MCP et le serveur.
- Les rejets HTTP utilisent la même enveloppe JSON-RPC fermée. Son
  `error.code` est un entier du protocole JSON-RPC, tandis que la catégorie
  applicative fermée reste dans `error.data.applicationCode`.
  `error.data.requestId`, le header `X-Request-Id` et l’entrée ErrorHandler
  portent un seul et même UUID ; `SERVICE_UNAVAILABLE` et `TIMEOUT` sont
  mappés vers `503` et `504`.
- Les entrées du caller et les réponses backend ne sont jamais journalisées en
  clair. Corps, contenu du coffre, chemins, headers, tokens, noms/messages
  d’exception et champs de contexte arbitraires sont omis ou réduits à des
  métadonnées structurelles. Les chaînes issues du caller conservées pour
  corrélation sont fingerprintées par HMAC avec un secret généré pour le
  processus courant ; les fingerprints changent au redémarrage et ne sont pas
  réversibles comme un hash dictionnaire simple.
- Les champs de log destinés à l’exploitation sont des vocabulaires fermés ou
  des identifiants bornés : `toolName` enregistré, `operation` et `module`
  définis par le code et de forme identifiant, `routeClass` de Local REST API,
  et `errorClass` lue dans le code système ou le statut HTTP d’un échec, jamais
  dans son message. Tout ce qui sort de ces vocabulaires reste fingerprinté par
  HMAC comme avant.
- Les diagnostics de recovery sont volontairement étroits : seuls des IDs,
  digests, références et codes fermés de raison/phase/outcome validés par
  schéma peuvent être retournés. Les erreurs d’items batch peuvent conserver
  leur ordinal et l’exact chemin relatif au coffre déjà validé et fourni par le
  caller. Un chemin issu d’un Bridge/backend non fiable, un chemin absolu et le
  texte d’erreur backend ne franchissent jamais cette frontière.
- Un refus de nom de note (codes `note_name_*`, voir les
  [règles de nom de note](docs/note-name-rules.fr.md)) renvoie en plus un `hint`
  limité à un vocabulaire fermé de phrases fixes (avec éventuellement un numéro de
  segment et un point de code) et, quand une correction sûre existe,
  `suggestedPath` / `suggestedName`. Une proposition est dérivée du chemin de
  l’appelant, n’est rendue que si elle respecte la même règle de nom et n’est
  jamais écrite dans les journaux. C’est une exception explicite et bornée à la
  règle selon laquelle aucune chaîne dérivée de l’appelant ne traverse
  l’enveloppe publique.
- `@modelcontextprotocol/sdk` est épinglé exactement à `1.30.0` : le hook privé
  `createToolError` n’est que le fallback ultime pour la validation SDK et les
  outils inconnus. La CI échoue en cas de dérive de dépendance jusqu’à ce que le
  SDK fournisse un équivalent public.

Il s’agit d’une frontière de confidentialité, pas d’une promesse d’absence de
métadonnées opérationnelles dans les logs. Des champs autorisés comme méthode,
classe de route, statut, compteurs, longueurs et durées peuvent rester, tandis
que les corps de requête et les suffixes de route restent exclus.

## Frontière de confidentialité du cockpit d’opérations P5

Le cockpit read-only `obsidian_list_pending_operations` est une projection
publique volontairement fermée pour reprendre un travail gouverné. Chaque ligne
retournée contient uniquement `operationKind`, le `planRef` métier, `state`,
`admittedAt`, `updatedAt`, `ageSeconds` borné, `nextAction` fermé (`apply`,
`status` ou `recover`) et le booléen `closeAllowed`. Le curseur opaque ne
contient que la dernière clé publique de tri.

Le cockpit ne retourne ni ne journalise de chemins du coffre ou des journaux,
clés d’idempotence ou autres clés secrètes, noms de cibles, contenu de Note ou
Canvas, valeurs de formule/frontmatter, hashes ou digests, bindings backend,
propriétaires d’exécution, détails d’erreur ni payloads d’erreur. Il est
uniquement un inventaire : il n’appelle aucun backend, status, apply ou recovery,
ne balaie pas les leases, ne purge pas la rétention et ne modifie aucun journal.
Les outils de chaque famille restent responsables de leurs propres contrôles
d’autorisation, de profil, de politique, de Bridge et de binding.

Le contrat est exercé par `npm run test:log-privacy` (fixture des items batch
incluse) sur Linux et Windows dans la CI. Le job CI `bridge-privacy` exécute
aussi les contrôles de confidentialité des Bridges Bases, Operon et Atomic
Write sur les deux plateformes.

## Clôture administrative et fence au point d'effet

`obsidian_operation_close` n'écrit jamais de note et ne transforme jamais une
issue incertaine en succès. Il ne clôt que si l'Atomic Write Bridge prouve, à
son point d'effet, qu'aucune tentative ne peut encore agir ; un Bridge sans
fence, injoignable, une identité différente ou un effet en cours refusent sans
rien changer. Les preuves conservées contiennent verdicts, époques, identifiants
de tentative, version et identité du Bridge et l'empreinte actuelle de la note ;
jamais de contenu de note, de chemin dans une erreur ni de clé d'idempotence.
Les jetons de fence ne sont pas des secrets d'accès : l'authentification Local
REST s'applique toujours. Activer **Exiger un jeton de fence pour toute
écriture** refuse les écritures des clients MCP qui n'envoient pas de jeton.

## Frontière reverse proxy

Définir `MCP_TRUST_PROXY=true` seulement si :

- un reverse proxy revu écrase les headers de forwarding ;
- la politique réseau bloque l’accès direct au processus Node ;
- TLS, limites de connexion/corps et supervision sont en place.

Le booléen n’authentifie pas le proxy. Les headers de forwarding sont ignorés
par défaut.

## Sécurité des écritures

- Commencer les profils serveur et CI en `headless-readonly`.
- Tester `headless-guarded` et `headless-filesystem` sur un coffre copié ou
  dédié.
- Conserver `MCP_WRITE_MODE=readonly` tant que les écritures voulues ne sont pas
  comprises.
- Les outils d’écriture directe et le remplacement gouverné refusent tout
  chemin caché du coffre (un segment qui commence par `.`, comme `.obsidian/`,
  `.trash/` ou `.git/`) avec `hidden_path_write_refused`, avant tout effet sur
  le disque ou via Local REST.
- Le remplacement gouverné d’une note complète n’est exposé qu’avec un service
  Obsidian REST live partagé. Le planning est refusé en `readonly` ; apply et
  recover revalident la politique d’écriture courante avant tout effet possible.
- Le frontmatter protégé est parsé structurellement et comparé depuis la même
  lecture Bridge qui scelle le hash initial. Un remplacement de fichier complet
  ne peut pas contourner `MCP_PROTECTED_FRONTMATTER_KEYS`.
- L’Atomic Write Bridge conserve deux gates d’écriture indépendants, Markdown
  et Canvas, désactivés par défaut, et impose type de cible, binding backend et
  CAS SHA-256 via `Vault.process`. Le CAS Canvas valide aussi les identités et
  références du graphe. Après une réponse perdue,
  appeler `status`, jamais une nouvelle mutation aveugle ; `recover` reprend
  uniquement le plan exact scellé et n’est pas un undo.
- Les plugins de date pris en charge n’affaiblissent pas ce CAS. Le Bridge
  `0.3.0` protège dynamiquement leurs propriétés actives de création,
  modification et dernière vue. La création doit déjà exister et la dernière
  vue n’est jamais ignorée. Seule une propriété de modification compatible peut
  être admise : le MCP attend le délai d’observation borné annoncé et n’accepte
  qu’un timestamp canonique et monotone dans la fenêtre réelle d’apply (cinq
  minutes au maximum), si restaurer cette ligne rend la note byte-identical à
  la cible scellée. Les configurations à effets multiples restent refusées
  fermées. Un nom de propriété actif impossible à représenter sûrement est
  signalé par plugin/rôle et bloque l’écriture avant CAS ; il n’est jamais omis
  silencieusement. Toute autre dérive reste refusée fermée.
- `MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH` contient le contenu scellé des plans
  non terminaux. Le conserver local à la machine, à accès restreint, hors du
  coffre, des dépôts, dossiers synchronisés, artefacts publiés et diagnostics
  publics.
- Le fichier d’annulation (`obsidian-undo-….sqlite`, à côté de ce journal) garde
  l’ancien texte des écritures gouvernées, 30 jours par défaut, notes supprimées
  comprises, corbeille vidée ou non. Il est compressé, pas chiffré : mêmes
  précautions. `MCP_OBSIDIAN_UNDO_RETENTION_DAYS=0` n’en garde aucun et efface
  ceux déjà gardés ; une désinstallation n’efface rien, et les sauvegardes comme
  Time Machine copient le fichier. Voir [Annuler](docs/undo.fr.md#où-sont-gardés-les-anciens-textes).
- L’atomicité couvre uniquement la transition contrôlée de la note cible. Sync,
  watchers, plugins tiers, indexeurs et automatisations externes ne sont pas
  annulés par la récupération du plan.
- L’apply Operon exige le réglage Bridge et
  `OPERON_MUTATIONS_ENABLED=true`.
- Utiliser dry-run, révisions/hashes attendus et preuve après écriture.
- Les racines externes sont read-only par défaut. Le scan, le plan et le status
  du move externe restent uniquement diagnostiques.
- L’apply, le rollback et toute récupération mutante automatique du move
  externe sont désactivés sur toutes les plateformes jusqu’à l’existence d’un
  primitive native handle-relative auditée. La raison runtime est
  `native_handle_relative_mutation_unavailable`.
- Le contrat désactivé conserve les reçus redacted, les snapshots SQLite
  privés, le rejet des bindings legacy et des sessions/bindings stale, ainsi
  que les preuves CAS exactes avant toute future activation.
- L’absence de cible, la classification exacte des références, le rejet de
  binding/session et les preuves CAS exactes restent des exigences d’une future
  primitive. Le design hard-link/unlink est retiré : ce n’est plus un mécanisme
  de mutation actuel.
- Toute référence ambiguë, historique, legacy ou non supportée bloque toute
  mutation future. La réparation par hash exact reste une exigence future de
  `headless-filesystem` sur copie ou coffre dédié ; Local REST n’impose pas
  `If-Match` pour les remplacements de note complète et ne peut pas autoriser
  une mutation externe.
- `MCP_EXTERNAL_MOVE_JOURNAL_PATH` contient l’état durable des plans et les
  préimages de notes. Le conserver local à la machine, à accès restreint, hors
  dépôts, dossiers synchronisés et diagnostics publics.
- Aucun upload, create, replace, move de dossier/cross-root, overwrite, delete,
  corbeille ou sync externe n’est activé.

## Frontière Frontmatter gouvernée

P1 ne modifie que les plages source top-level explicitement autorisées. Tout
YAML non supporté ou commentaire d’appartenance ambiguë échoue fermé. Le cache
ne devient jamais une autorité d’admission, de CAS, de commit ou de recovery. P1
réutilise le journal et le fencing P0 ; aucun observateur ne peut emprunter
l’autorité d’un exécuteur et aucun second moteur de récupération n’est créé.

La projection durable conserve hashes et plages, jamais les valeurs patchées ni
le Markdown compilé. Les clés protégées et le write mode courant sont contrôlés
au planning puis avant chaque effet P0 possible.

## Installateur et autorisation d’écrire

`setup --writes on` n’active pas l’écriture dans un vrai coffre. La commande dépose une
demande dans le dossier de l’Atomic Write Bridge, et le plugin pose la question à la
personne dans une fenêtre d’Obsidian : **Autoriser** ou **Garder la lecture seule**. Un
clic sur **Autoriser** active les deux réglages `allowWrites` et `allowNoteCreates`, et le
plugin enregistre la réponse avec l’identifiant de la demande. L’installateur garde cet
identifiant hors du coffre, et ne fait passer le serveur de `readonly` à `full` que
pour la réponse à sa propre demande. Fermer la fenêtre vaut refus.

- **`full` n’ouvre pas tout.** Le serveur installé n’offre que les outils du profil
  standard. Chaque changement qu’ils font exige son propre réglage dans le plugin, contrôlé
  par le plugin lui-même : `allowWrites` pour modifier, `allowNoteCreates` pour créer,
  `allowNativeMoves` pour déplacer ou renommer. Le clic active les deux premiers, jamais le
  troisième. Si la personne l’avait déjà activé, la fenêtre le dit, et dit ce que le clic
  permet alors. Aucun outil de ce profil ne supprime les notes de la personne.
  Annuler une création met à la corbeille la note que l’IA vient de créer, si
  `allowNoteDeletes` est activé.
- **Limites de `guarded` que `full` n’a pas :** 100 000 caractères par écriture et 25
  opérations par lot. Les limites propres aux outils restent, dont 5 Mio par note. Une
  installation en `readonly` ou en `guarded` garde ce mode après une mise à jour.
- **Un dossier fermé ne se rouvre que par un clic.** `--denied-folders` ferme un dossier tout de
  suite. `--reopen-folders` ne fait que demander : une fenêtre nomme les dossiers, et sa réponse
  n’autorise rien d’autre, pas même l’écriture. Revenir à une version qui ignore les dossiers
  fermés est refusé. La liste est gardée en clair hors du coffre ; un programme qui a accès au
  disque peut la changer.
- **Des réglages déjà activés ne sont pas une réponse.** Dans un coffre copié, synchronisé
  ou réglé à la main, `--writes on` pose quand même la question, et un refus laisse les
  réglages tels qu’ils étaient et le serveur en `readonly`.
- **Une demande appartient à un coffre sur un ordinateur.** Abîmée, vieille de plus de
  30 minutes ou faite ailleurs, elle n’ouvre aucune question. La réponse donnée sur un
  autre ordinateur est ignorée.
- **Une demande qui disparaît n’est pas un refus.** L’installateur la repose une fois, puis
  s’arrête, et le serveur reste en `readonly`.
- **Une fois autorisée, l’écriture n’est plus redemandée.** `setup` et `update` gardent
  `full`, jusqu’à `--writes off`, un changement de coffre, ou `--writes on` après la
  coupure des réglages dans Obsidian.

- **Ce que cela protège.** Une IA qu’une page, une note ou un fichier piégé pousse à
  lancer `--writes on` ne peut plus activer l’écriture par cette commande : il faut encore
  qu’une personne accepte dans Obsidian.
- **Ce que cela ne protège pas.** Une IA qui a un terminal, ou la main sur l’écran, peut
  modifier des fichiers du coffre, réglages des plugins compris, ou cliquer, sans passer
  par ce serveur. Aucun serveur MCP ne peut l’empêcher. Limitez ce que l’application d’IA
  elle-même peut lancer sans vous demander.
- **La réponse est un fichier du coffre.** Un programme qui peut écrire dans les fichiers du
  coffre peut fabriquer la réponse **Autoriser** ; un autre appareil qui synchronise le
  coffre le pourrait sans doute aussi (pas essayé).
- Le coffre d’essai créé par `setup --practice` est ouvert à l’écriture dès le départ.
- « Faire confiance à l’auteur et activer les modules » est un choix d’Obsidian pour tout
  le coffre : il démarre tous les modules communautaires qui y sont listés, pas seulement
  ceux que setup ajoute.

## Frontière de la confirmation d’apply

La confirmation facultative de l’apply (`MCP_APPLY_CONFIRMATION=elicit`, voir
[patches texte gouvernés](docs/governed-text-patch-p4.fr.md)) est une question
supplémentaire, pas une autorisation. Elle ne remplace jamais le sceau, le CAS,
la politique d’écriture ni un grant du Bridge, et elle confirme seulement le
plan désigné par son empreinte. Une acceptation peut venir d’un hook de l’hôte
ou d’une politique d’approbation automatique : le reçu indique donc
`confirmation: "elicited"` et ne prétend jamais à une approbation humaine. Un
refus, une annulation, une expiration, un échec de relais ou un `requestState`
dont le HMAC ou le lien au plan échoue n’écrit rien et revient en erreur. La
question porte la cible, les types d’opérations, les noms des clés de
frontmatter modifiées et la référence du plan, jamais le texte scellé.

## Contrôles dépendances et release

```bash
npm run audit:production
npm audit signatures
npm run build
npm run test:runtime
npm run test:external-roots
npm run test:docs
```

## Signaler une vulnérabilité

Utiliser le signalement privé de vulnérabilité ou les Security Advisories
GitHub quand ils sont disponibles. Ne jamais inclure identifiants actifs,
chemins privés, documents client ou payloads d’exploitation dans une issue
publique.
