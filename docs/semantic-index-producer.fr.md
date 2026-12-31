# Producteur d’index sémantique autonome

Utiliser Node 22.13.0 ou ultérieur et un bridge BitNet qui expose son identité
d’encodage sur `GET /health`. Lancer la commande installée
`optimike-semantic-index`. Depuis le dépôt, lancer `npm run build` puis
`node scripts/semantic-index-producer.mjs`.
Le paramètre `--enable` est obligatoire pour la production, l’amorçage et le
service. Le serveur MCP ne démarre pas le producteur.

```text
optimike-semantic-index --enable --vault <coffre> --index <index> --endpoint <origine-bitnet> --model <id-modèle> --revision <révision-modèle> --model-sha256 <sha256-poids-attendu>
```

Utiliser un dossier dédié à l’index, hors de tout coffre Obsidian, sur un système de fichiers
local. Le bridge reçoit les textes à encoder et leur provenance relative au
coffre. Utiliser un service de confiance et limiter l’accès à l’index et à ses
sauvegardes. Sous Windows, définir ces droits sur le dossier parent avant la
première génération. Prendre la révision et le SHA-256 dans la distribution du
modèle ou le verrou de déploiement. La CLI vérifie le SHA-256 déclaré par le
bridge pour les poids.
Utiliser HTTPS pour les encodeurs distants. HTTP est accepté sur les adresses
de boucle locale IPv4 et `[::1]`. `--allow-insecure-http` autorise
explicitement un encodeur distant en HTTP et transmet le texte des notes en clair.

## Corpus et encodage

La CLI parcourt le Markdown UTF-8 en lecture seule et ignore les noms commençant
par un point. Elle applique les exclusions par défaut du serveur MCP et les
motifs de `OBSIDIAN_VAULT_EXCLUDE_PATTERNS` du processus producteur, et saute les dossiers
de son `OBSIDIAN_DENIED_FOLDERS` ([dossiers fermés](denied-folders.fr.md)), en plus
des exclusions de la CLI et de Smart Connections. Répéter `--exclude-path` pour chaque chemin relatif à exclure,
fichier ou dossier, en respectant la casse et avec des barres obliques. Répéter
`--exclude-heading` pour chaque titre exact à exclure parmi les titres reconnus
par le parseur. Le producteur retire ces plages du texte des notes et écarte les
blocs qui les recouvrent. Fournir ces options à chaque lancement. Les liens
symboliques exigent une exclusion explicite. La traversée vers un autre volume
est refusée.

La règle jsbrains `SmartSource.should_embed` retient les notes dont la taille
en octets dépasse `--min-note-chars` (300 par défaut, y compris avec la valeur 0 :
pour encoder les notes courtes, passer `--min-note-chars 1`).
Chaque note retenue est encodée avec son fil d’Ariane, suivi de `:\n` et du Markdown.
Chaque bloc est encodé avec son fil d’Ariane parent et ses lignes d’origine,
bornes incluses. La CLI utilise le parseur épinglé de jsbrains et sa règle
`SmartBlock.should_embed`. Régler `--min-block-chars` sur la valeur utilisée
par Smart Connections pour le corpus (300 par défaut). Pour une configuration
Smart Connections avec des seuils de 200 pour les notes et 250 pour les blocs,
passer `--min-note-chars 200 --min-block-chars 250`. La règle écarte un
parent quand des descendants retenus atteignent les deux bornes définies par
jsbrains. Le frontmatter et les plages exclues restent hors de la recherche
par blocs. CUDA utilise `/bitnet/embed-batch` par lots de quatre au plus,
répartis entre les notes. Le CPU utilise `/bitnet/embed`. Les deux routes
reçoivent `purpose: document` et les vecteurs sont validés.

L’adaptateur générique jsbrains estime la limite à 3,7 caractères par token.
Le producteur fournit le texte exact et laisse le tokenizer BitNet appliquer
la limite annoncée dans `max_tokens` (32 768 pour le bridge actuel). Une
troncature ou un refus de taille écarte l’entrée. Le lecteur strict exige un
vecteur de note par source. Quand une note est écartée, ses blocs le sont aussi,
même s’ils tiennent dans le contexte. Le manifeste et la sortie de la CLI indiquent les
chemins ou blocs écartés et leur motif, y compris un UTF-8 invalide ou un
chemin incompatible avec le lecteur strict. Un échec de lecture arrête la
génération.

