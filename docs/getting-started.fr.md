# Première installation

Version anglaise : [getting-started.md](getting-started.md)

De rien à une première note vérifiée, avec Obsidian ouvert sur le même
ordinateur. Commencez par un petit coffre de test, neuf. Une copie de votre
coffre garde ses extensions, sa clé API et son port : si les deux sont ouverts,
le serveur peut atteindre le mauvais.

Il faut [Node.js](https://nodejs.org) 22.13 ou plus récent, Git et Obsidian
Desktop. Les commandes ci-dessous marchent dans PowerShell et dans un terminal
macOS ou Linux.

## Le plus court : une phrase pour votre IA

Dans Claude Code ou Codex, collez :

```text
Installe-moi Optimike Obsidian MCP : lance « npx -y optimike-obsidian-mcp@latest guide » et suis les instructions affichées. Si npx manque, aide-moi d’abord à installer Node.js LTS depuis https://nodejs.org.
```

Il faut [Node.js](https://nodejs.org) 22.13 ou plus récent et Obsidian Desktop.
L’installateur de Node.js demande votre mot de passe administrateur sur Mac, et l’accord
d’un administrateur sous Windows ; la suite n’en demande pas. Claude Desktop seul ne peut
pas exécuter la phrase : collez-la dans Claude Code ou Codex, et Claude Desktop sera
relié aussi.

Votre IA demande quel coffre relier (ou crée un coffre d’essai) et si vous voulez qu’elle
y écrive. Il vous reste au plus trois gestes :

1. Dans Obsidian, choisir **Faire confiance à l’auteur et activer les modules** s’il le
   demande. Cela démarre tous les modules communautaires déjà listés dans ce coffre, pas
   seulement ceux qui viennent d’être installés.
2. Si vous voulez l’écriture, choisir **Autoriser** dans la fenêtre « Laisser votre IA
   écrire dans ce coffre ? ». La fermer, ou choisir **Garder la lecture seule**, laisse
   l’IA en lecture seule. La question est posée même si les réglages d’écriture du coffre
   sont déjà activés, par exemple dans un coffre copié ou synchronisé.
3. Redémarrer votre application d’IA à la fin.

| Vous voulez                        | Commande                                                   |
| ---------------------------------- | ---------------------------------------------------------- |
| Voir chaque changement avant       | `npx -y optimike-obsidian-mcp@latest setup --dry-run`      |
| Mettre à jour serveur et extensions | `npx -y optimike-obsidian-mcp@latest update`              |
| Revenir à la version précédente    | `npx -y optimike-obsidian-mcp@latest rollback`             |
| Demander, ou interdire, l’écriture | `npx -y optimike-obsidian-mcp@latest setup --writes on` (ou `off`) |
| Fermer un dossier à l’IA           | `npx -y optimike-obsidian-mcp@latest setup --denied-folders "Journal"` |
| Le rouvrir                         | `npx -y optimike-obsidian-mcp@latest setup --reopen-folders "Journal"` |
| Retirer ce qui a été installé      | `npx -y optimike-obsidian-mcp@latest uninstall`            |

Bon à savoir :

- Les fichiers de réglages de Claude et de Codex sont sauvegardés, et seule
  l’entrée de ce serveur change. La clé API reste dans les réglages d’Obsidian :
  elle n’est jamais affichée ni copiée.
- Un seul coffre est relié à la fois. Relancer `setup` ne casse jamais une
  installation : la commande la poursuit ou la répare.
- Une mise à jour recharge une fois la fenêtre d’Obsidian. Une session d’IA déjà
  ouverte marque une courte pause, puis continue avec le nouveau serveur ;
  redémarrez-la pour voir les nouveaux outils.
- Écrire veut dire créer et modifier des notes. Seul votre clic dans
  Obsidian l’autorise. Déplacer garde son propre réglage, coupé au départ, dans ceux
  d’Optimike Atomic Write Bridge. Cette installation ne supprime pas vos notes. Annuler une
  création met à la corbeille la note que l’IA vient de créer, si **Autoriser les suppressions
  gouvernées de notes** est activé.
  [Ce que cela protège, et ce que cela ne protège pas](../SECURITY.fr.md#installateur-et-autorisation-décrire).
- Nommez les dossiers à fermer : les outils de ce serveur n’en montrent pas les notes à l’IA
  et n’y écrivent pas. Elle peut encore vérifier un titre ou un lien qu’elle devine, ou lire
  ces notes par un autre accès à votre disque. Répétez `--denied-folders` pour chaque dossier.
  Fermer est immédiat ; seul votre clic dans Obsidian rouvre un dossier. Les mises à jour les
  gardent fermés. Pendant ce temps, les Bases ne s’interrogent pas, et la recherche est un peu
  plus lente (environ 1 s au lieu de 0,7 s sur 10 000 notes d’essai).
  [En savoir plus sur les dossiers fermés](denied-folders.fr.md).
- Avec plusieurs coffres, donnez le chemin complet du coffre plutôt que son numéro.
- Avec nvm ou un autre gestionnaire de versions de Node.js, relancez `setup` avant de
  supprimer la version utilisée aujourd’hui : les applications d’IA démarrent le serveur
  avec elle.
- Une installation faite à la main, comme ci-dessous, n’est pas remplacée en
  silence : la commande s’arrête et demande. Le remplacement garde les réglages des plugins
  dans Obsidian et les dossiers qu’elle ferme, et commence en lecture seule. La commande nomme
  un serveur posé à la main qu’elle laisse en place, par exemple dans le `.mcp.json` d’un
  projet : celui-là garde ses propres droits.

La suite de cette page décrit la même installation à la main, depuis les sources.

## 1. Laisser le serveur parler à Obsidian

1. Dans Obsidian, installez et activez l’extension communautaire
   **[Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api)**
   (affichée « Local REST API with MCP »).
2. Dans ses réglages, activez **Enable non-encrypted (HTTP) server**. Il est
   coupé par défaut, et la configuration plus bas utilise son adresse,
   `http://127.0.0.1:27123`. Gardez cette adresse : elle ne répond que sur votre
   propre ordinateur.
3. Copiez la **clé API** affichée dans les mêmes réglages.

## 2. Installer le serveur

Ouvrez la [dernière version publiée](https://github.com/optimikelabs/optimike-obsidian-mcp/releases/latest).
Notez son numéro et téléchargez `optimike-bridge-bundle-v<version>.zip` depuis la
même page : l’étape 3 en a besoin.

Remplacez `v4.2.0` par ce numéro :

```bash
git clone --branch v4.2.0 https://github.com/optimikelabs/optimike-obsidian-mcp.git
cd optimike-obsidian-mcp
npm install
npm run build
git rev-parse HEAD
```

La dernière commande affiche 40 caractères : le commit de la version. Gardez-les
pour l’étape 3.

## 3. Installer les extensions Obsidian de la même version

Lire et chercher dans les notes marche sans cette étape, mais sans le Bridge
Atomic Write une recherche s’arrête à 1 000 notes candidates et signale un
résultat partiel. Les Bases, les écritures vérifiées et les tâches Operon ont
besoin des extensions livrées avec la version, appelées Bridges.

1. Décompressez le zip hors de votre coffre, et ouvrez un terminal dans le
   dossier qui contient `install-bridge-bundle.mjs`.
2. Fermez complètement Obsidian, puis lancez cette commande avec le chemin de
   votre coffre et les 40 caractères de l’étape 2 :

   ```bash
   node install-bridge-bundle.mjs install --vault "/chemin/vers/coffre" --bundle . --expected-commit "REMPLACER_PAR_LES_40_CARACTERES" --confirm-obsidian-closed
   ```

3. Ouvrez Obsidian. Dans **Paramètres → Modules complémentaires**, activez ceux
   dont vous avez besoin : **Optimike Atomic Write Bridge** pour les recherches
   complètes et les écritures vérifiées, **Bases Bridge (REST)** pour les Bases,
   le Bridge Operon seulement si vous utilisez Operon. L’installateur copie les
   trois ; ceux que vous laissez désactivés ne font rien.

L’installateur contrôle chaque fichier et garde une sauvegarde. Empreintes,
mises à jour et retour arrière : [Paquet de Bridges](bridge-packaging.fr.md).

## 4. Choisir ce qu’un agent peut écrire

Les écritures vérifiées sur les notes restent coupées tant que vous ne les
activez pas dans les réglages d’**Optimike Atomic Write Bridge** :

| Réglage                                        | Ce qu’il permet                                                                                                                                                              |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Autoriser les écritures atomiques              | Modifier le texte et les propriétés d’une note existante                                                                                                                     |
| Autoriser la création exclusive de notes       | Créer une note, jamais par-dessus une autre                                                                                                                                  |
| Autoriser les déplacements natifs gouvernés    | Déplacer ou renommer une note par Obsidian. Activez **Mettre à jour les liens internes automatiquement** dans Obsidian (Fichiers et liens) ; sinon une note liée est refusée |
| Autoriser les suppressions gouvernées de notes | Envoyer une note à la corbeille                                                                                                                                              |

Activez les deux premiers pour commencer.

**Pour interdire toute écriture**, réglez `MCP_WRITE_MODE` sur `readonly` à
l’étape suivante. C’est ce réglage qui verrouille : les interrupteurs ci-dessus ne
couvrent que les écritures vérifiées, et d’autres
[profils](tool-surface-profiles.fr.md) contiennent des outils d’écriture qui ne
passent pas par eux.

## 5. Brancher votre IA

Remplacez les deux chemins et la clé.

**Claude Desktop** : Paramètres → Développeur → Modifier la configuration, puis
redémarrez Claude.

```json
{
  "mcpServers": {
    "optimike-obsidian": {
      "command": "node",
      "args": ["/chemin/vers/optimike-obsidian-mcp/dist/stdio-proxy.js"],
      "env": {
        "OBSIDIAN_VAULT": "/chemin/vers/coffre",
        "OBSIDIAN_RUNTIME_MODE": "live",
        "OBSIDIAN_BASE_URL": "http://127.0.0.1:27123",
        "OBSIDIAN_API_KEY": "<cle-local-rest-api>",
        "MCP_WRITE_MODE": "full"
      }
    }
  }
}
```

Sous Windows, écrivez les chemins avec des barres obliques : `C:/chemin/vers/coffre`.

**Claude Code** : mettez le même bloc dans un fichier `.mcp.json`, dans le
dossier où vous lancez Claude. Ne publiez pas ce fichier : il contient votre clé.

**Codex** : ajoutez le bloc du [README](../README.fr.md#démarrage-rapide) à
`~/.codex/config.toml`.

**ChatGPT, et Claude sur le web ou au téléphone** : ils ne peuvent pas lancer un
programme sur votre ordinateur. Si vous le pouvez, terminez d’abord l’étape 6
avec un client local, puis suivez
[Utiliser son coffre depuis ChatGPT et Claude](connect-from-anywhere.fr.md).

**Pour changer ce bloc plus tard**, par exemple passer de `full` à `readonly` : le
serveur continue de tourner avec ses anciens réglages après la fermeture de votre
application d’IA. Enregistrez le bloc, arrêtez le serveur, puis relancez
l’application.

Regardez d’abord quel programme utilise le port. Remplacez `3010` si vous avez mis un
autre `MCP_HTTP_PORT` dans le bloc. Dans PowerShell :

```powershell
$port = 3010
$server = Get-CimInstance Win32_Process -Filter "ProcessId = $((Get-NetTCPConnection -LocalPort $port -State Listen).OwningProcess)"
$server | Format-List ProcessId, CommandLine
```

Sous macOS et Linux :

```bash
pid="$(lsof -ti tcp:3010 -sTCP:LISTEN)"
ps -o pid=,args= -p "$pid"
```

La commande doit contenir le chemin complet de **votre** dossier
`optimike-obsidian-mcp`, puis `dist/index.js` (ou `dist\index.js`). **Sinon, ou en cas
de doute, ne l’arrêtez pas** : vérifiez le numéro de port, ou redémarrez plutôt
l’ordinateur. Une erreur veut dire qu’aucun serveur ne tourne. Ensuite, dans la même
fenêtre, arrêtez le programme que vous venez de voir. Dans PowerShell :

```powershell
Stop-Process -Id $server.ProcessId
```

Sous macOS et Linux :

```bash
kill "$pid"
```

Redémarrer l’ordinateur a le même effet.

Le profil par défaut, `standard`, montre 39 outils. Pour modifier des Canvas ou
des formules de Bases, ou gérer des tâches Operon, choisissez un autre
[profil](tool-surface-profiles.fr.md).

## 6. Vérifier que tout marche

Gardez Obsidian ouvert sur le coffre et demandez à votre IA, dans cet ordre :

1. « Appelle `obsidian_runtime_status` et donne-moi `writePolicy.mode`. » Le mode
   doit être celui que vous avez choisi, `full` ou `readonly`. `local-rest` et
   `vault-read` doivent être `ready`. Si vous avez activé les écritures, `governed-note-write` et
   `governed-note-create` doivent l’être aussi. Ce que vous n’avez pas installé
   ou activé est annoncé `unavailable` ou `blocked`, c’est normal.
2. « Liste les notes à la racine de mon coffre. » Vous devez les reconnaître.
   En `readonly`, arrêtez-vous ici : tout marche.
3. « Crée la note `MCP test.md` qui dit bonjour, avec
   `obsidian_note_create_plan`, puis `apply`. Appelle ensuite `status`, pas avant
   l’heure de `checkAfter` s’il y en a une, et trois fois au plus. Arrête-toi dès que
   la réponse dit `committed` et `verified`. Si elle signale un conflit ou reste
   incertaine, dis-le-moi et arrête-toi. Ne crée jamais la note une seconde fois. »
   Les deux mots comptent : `committed` seul veut dire que le dernier contrôle n’est
   pas fini. Si le résultat reste incertain, regardez la note dans Obsidian.

| Si vous voyez                                                    | Regardez                                                                                                                                                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| L’IA ne montre pas le serveur, ou dit que `node` est introuvable | Une application de bureau ne voit pas toujours les réglages de votre terminal. Lancez `node -p "process.execPath"` et mettez le chemin complet affiché dans `command`, avec des barres obliques sous Windows |
| `local-rest` n’est pas prêt                                      | Obsidian est ouvert sur ce coffre, le serveur HTTP de l’étape 1 est actif, l’adresse et la clé sont les bonnes                                                                                               |
| Votre IA liste les notes d’un autre coffre                       | Deux coffres utilisent le même port. Fermez l’autre, ou changez son port dans Local REST API                                                                                                                 |
| La lecture marche mais les écritures sont refusées               | Le Bridge est activé (étape 3), le réglage aussi (étape 4), et `MCP_WRITE_MODE` n’est pas `readonly`. Déplacer et supprimer demandent `full`. Le refus nomme le réglage coupé et son emplacement                                                                 |
| L’installateur refuse le commit                                  | Le zip et le serveur viennent de la même version (étapes 2 et 3)                                                                                                                                             |
| Autre chose                                                      | [Diagnostic des capacités](capability-doctor.fr.md)                                                                                                                                                          |

## Ensuite

- [Utiliser son coffre depuis ChatGPT et Claude, loin de cet ordinateur](connect-from-anywhere.fr.md)
- [Ce qu’un agent peut faire, par profil](tool-surface-profiles.fr.md)
- [Donner les règles de votre coffre à tous les agents](vault-instructions.fr.md)
- [Recherche sémantique](../README_EMBEDDERS.md)
- [Faire tourner et entretenir le serveur](../OPERATIONS.fr.md)
