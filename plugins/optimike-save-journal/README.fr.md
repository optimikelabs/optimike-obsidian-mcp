# Optimike Save Journal

[English](README.md) · [Analyse mobile](MOBILE.md#français)

Ce prototype facultatif pour Obsidian Desktop conserve des versions récupérables des notes Markdown hors du coffre. Chaque reçu désigne les octets exacts par SHA-256. Le lecteur liste les reçus, restitue les octets et exporte le journal d’un appareil pour le juge ou le réconciliateur.

## Installation dans un coffre de test

1. Copier `manifest.json`, `main.js`, `capture.cjs`, `paths.cjs`, `store.cjs` et `worker.cjs` dans `.obsidian/plugins/optimike-save-journal/` du coffre de test. Activer **Optimike Save Journal** dans les extensions communautaires. Le prototype fonctionne sans compilation ni installation de dépendances.
2. Vérifier la barre d’état. **Active** indique que la capture à l’écriture est activée. **Events only** indique qu’un écrasement rapide peut échapper à la capture. **Capture gap** signale une capture impossible ou incomplète. Obsidian peut continuer à enregistrer même si le journal échoue. Recharger l’extension après correction du stockage ou redémarrer Obsidian après une mise à jour des fichiers de l’extension.

Les essais Windows couvrent Obsidian Desktop 1.14.5 et 1.15.1. L’installeur doit embarquer Node.js 22.13 ou ultérieur avec `node:sqlite`. L’extension démarre un thread dans le processus Electron principal d’Obsidian. Elle fonctionne sans Node installé sur le système. Si les fonctions d’interception manquent, une alerte signale le passage aux événements du coffre. Si le thread ne démarre pas, l’extension signale une interruption de capture. L’extension laisse intacts les fichiers de notes, les réglages Sync et le serveur MCP. Obsidian gère l’installation et l’activation.

## Capture et rétention

- L’adaptateur testé fournit le texte UTF-8 ou les octets exacts. L’interception les transmet au journal dès la fin de l’écriture native, avant la notification du coffre. Le thread embarqué calcule les empreintes et valide durablement les transactions hors du fil de l’interface. L’origine `editor-save` exige une transmission vérifiée de l’enregistrement de la vue Markdown à l’écriture de l’adaptateur, via Vault modify. Toute autre origine vaut `external`, y compris les événements de repli et les écritures directes d’une extension ou de l’API.
- Les événements du coffre servent de repli pour les créations, modifications, renommages et suppressions. La lecture binaire démarre dès l’événement. Une écriture directe peut écraser des octets avant la lecture ou regrouper plusieurs versions entre deux notifications. Si le fichier change pendant sa lecture ou si la file de capture sature, l’extension affiche une alerte. Une version qui échappe à l’adaptateur et ne produit aucun événement observable reste invisible. Une fermeture brutale avant la transaction peut aussi faire perdre une capture en attente.
- Les renommages indiquent `fromPath`. Une suppression pointe vers les octets lus avant la suppression native ou vers les derniers octets conservés pour ce chemin. Si aucun n’est disponible, une entrée de suppression durable porte `sha256: null` et `size: null`. Elle signale le manque sans reconnaître de contenu récupérable.
- Le stockage est dans `%LOCALAPPDATA%/optimike-save-journal` sous Windows, `~/Library/Application Support/optimike-save-journal` sous macOS ou sous `XDG_DATA_HOME` (`~/.local/share` par défaut) sous Linux. Il refuse le coffre actif, les racines synchronisées identifiées (variables OneDrive, chemins des comptes Dropbox et dossiers cloud usuels), les chemins liés, les fichiers de transaction liés et les chemins UNC. Les tâches de synchronisation personnalisées nécessitent une vérification manuelle. Garder la racine sur un disque local hors de toute configuration Sync.
- `actorId` identifie l’auteur d’une sauvegarde `editor-save`. Par défaut, c’est un identifiant local stable, distinct de `deviceId`. Pour le choisir, renseigner `actorId` dans le fichier local `settings.json`, puis recharger l’extension. Les anciennes entrées et les écritures externes sans auteur connu portent `unknown`.
- `device.sqlite` conserve l’identifiant stable et le compteur de l’appareil. Un refus ou un arrêt peut laisser des trous dans la séquence. Chaque coffre a son `<vaultId>/journal.sqlite` avec les entrées et les octets immuables. Ce prototype dérive `vaultId` du chemin local canonique. Le juge doit faire la correspondance explicite entre coffres client et serveur. Déplacer le coffre change cet identifiant.
- Par défaut, la base est limitée à 512 Mio par coffre et les entrées sont retenues 30 jours. Pour régler ces valeurs, créer `settings.json` dans la racine de stockage avec `{"retentionDays":30,"maxBytes":536870912}`, puis redémarrer l’extension. La purge tourne au démarrage puis toutes les heures. Un reçu récent protège son contenu et les octets précédents qu’il référence s’ils sont encore présents. Une baisse du plafond préserve les reçus encore dans la période de rétention. Les pages de la base incluent métadonnées et index. Les fichiers temporaires de transaction et la petite base de l’appareil s’ajoutent au plafond. Si la base est pleine, le journal refuse les nouveaux reçus et affiche l’incident.
- Si le thread s’arrête ou met plus de 15 secondes à démarrer ou à confirmer une capture, l’extension affiche une alerte et tente jusqu’à cinq redémarrages à intervalles croissants. Elle garde les captures en mémoire, y compris les sauvegardes pendant l’interruption, et les rejoue dans l’ordre. Si la transaction a déjà été validée, elle restitue le reçu d’origine. Si la file sature, si les tentatives sont épuisées ou si l’extension s’arrête entre deux tentatives, l’alerte compte les captures sans confirmation qu’elle a dû abandonner et indique leurs chemins. L’infobulle conserve le dernier incident et la période d’interruption après la reprise.
- SQLite valide l’entrée et ses octets dans la même transaction, avec `synchronous=EXTRA` et `fullfsync` lorsque le système le permet. Pendant la rétention, la récupération dépend du bon fonctionnement du disque local. Le contenu reste en clair sur ce disque. L’extension ne le transmet à aucun service. La file de capture est bornée à 256 entrées et 64 Mio de données en attente. L’envoi des octets au thread passe encore par une copie synchrone dans Electron. Une sauvegarde de plusieurs Mio peut brièvement bloquer l’interface.

Le prototype fournit des preuves de sauvegarde et signale les échecs de capture observés. Le juge ou le réconciliateur compare ensuite le contenu reconnu à la tête actuelle de la note pour établir une disparition.

## Lecture et tests

```sh
node reader.cjs list <dossier-journal> [chemin] [depuis-UTC] [avant-UTC]
node reader.cjs get <dossier-journal> <sha256>
node reader.cjs export <dossier-journal> <deviceId>
node --test test/journal.test.cjs
node test/desktop.mjs "<chemin-de-Obsidian.exe>" 1.14.5
node test/desktop.mjs "<chemin-de-Obsidian.exe>" 1.15.1 "<chemin-de-obsidian-1.15.1.asar>"
```

Le lecteur autonome et les commandes de test utilisent Node.js 22.13 ou ultérieur installé sur le système.

`list` émet les entrées en JSONL selon le format client, dans l’ordre des séquences. Le début de période est inclus et la fin est exclue. Passer un argument vide pour omettre le chemin lors d’un filtre par date. `get` écrit les octets bruts sur stdout, vérifie leur SHA-256 et signale une empreinte absente par un code d’erreur. L’export renvoie un instantané en lecture seule sous forme de lignes `{type:"entry",entry}` et `{type:"blob",sha256,base64}`. Le module `reader.cjs` expose `openReader(directory)`, puis `entries(filters)`, `restore(sha256)`, `exportDevice(deviceId)` et `close()`.

Le test Desktop Windows démarre un nouveau profil, un port de débogage local et un coffre synthétique. Il mesure le délai de la fin de l’écriture native au reçu durable et compare cinq paires de mesures de saisie et de sauvegarde avec et sans l’extension dans la même session. Avant la saisie, CDP vérifie le coffre isolé, le profil, le dossier de données et la version réellement chargée. Le test retire Node système du PATH d’Obsidian. Il remplace la note avant la notification du coffre, alors que le journal est verrouillé. Il vérifie la récupération exacte des octets tapés et la capture du remplacement externe. Il rejoue ensuite le cas avec les seuls événements du coffre et constate que la version écrasée manque. Le test isole l’ordre des opérations et simule le remplacement effectué par Sync.