Une exécution ponctuelle recontrôle l’inventaire et les empreintes avant publication.
L’incrémental retrouve les vecteurs de la génération active à partir du texte
UTF-8 exact et du profil d’encodage. Un échec de lecture, un changement du
coffre ou un changement d’identité du bridge peut arrêter la publication. Le
coffre peut encore changer entre le dernier contrôle et le remplacement du
pointeur. Pour une vue à un instant précis, utiliser un instantané stable du
système de fichiers et lui dédier un dossier d’index.

Une note dont le chemin relatif et le SHA-256 du fichier sont ceux de la
génération active, construite sous le même `lockHash` et la même
`producerVersion` (la version du paquet, inscrite au manifeste), garde ses
parties (note, sections ou fenêtres) et ses refus de section sans être
analysée ni tokenisée à nouveau. Une génération sans ce champ ou d’une autre
version n’est pas reprise ainsi : la première exécution après une mise à jour
du producteur analyse donc toutes les notes, et ni `--rebuild` ni le bootstrap
ne reprennent une note.

Avant d’encoder, la CLI compare l’inventaire aux chemins de la génération
active. Avant de sceller la génération, elle vérifie à nouveau les chemins qui
seront réellement publiés. Elle refuse si plus de 10 % ou plus de 50 chemins
actifs seraient perdus. Les options `--max-deletion-percent` et
`--max-deletions` règlent ces seuils. Les renommages, exclusions, chemins
incompatibles et notes actives refusées pour un UTF-8 invalide ou par BitNet
entrent dans le calcul. Les notes écartées par le seuil de taille sont
signalées par `note_below_min_size` et exemptées. Utiliser `--allow-deletions`
pour une exécution après avoir vérifié que les pertes sont voulues.

## Amorçage depuis Smart Connections v3

```text
optimike-semantic-index bootstrap --enable --from-smart-env <smart-env> --vault <coffre> --index <index> --endpoint <origine-bitnet> --model <id-modèle> --revision <révision-modèle> --model-sha256 <sha256-poids-attendu>
```

Utiliser un dossier d’index sans `CURRENT`, séparé du coffre et de Smart
Environment. Les deux dossiers sources sont lus en lecture seule. Si Desktop
indexe encore, utiliser un instantané stable de Smart Environment. L’import
compare le fournisseur actif, l’identifiant du modèle, les dimensions, le
budget de tokens et l’empreinte v3. Il vérifie l’empreinte de la note courante,
la référence du vecteur et, pour une section, la clé du bloc, ses lignes
inclusives et son empreinte. Une note doit avoir la même entrée sans filtrage.
Si Smart Connections a des titres exclus, les notes sont réencodées. Une
limite prudente en octets UTF-8 réserve une marge pour la tokenisation. Toute
ligne incompatible, trop longue ou invalide passe par l’encodage normal.

L’amorçage reprend les clés et la sélection par plages de Smart Connections
4.7.2, avec la politique de sélection 2 de Smart Environment v3. Il lit les
seuils des notes et des blocs, l’activation des vecteurs de blocs, les titres
exclus, les motifs de fichiers et dossiers et les règles Git ignore
enregistrées. Les seuils explicites de la CLI priment. La génération conserve
les paramètres de sélection pour les incrémentaux suivants, y compris sur une
autre machine. Pour adopter une autre configuration Desktop, amorcer un nouveau
dossier d’index. Le rapport compte les notes dont la taille en octets est inférieure
ou égale au seuil parmi les exclusions. Si le vecteur d’une note est écarté,
ses sections sont également absentes de la génération publiée.

Pour importer une section, la règle de sa source doit indiquer la version 2,
le minimum effectif des blocs et un budget de `floor(max_tokens * 3.7)`.
`sectionsWithRuleMismatch` compte les sections sélectionnées qui ont une
référence SC et dont la règle est absente ou incompatible. Ce nombre bloque la
publication s’il est non nul. `--allow-selection-mismatch` autorise le
réencodage de ces sections par le parcours normal.

