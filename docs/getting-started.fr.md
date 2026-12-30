# Première installation

Version anglaise : [getting-started.md](getting-started.md)

De rien à une première note vérifiée, avec Obsidian ouvert sur le même
ordinateur. Faites d’abord l’essai sur une copie de votre coffre ou sur un petit
coffre de test.

Il faut [Node.js](https://nodejs.org) 22.13 ou plus récent, Git et Obsidian
Desktop. Les commandes ci-dessous marchent dans PowerShell et dans un terminal
macOS ou Linux.

## 1. Laisser le serveur parler à Obsidian

1. Dans Obsidian, installez et activez l’extension communautaire
   **[Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api)**
   (affichée « Local REST API with MCP »).
2. Dans ses réglages, activez **Enable non-encrypted (HTTP) server**. Il est
   coupé par défaut, et la configuration plus bas utilise son adresse,
   `http://127.0.0.1:27123`. Il ne répond que sur votre propre ordinateur.
3. Copiez la **clé API** affichée dans les mêmes réglages.

## 2. Installer le serveur

```bash
git clone https://github.com/optimikelabs/optimike-obsidian-mcp.git
cd optimike-obsidian-mcp
git describe --tags --abbrev=0
```

La dernière commande affiche la version publiée la plus récente, par exemple
`v4.0.1`. Utilisez-la ici :

```bash
git checkout v4.0.1
npm install
npm run build
```

## 3. Installer les extensions Obsidian de la même version

Lire et chercher dans les notes marche sans cette étape. Les Bases, les
écritures vérifiées et les tâches Operon ont besoin des trois extensions livrées
avec la version, appelées Bridges.

1. Téléchargez `optimike-bridge-bundle-v<version>.zip` depuis la
   [page de la version](https://github.com/optimikelabs/optimike-obsidian-mcp/releases/latest)
   et décompressez-le hors de votre coffre.
2. Affichez le commit de la version, depuis le dossier du serveur :

   ```bash
   git rev-parse HEAD
   ```

3. Fermez complètement Obsidian, puis lancez l’installateur depuis le dossier
   décompressé :

   ```bash
   node install-bridge-bundle.mjs install --vault "/chemin/vers/coffre" --bundle . --expected-commit <commit> --confirm-obsidian-closed
   ```

4. Ouvrez Obsidian. Dans **Paramètres → Modules complémentaires**, activez
   **Bases Bridge (REST)** et **Optimike Atomic Write Bridge**. N’activez le
   Bridge Operon que si vous utilisez Operon.

L’installateur contrôle chaque fichier et garde une sauvegarde. Empreintes,
mises à jour et retour arrière : [Paquet de Bridges](bridge-packaging.fr.md).

## 4. Choisir ce qu’un agent peut écrire

Chaque écriture est coupée tant que vous ne l’activez pas dans les réglages
d’**Optimike Atomic Write Bridge** :

| Réglage                                        | Ce qu’il permet                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------- |
| Autoriser les écritures atomiques              | Modifier le texte et les propriétés d’une note existante               |
| Autoriser la création exclusive de notes       | Créer une note, jamais par-dessus une autre                            |
| Autoriser les déplacements natifs gouvernés    | Déplacer ou renommer une note par Obsidian, qui met ses liens à jour   |
| Autoriser les suppressions gouvernées de notes | Envoyer une note à la corbeille                                        |

Activez les deux premiers pour commencer. Pour un agent qui lit seulement,
laissez tout coupé et réglez `MCP_WRITE_MODE` sur `readonly` à l’étape suivante.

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
        "OBSIDIAN_API_KEY": "<cle-local-rest-api>"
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

**ChatGPT** : il ne peut pas lancer un programme local. Suivez
[ChatGPT via Secure MCP Tunnel](chatgpt-secure-tunnel.fr.md).

Le profil par défaut, `standard`, montre 32 outils. Pour modifier des Bases et
des Canvas ou gérer des tâches Operon, choisissez un autre
[profil](tool-surface-profiles.fr.md).

## 6. Vérifier que tout marche

Gardez Obsidian ouvert sur le coffre et demandez à votre IA, dans cet ordre :

1. « Appelle `obsidian_runtime_status`. » `local-rest`, `vault-read` et
   `governed-note-write` doivent être `ready`. Ce que vous n’avez pas installé ou
   activé est annoncé `unavailable` ou `blocked`, c’est normal.
2. « Liste les notes à la racine de mon coffre. »
3. « Crée une note `MCP test.md` qui dit bonjour, puis vérifie son statut. » La
   dernière réponse doit dire `committed`, et la note est dans Obsidian.

| Si vous voyez                                                   | Regardez                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `local-rest` n’est pas prêt, ou « temporarily unavailable »     | Obsidian est ouvert, le serveur HTTP de l’étape 1 est actif, la clé est la bonne                  |
| La lecture marche mais les écritures sont refusées              | Le Bridge est activé (étape 3) et le réglage aussi (étape 4)                                      |
| L’installateur refuse le commit                                 | Le zip et le serveur viennent de la même version (étapes 2 et 3)                                  |
| Autre chose                                                     | [Diagnostic des capacités](capability-doctor.fr.md)                                               |

## Ensuite

- [Ce qu’un agent peut faire, par profil](tool-surface-profiles.fr.md)
- [Donner les règles de votre coffre à tous les agents](vault-instructions.fr.md)
- [Recherche sémantique](../README_EMBEDDERS.md)
- [Faire tourner et entretenir le serveur](../OPERATIONS.fr.md)