Avant d’encoder le reste, le producteur réencode un échantillon déterministe
réparti par type de vecteur et par mois UTC d’encodage selon la référence SC.
Les dates manquantes forment un groupe. Le plafond par défaut est de 100.
Utiliser un encodeur avec un cache de
documents vierge. Si le bridge déclare un résultat issu du cache, le contrôle
s’arrête. Le cosinus minimal doit atteindre 0,995 et la médiane 0,999.
L’empreinte v3 ne permet pas d’identifier les poids d’origine ni de retrouver
toutes les entrées historiques. Les titres exclus dans la configuration
actuelle n’établissent pas les règles actives lors des encodages passés.
L’empreinte de texte SC sur 32 bits utilise l’octet faible de chaque unité
UTF-16. Une égalité d’empreinte peut donc masquer un changement de texte. Le
manifeste marque les vecteurs importés avec `sc-hash32`, conserve la marque
lors d’une réutilisation et consigne le contrôle, les effectifs et comparaisons
par groupe ainsi que les nombres de vecteurs importés et encodés par type.

Ajouter `--verify-only` pour obtenir en JSON la couverture de l’import, les
lignes à encoder et l’accord sur l’échantillon. Le rapport compare aussi les
clés des sections aux références Smart Environment admissibles, y compris
hors du corpus parcouru. Utiliser `--max-samples` avec une valeur de 20 à 500
pour fixer le plafond dans les deux modes du bootstrap. La vérification seule prend le verrou du
producteur et peut créer le dossier d’index. Il n’encode pas les autres lignes
et ne publie aucune génération.
Le décompte des lignes à encoder précède les éventuels refus pour longueur.

## Mode service

Lancez `optimike-semantic-index service --enable` avec les mêmes options de coffre,
d’index, d’encodage et de sélection que pour une construction ponctuelle.
Le service observe les fichiers Markdown toutes les 15 secondes (`--poll-ms`)
et regroupe les changements (`--debounce-ms`, 5 secondes par défaut). Les
arrivées continues ne repoussent pas indéfiniment une construction. Si seul
l’horodatage d’un fichier change, le service vérifie son empreinte avant de
le compter. Un relevé sans changement ne contacte pas l’encodeur.

Le producteur vérifie l’identité du coffre et le contenu des nouvelles versions
avant de publier. Si une note change pendant le calcul, le service reprend ses
derniers vecteurs et empreintes publiés, ou l’écarte si elle n’a jamais été
publiée. Ses modifications restent en attente. Sans changement stable à
publier, `source_drift` déclenche une nouvelle tentative après le délai
d’agrégation. Un cache mémoire de 64 Mio réutilise les encodages récents à
entrée et profil identiques, jusqu’à éviction ou redémarrage. Une panne de
l’encodeur espace les tentatives jusqu’à cinq minutes. Un changement de profil
d’encodage exige `--rebuild` hors service.

Le seuil de suppression traite un même contenu réapparu sous un nouveau chemin
comme un renommage, avec une correspondance un pour un. Le chemin peut
néanmoins changer l’entrée à encoder. Au-delà du seuil, le service renvoie
`deletion_guard`. Après vérification, placez un fichier `ALLOW_DELETIONS`
à côté de `CURRENT` avec l’identifiant de la génération active suivi d’un
retour à la ligne. Le service consomme ce fichier avant d’autoriser un seul
calcul à dépasser le seuil. Si le calcul échoue, une nouvelle autorisation est
nécessaire. `--allow-deletions` reste une option ponctuelle.

Quand un calcul ferait dépasser le budget du lecteur à une génération lisible
(voir [Publication et reprise](#publication-et-reprise)), le service renvoie
`reader_budget`, conserve `CURRENT` et ne relance aucun calcul tant que
l’inventaire ne change pas ou que le service n’a pas redémarré.

`SERVICE.json` associe une observation à durée limitée à la génération publiée
et reste actualisé pendant l’encodage. Le compteur reflète les ajouts,
modifications de contenu et suppressions du dernier inventaire. Il peut être
en retard sur les écritures récentes.

Un conflit de partage du fichier de statut déclenche quelques réessais. Le
producteur continue même si le statut reste bloqué. Il isole et reconstruit le
registre des retraits s’il est corrompu et garde les trois fichiers isolés les
plus récents. Si un verrou empêche la récupération, le service suspend les
nouveaux calculs et consigne `retirements_recovery_blocked` dans le champ
`maintenanceWarning` de `SERVICE.json` jusqu’à ce qu’un nouvel essai aboutisse.
La réparation est ensuite signalée par `retirements_rebuilt` pour le reste de
l’exécution, sauf si une autre alerte de maintenance est prioritaire.

Le service conserve `CURRENT` et deux générations retirées récentes par défaut
(`--keep-generations`), avec un plafond global de quatre (`--max-generations`).
Au plafond, le producteur attend de pouvoir supprimer une génération retirée
avant le calcul suivant. Si un fichier ouvert empêche la suppression après le
délai de grâce, le service garde la génération dans le registre, signale
`generation_prune_blocked` et réessaie lors des relevés suivants. Il ne lance
aucune génération supplémentaire tant que le plafond est atteint ou dépassé.
Un index qui dépasse déjà ce plafond peut y rester tant que des fichiers
sont verrouillés. Le délai de grâce vaut 60 secondes par défaut
(`--reader-grace-seconds`).
Chaque nouvelle requête lit `CURRENT`. Seules les requêtes déjà en cours
peuvent encore avoir besoin de l’ancienne génération. Réglez le délai au-dessus
de la durée de votre lecture la plus longue. Chaque génération contient les
fichiers de vecteurs complets, y compris les vecteurs inchangés. Prévoyez
l’espace pour autant d’index complets et une copie distincte pour les lecteurs
qui ouvrent un dossier fixe.

## Publication et reprise

- `<index>/CURRENT` contient l’identifiant de la génération active et un retour
  à la ligne.
- `<index>/generations/<id>/` contient un index Smart Environment v3 immuable.
  Le manifeste `generation.json` consigne l’identité du coffre, le modèle et son
  profil, les empreintes du corpus et des entrées, les références aux vecteurs,
  les comptes et les sommes de contrôle.
  Le lecteur externe exige au moins une note. Un corpus vide bloque la
  publication et préserve le pointeur précédent s’il existe.
- Le producteur valide la génération puis renomme un pointeur temporaire situé
  à côté de `CURRENT` pour le remplacer atomiquement. Un échec préserve le pointeur précédent.
  Windows peut refuser le remplacement pendant qu’un autre processus tient le
  pointeur ouvert. Fermer ce fichier puis relancer le producteur. Le lecteur
  doit refermer le pointeur dès qu’il a copié l’identifiant.
- Avant de publier, le producteur confronte la génération scellée au budget
  mémoire du lecteur : `SMART_ENV_GENERATION_MAX_ROWS` et le tas du worker lus
  dans son propre environnement, avec les bornes et valeurs par défaut du
  lecteur (60 000 lignes), plus les limites fixes de vecteurs, de métadonnées
  et de dimensions. Donnez au producteur les mêmes valeurs qu’au lecteur. Une
  valeur ou une combinaison invalide arrête le producteur avant tout encodage.
  Quand `CURRENT` tient dans ce budget et que la nouvelle génération n’y tient
  pas, le passage échoue avec `READER_BUDGET`, indique le compte, la limite et
  la cause, et ne publie rien : `CURRENT` et sa génération restent lisibles,
  aucune note n’est tronquée ni écartée, aucune limite n’est relevée. Sans
  `CURRENT`, ou avec un `CURRENT` qui dépasse déjà le budget, il n’y a pas de
  génération lisible à préserver, et le passage publie. Un `CURRENT` conservé
  expire toujours selon `SMART_ENV_GENERATION_MAX_AGE_SECONDS`.
- Un changement de profil d’encodage exige `--rebuild`. Cette option réencode
  tous les vecteurs et maintient les contrôles d’identité et de cohérence. Pour
  indexer un autre coffre, choisir un autre dossier d’index.
- Utilisez un système de fichiers local qui gère les liens physiques et le
  verrouillage SQLite. Un seul producteur détient le verrou et renouvelle le reçu
  `.producer.lock` toutes les 10 secondes. Après un arrêt forcé, un nouveau
  processus reprend le bail expiré au bout de 30 secondes s’il peut établir
  que le PID a disparu ou correspond à un autre processus ou démarrage. Un
  propriétaire invérifiable bloque la reprise. SIGINT et SIGTERM interrompent
  l’encodage et libèrent le bail.
- Un calcul refusé retire sa génération scellée qui n’a pas été publiée.
  Après un arrêt forcé, le prochain producteur retire les fichiers de travail
  restants. Pour un élagage manuel ou un retour arrière de `CURRENT`,
  arrêtez le service et attendez la fin des lectures.

## Contrat interne de l’encodeur de requêtes

Le lecteur dérive `manifest.encoderProfile` des champs `model`, `identity`
et `chunking` du producteur après vérification de leur sceau SHA-256
`lockHash`. Chaque rôle contient son périphérique, le nom du runtime, le
backend et le SHA-256 du binaire. Les rôles CPU utilisent `runtime_sha256`
et le condensat des poids du modèle. Les rôles CUDA utilisent
`gpu_worker_sha256` et `gpu_model_sha256`. Chaque rôle contient `blasSha256`,
le condensat `openblas_dll_sha256` pour le CPU lorsqu’il est fourni et
`null` dans les autres cas. Les deux rôles incluent `flashAttention` et
`blasAttention` car ces options peuvent changer le chemin de calcul.
Une option absente vaut `null`. Le producteur scelle toujours `threads`,
`computeBatch` et `clearKvData`. La comparaison à la requête exclut ces
réglages de santé. Le client ne les envoie pas à l’encodeur et ne les
utilise ni pour choisir les entrées ni pour contrôler les vecteurs. Cela
ne démontre pas l’équivalence numérique entre différents réglages du
serveur. Les notes et sections importées
conservent leur provenance `sc-hash32`.

Pour chaque requête, appeler
`verifyExternalSemanticQueryEncoder(generation.manifest.encoderProfile, encoder)`
avant d’invoquer l’encodeur renvoyé. Configurer l’adaptateur BitNet avec
l’origine, le modèle et une révision du modèle configurée indépendamment,
identique à `--revision` côté producteur. L’adaptateur reprend la lecture
de santé et les constantes du producteur pour le tokenizer, le pooling, la
normalisation et le préfixe. Il lit `model`, `model_sha256`, `dims`,
`max_tokens`, `query_context`, `document_device`, `query_device`,
`gpu_model_sha256`, `gpu_worker_sha256`, `runtime_sha256`,
`openblas_dll_sha256`, `flash_attention`, `blas_attention`, `runtime` et
`backend` sur `GET /health`. La comparaison porte sur les champs communs
du modèle et le rôle requête. Les vecteurs de documents sont déjà enregistrés
dans la génération.

L’adaptateur ajoute le préfixe de requête une seule fois et envoie
`{ model, input }` à `POST /bitnet/embed`. Le résultat unique doit contenir
`prefix_applied: false` et `truncated: false`, un nombre de tokens positif
et inférieur ou égal au contexte de requête, et un vecteur fini de norme L2
unitaire à `1e-5` près. Le périphérique du résultat doit correspondre au
rôle requête. Comme dans la voie native CPU du producteur, un périphérique
omis signifie CPU. Si `input_sha256` est présent, il doit correspondre au
SHA-256 du texte UTF-8 préfixé exact. La vérification de santé et l’encodage
sont deux appels distincts au bridge de confiance.

Le condensat du profil de requête est le SHA-256 de `JSON.stringify` en UTF-8,
dans l’ordre du schéma, sans espaces ni retour à la ligne final. Les clés
principales suivent l’ordre `version`, `provider`, `model`, `dimensions`,
`revision`, `modelSha256`, `tokenizer`, `pooling`, `normalization`, `query`.
Dans `query`, l’ordre est `prefix`, `prefixApplications`, `context`,
`truncation`, `weightsSha256`, `runtime`. Dans `runtime`, l’ordre est
`runtime`, `backend`, `device`, `binarySha256`, `blasSha256`, `flashAttention`,
`blasAttention`. Inclure les clés de valeur `null`. Les chaînes suivent
l’échappement de `JSON.stringify`. Si le bridge fournit `profile_sha256`,
ce condensat facultatif doit suivre cette représentation, y compris pour
les clés imbriquées. Un écart donne `query_encoder_profile_mismatch`.

Les HTTP 429 et 503, délais dépassés et erreurs d’E/S passagères donnent
`query_encoder_unavailable` avec `retryable: true`. Les profils inconnus
ou différents, les réponses mal formées, les vecteurs invalides et la
troncature donnent des refus non réessayables. Les refus utilisent les mêmes
champs `reasonCode` et `retryable` que l’acquisition des générations.

Quand la recherche hybride headless lit une génération scellée, elle applique
ce contrôle avant d’encoder chaque requête. Un profil BitNet est vérifié
auprès de `OLLAMA_BASE_URL` (`GET /health`, `POST /bitnet/embed`). Un profil
Transformers local est vérifié auprès de `TRANSFORMERS_MODEL_DIR`. Un refus
garde les résultats lexicaux et indique `semanticStatus: "unavailable"` avec
le code de refus. Une génération sans `lockHash` garde l’encodeur de requêtes
configuré.

## Encodeur Transformers local

`--backend transformers` remplace `--endpoint` par `--model-dir DIR`. Le
producteur encode dans son propre processus avec le paquet facultatif
`@huggingface/transformers` et ne télécharge aucun fichier. Seuls les modèles
scellés sont acceptés. Le premier est `Xenova/multilingual-e5-small` en
révision `761b726dd34fb83930e26aab4e9ac3899aa1fa78`, `dtype` `q8`,
384 dimensions, 512 jetons, regroupement par moyenne, normalisation L2,
préfixe de requête `query: ` et aucun préfixe de document. Placer ses fichiers
sous `DIR/Xenova/multilingual-e5-small/` (`config.json`, `tokenizer.json`,
`tokenizer_config.json`, `special_tokens_map.json` et
`onnx/model_quantized.onnx`). Passer
`--model-sha256 f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193`.
Les poids et `tokenizer.json` sont hachés avant le chargement. Un autre
fichier est refusé. La génération inscrit `provider_key: "transformers"`, les
deux condensats, le `dtype`, les préfixes et le condensat du runtime CPU
`cpuRuntimeSha256`. Ce condensat couvre, par nom et contenu, chaque fichier du
répertoire du binding `onnxruntime-node` : le binding, la bibliothèque ONNX
Runtime et les DLL livrées à côté sous Windows. Il exclut les bibliothèques
partagées des fournisseurs GPU (`libonnxruntime_providers_*`). Le chemin CPU ne
les charge jamais, et le `postinstall` du paquet les ajoute sous Linux x64, sauf
si l’installation l’évite. Une génération scellée par une version antérieure de
ce producteur, dont le condensat couvrait le binding seul ou incluait ces
bibliothèques, est refusée avec `query_encoder_profile_mismatch`. La
reconstruire avec `--rebuild`. Une entrée de plus de 512 jetons est écartée comme
`document_too_long` avant l’inférence. Une note de plus de 512 jetons est
écartée avec ses sections, sauf avec `--long-note-windows` (voir plus bas).

L’encodeur scellé demande toujours `device: "cpu"` à `pipeline()`. Le condensat
du runtime CPU ne couvre que la bibliothèque CPU d’ONNX Runtime, et le
`config.json` du modèle n’est pas haché : un périphérique qui y serait nommé
n’est jamais honoré.

Transformers.js 4.3.1 lève `RangeError` en découpant une entrée longue, ce qui
ferait échouer toute la génération. Une entrée de plus de 32 768 unités UTF-16
(sa longueur de chaîne JavaScript : le contexte de 512 jetons fois 64) est donc
refusée comme `document_too_long` sans appeler le tokenizer. Une entrée plus
courte est comptée par un appel direct, comme avant. Si cet appel lève
`RangeError`, ce que des caractères étendus par le normaliseur peuvent provoquer
bien sous la limite (environ 24 000 `㌚`, par exemple), l’entrée est refusée de
la même façon ; toute autre erreur du tokenizer arrête le calcul. Rien n’est
tronqué en silence, et chaque refus figure dans `skipped`. La limite compte des
unités, pas des jetons : une entrée qui la dépasse est refusée même si elle
tiendrait dans 512 jetons. Sans `--long-note-windows`, les versions antérieures
de ce producteur encodaient une telle entrée et scellaient le même `lockHash`.
Une génération qu’elles ont construite, reprise sans `--rebuild`, garde donc
ces notes, et seul `--rebuild` leur applique la limite. Les versions
antérieures s’arrêtaient aussi sur `RangeError` devant une note géante (deux
millions de caractères, par exemple) ; le producteur refuse désormais cette
note et publie les autres.

### Notes longues : `--long-note-windows`

Désactivée par défaut, et acceptée seulement avec `--backend transformers` et
sans `--exclude-heading`. Une note de plus de 512 jetons est alors découpée en
fenêtres de lignes consécutives qui tiennent chacune dans le contexte, fil
d’Ariane compris. Les fenêtres commencent à la ligne 1, frontmatter compris :
elles couvrent ce que couvre l’entrée d’une note plus courte, et gardent les
numéros de lignes du fichier. Elles deviennent les
sections de la note (`#{w1}`, `#{w2}`, etc.) et la ligne de la note est leur
moyenne, normalisée L2. Une ligne seule qui dépasse le contexte, comme un long
paragraphe écrit sur une ligne, est découpée en fenêtres consécutives de cette
seule ligne : chaque coupe tombe à la dernière fin de phrase, sinon au dernier
espace, dans la seconde moitié de la place restante, sinon entre deux
caractères (jamais au milieu d’une paire de substitution ; quand c’est
évitable, ni devant un signe combinant, un sélecteur de variante ou une teinte
de peau, ni à côté d’un liant sans chasse). Chacune de ces
fenêtres a pour plage la ligne (`lines: [n, n]`) et porte le hash de lecture de
la ligne entière, que le lecteur vérifie ; son entrée est un fragment, et les
fragments reconstituent exactement la ligne. Quand les coupes en fin de phrase
demanderaient plus de 16 fenêtres, la ligne est découpée de nouveau en coupant
le plus tard possible, entre deux caractères comme ci-dessus. Une ligne qu’un
seul caractère ne peut tenir, qui demanderait encore plus de 16 fenêtres
(environ 8 000 jetons : une très longue transcription sur une ligne, une image
intégrée, un bloc minifié), ou dont un fragment ne contiendrait que des blancs,
est toujours signalée dans `skipped` avec sa plage, et toute la note est
refusée comme `document_too_long`, sans ligne de section. Les lignes découpées
d’une même note ajoutent au plus 64 fenêtres : au-delà, la note est refusée de
la même façon, chaque ligne qui dépasse le contexte signalée, comme avant le
découpage, pour qu’une note faite de nombreuses longues lignes ne multiplie
pas ses lignes de vecteurs. `--min-block-chars` ne s’applique pas aux
fenêtres, qui remplacent les blocs de la note : la dernière fenêtre d’une
ligne peut être courte. Une note sans ligne qui dépasse le contexte garde les mêmes fenêtres,
clés et lignes de vecteurs qu’avant le découpage : le `lockHash` ne change donc
pas, une génération fenêtrée existante est reprise, et le passage suivant sans
`--rebuild` n’encode que les notes refusées auparavant pour une ligne (un
passage du service ne démarre qu’une fois une note modifiée). Ces fenêtres
ajoutent des lignes de vecteurs : un passage qui ferait dépasser à une
génération admise par le lecteur sa limite de lignes est refusé avant que
`CURRENT` ne bouge (voir [Publication et reprise](#publication-et-reprise)).
L’option entre
dans le `lockHash` dans les deux sens : une
génération construite sans elle n’est pas reprise avec elle, ni l’inverse, et
`--rebuild` est exigé. Reconstruite sans l’option, une génération refuse de
nouveau les notes fenêtrées, qui comptent alors dans les limites de suppression.
Sans l’option, un calcul ne diffère des précédents que par les refus décrits
plus haut : entrées de plus de 32 768 unités, et entrées dont le découpage lève
`RangeError`. Le lecteur admet une génération fenêtrée sans changement. Les
fenêtres augmentent la couverture d’un corpus de notes longues, mais le minimum
d’admission (90 % par défaut) s’applique encore aux notes qui restent refusées.

Pour la recherche hybride headless, régler `TRANSFORMERS_MODEL_DIR` sur le
même dossier. Le worker de recherche charge le modèle à la première requête et
s’arrête à l’inactivité. Il recharge aussi le modèle à la première requête qui
suit chaque nouvelle génération : un worker neuf lit la génération à froid, puis
charge de nouveau le modèle. Sur un banc d’essai, le retour du classement
sémantique a pris jusqu’à environ 2,7 secondes de plus (20 000 lignes) ; pendant
ce temps, la recherche renvoie des résultats lexicaux, comme pendant tout
chargement d’index. Le chemin du modèle intégré de Smart Connections ne
change pas. `smart_semantic_search` lit toujours seulement `SMART_ENV_DIR`.

`scripts/lab-semantic-transformers.mjs --model-dir DIR --work DOSSIER_VIDE
[--mutant-dir DIR]` joue un scénario de laboratoire local sur un coffre
synthétique : un processus séparé modifie une note, la recherche la signale
périmée jusqu’à un passage `oneshot` du producteur, puis une requête purement
sémantique la classe première. Il vérifie aussi une génération expirée, un
modèle mutant de même dimension, l’absence d’écriture pendant les lectures et
une requête trop longue. Il exige les fichiers du modèle et ne fait pas partie
de la CI.

## Lecteur de génération autonome

Le code qui appelle `resolveExternalSemanticGeneration` peut activer le lecteur
en donnant à `SMART_ENV_GENERATION_POINTER` le chemin absolu de `CURRENT` et à
`SMART_ENV_QUERY_FINGERPRINT` l’empreinte attendue du profil de requête.
Donner à `OBSIDIAN_VAULT` le chemin absolu du coffre source du producteur.
Le lecteur compare le chemin canonique et l’identité du coffre sur le disque
à l’empreinte inscrite dans le manifeste.

Le manifeste doit contenir une date de construction, une identité de coffre
et une couverture valides. `SMART_ENV_GENERATION_MAX_AGE_SECONDS` fixe l’âge
maximum en secondes (entier positif, `86400` par défaut). Une date future
est refusée. `SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT` fixe la part
minimale des notes candidates indexées (strictement supérieure à 0 et au plus
égale à 100, `90` par défaut). Les notes que l’encodage ou le seuil de
taille écarte après les exclusions d’inventaire comptent parmi les candidates.
Le lecteur vérifie que les compteurs de couverture correspondent aux vecteurs.
`SMART_ENV_GENERATION_MAX_ROWS` plafonne les lignes de vecteurs admises
(`60000` par défaut) ; ses bornes et le réglage de tas du worker qui
l’accompagne sont décrits dans le [profil serveur headless](headless-server-profile.fr.md).
Le service peut conserver la génération existante tant que l’inventaire est
identique, même si elle expire. Une construction explicite renouvelle sa date
de publication.
Sans le réglage du pointeur, le lecteur renvoie une génération absente sans
lire de fichier. Il ouvre la génération identifiée, vérifie le manifeste, le
registre et les sommes de contrôle, puis renvoie les vecteurs validés.
Le serveur MCP conserve sa configuration de recherche et n’appelle pas ce
lecteur.

L’API interne `withSnapshot` garde la génération épinglée dans le worker
jusqu’à la fin du callback et renvoie `{ result, checkedAt, ageSeconds }`.
L’horodatage est en UTC au format ISO 8601 et l’âge est calculé au moment de
la réponse, après le callback. Par défaut, l’âge est informatif. L’appelant
peut passer `{ requireFresh: true }` pour appliquer la limite configurée à
la réponse. Une date future ou une couverture insuffisante provoque toujours
un refus. Le résolveur existant applique la limite à l’observation de la
génération.

L’acquisition exige les condensats et les marqueurs d’inventaire du format
version 1 et vérifie que la norme L2 de chaque vecteur de note et de section
vaut 1 à `1e-5` près. Le producteur écrit `stats.imported` lors d’un
bootstrap. Les erreurs d’E/S passagères et les délais dépassés donnent
`semantic_publication_unavailable` avec `retryable: true`. Un défaut
d’intégrité donne `semantic_publication_invalid` avec `retryable: false`.
