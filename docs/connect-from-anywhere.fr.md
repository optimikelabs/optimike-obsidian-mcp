# Utiliser son coffre depuis ChatGPT et Claude

Version anglaise : [connect-from-anywhere.md](connect-from-anywhere.md)

ChatGPT, et Claude sur le web ou au téléphone, tournent sur les serveurs d’un
autre. Ils ne peuvent pas lancer un programme sur votre ordinateur : il leur faut
un chemin d’entrée. Cette page construit ce chemin, étape par étape.

Vous n’en avez pas besoin pour Claude Desktop, Claude Code ou Codex sur le même
ordinateur : [Première installation](getting-started.fr.md) suffit.

**Avant de commencer**

- Terminez les étapes 1 à 3 de [Première installation](getting-started.fr.md), si
  possible avec un petit coffre de test.
- L’ordinateur reste allumé, avec Obsidian ouvert sur le coffre. Cette page n’y
  change rien.
- Ce qu’un outil renvoie sort de votre ordinateur : les notes que votre IA lit
  partent chez OpenAI ou Anthropic, comme si vous les aviez collées.
- Tout commence en lecture seule. Vous activerez les écritures à la fin, une fois
  que la lecture marche.
- Les variables déjà définies dans votre système l’emportent sur les fichiers de
  cette page. Cette commande n’affiche que leurs noms, et ne doit rien afficher.
  Dans PowerShell :

  ```powershell
  Get-ChildItem Env: | Where-Object Name -match '^(MCP|OAUTH|OBSIDIAN)_' | Select-Object Name
  ```

  Sous macOS et Linux :

  ```bash
  env | cut -d= -f1 | grep -E '^(MCP|OAUTH|OBSIDIAN)_'
  ```

  Si elle affiche un nom, retirez cette variable de votre système, ou lancez les
  commandes plus bas depuis un terminal où elle n’est pas définie.

## Choisir une méthode

|                    | A. Le tunnel d’OpenAI                                    | B. Votre propre adresse HTTPS                                                                |
| ------------------ | -------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Marche avec        | ChatGPT                                                  | Claude (web, bureau, téléphone) et ChatGPT                                                   |
| Ouvert sur Internet | Rien : c’est votre ordinateur qui appelle OpenAI        | Une adresse, protégée par une connexion                                                      |
| Comptes à créer    | OpenAI Platform                                          | Tailscale et Auth0                                                                           |
| Travail            | Court                                                    | Plus long : une vingtaine de réglages, une seule fois                                        |
| Statut             | La voie prévue par OpenAI pour atteindre un serveur privé | [Pilote](../SECURITY.fr.md) : essayé avec les deux services, pas une recette d’hébergement générale |

Seulement ChatGPT ? Prenez A. Claude, ou les deux ? Prenez B. Les deux méthodes
peuvent tourner côte à côte.

**A n’a pas de connexion à elle.** Toute personne autorisée à utiliser les tunnels
dans votre espace ou votre organisation OpenAI peut atteindre le serveur. Prenez A si
vous y êtes seul, ou si ces personnes ont le droit de lire ce coffre, et de le
modifier si vous autorisez les écritures plus tard. Sinon, prenez B, où seul votre
utilisateur peut se connecter.

---

## Méthode A : ChatGPT par le tunnel d’OpenAI

```mermaid
flowchart LR
  C[ChatGPT] --> O[Tunnel OpenAI]
  T[tunnel-client<br/>sur votre ordinateur] -->|appel sortant| O
  T --> S[Serveur Optimike]
  S --> V[Obsidian]
```

Vérifiez d’abord que votre compte y a droit : ouvrez
[chatgpt.com/plugins](https://chatgpt.com/plugins) et cherchez **Add custom MCP
server** derrière le bouton plus. La
[page d’aide d’OpenAI](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
cite aujourd’hui Business, Enterprise et Edu, sur le web seulement.

### A1. Créer le tunnel et sa clé

1. Dans [Tunnels](https://platform.openai.com/settings/organization/tunnels),
   créez un tunnel et associez-le à l’espace ChatGPT que vous utilisez. Copiez son
   identifiant, `tunnel_…`. Il faut le droit **Tunnels Read + Manage** ; ajouter le
   tunnel à ChatGPT demande **Tunnels Read + Use**.
2. Dans [API keys](https://platform.openai.com/settings/organization/api-keys),
   créez une clé **Restricted** avec seulement **Tunnels Read + Use**. N’utilisez
   jamais une clé d’administration ici.

### A2. Écrire deux fichiers privés

Créez un dossier hors du dépôt et hors de votre coffre, sans espace dans son
chemin, par exemple `C:/Users/vous/optimike` ou `/home/vous/optimike`.

`openai-tunnel.key` contient la clé de l’étape A1, seule sur une ligne.

`chatgpt.env` contient :

```dotenv
OBSIDIAN_VAULT=/chemin/vers/coffre
OBSIDIAN_RUNTIME_MODE=live
OBSIDIAN_BASE_URL=http://127.0.0.1:27123
OBSIDIAN_API_KEY=cle-local-rest-api
OBSIDIAN_SHARED_CACHE_DB_PATH=/home/vous/optimike/chatgpt-cache.sqlite
MCP_HTTP_HOST=127.0.0.1
MCP_HTTP_PORT=3011
MCP_WRITE_MODE=readonly
MCP_PROXY_CHATGPT_RESULT_COMPAT=1
```

- Sous Windows, écrivez les chemins avec des barres obliques :
  `C:/chemin/vers/coffre`.
- `MCP_HTTP_PORT=3011` donne à ChatGPT son propre serveur. Sur le port par défaut,
  il rejoindrait le serveur de vos applications locales, avec **leur** mode
  d’écriture, et `readonly` n’aurait ici aucun effet. Prenez un autre numéro si 3011
  est déjà utilisé.
- `MCP_PROXY_CHATGPT_RESULT_COMPAT=1` contourne un
  [problème connu](https://github.com/openai/tunnel-client/issues/91) : sans lui,
  ChatGPT affiche `{}` à la place du texte d’une note.

Ces deux fichiers contiennent des secrets. Ne les publiez pas, ne les synchronisez
pas, ne les envoyez pas.

### A3. Installer et régler le client du tunnel

**Windows**, depuis le dossier du serveur :

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-openai-tunnel-client.ps1
$tunnel = "$env:LOCALAPPDATA\Optimike\tunnel-client\tunnel-client.cmd"
```

Le script télécharge la version officielle d’OpenAI et la refuse si son empreinte
est fausse.

**macOS** : `brew install openai/tools/tunnel-client`.

**Linux** : depuis la
[version officielle](https://github.com/openai/tunnel-client/releases/latest),
téléchargez `SHA256SUMS.txt` et `tunnel-client-v<version>-linux-amd64.zip` (`arm64`
sur une machine ARM), pas les fichiers dont le nom contient `runtime`. Dans le
dossier de téléchargement :

```bash
sha256sum --ignore-missing -c SHA256SUMS.txt
mkdir -p ~/.local/bin
unzip tunnel-client-v*-linux-*.zip tunnel-client -d ~/.local/bin
chmod +x ~/.local/bin/tunnel-client
export PATH="$HOME/.local/bin:$PATH"
```

La première commande doit répondre `OK`.

Créez ensuite le profil, avec votre identifiant de tunnel et vos chemins. Sous
Windows :

```powershell
& $tunnel init --profile optimike --tunnel-id tunnel_A_REMPLACER --control-plane-api-key-ref "file:C:/Users/vous/optimike/openai-tunnel.key" --mcp-command "node --env-file=C:/Users/vous/optimike/chatgpt.env C:/chemin/vers/optimike-obsidian-mcp/dist/stdio-proxy.js --tool-profile standard"
& $tunnel doctor --profile optimike --explain
```

Sous macOS et Linux, la même chose avec `tunnel-client` :

```bash
tunnel-client init --profile optimike --tunnel-id tunnel_A_REMPLACER --control-plane-api-key-ref "file:/home/vous/optimike/openai-tunnel.key" --mcp-command "node --env-file=/home/vous/optimike/chatgpt.env /chemin/vers/optimike-obsidian-mcp/dist/stdio-proxy.js --tool-profile standard"
tunnel-client doctor --profile optimike --explain
```

`doctor` doit finir par `RESULT ok`. Les lignes `SKIP` sont normales.

### A4. Le démarrer et l’ajouter à ChatGPT

1. Démarrez le tunnel et laissez la fenêtre ouverte :
   `& $tunnel run --profile optimike` (Windows) ou
   `tunnel-client run --profile optimike`.
2. Dans [chatgpt.com/plugins](https://chatgpt.com/plugins), choisissez le bouton
   plus, puis **Add custom MCP server**.
3. Donnez-lui un nom. Sous **Connection**, choisissez **Tunnel**, puis votre
   tunnel.
4. Pour l’authentification, choisissez **No authentication**.
5. Cochez **I understand and want to continue**, puis **Create as a plugin**. Ne le
   publiez pas dans votre espace.
6. Installez le plugin que vous venez de créer.

Passez à [Vérifier que tout marche](#vérifier-que-tout-marche).

Pour aller plus loin (profils, dossiers externes, services) :
[ChatGPT via Secure MCP Tunnel](chatgpt-secure-tunnel.fr.md).

---

## Méthode B : votre propre adresse HTTPS, pour Claude et ChatGPT

```mermaid
flowchart LR
  C[Claude ou ChatGPT] -->|1. connexion| A[Auth0]
  C -->|2. demande avec un jeton| F[Tailscale Funnel<br/>adresse HTTPS]
  F --> S[Serveur Optimike<br/>contrôle le jeton]
  S --> V[Obsidian]
```

Trois pièces : **Tailscale Funnel** donne une adresse HTTPS à votre ordinateur,
**Auth0** s’occupe de la connexion, et le **serveur Optimike** refuse toute demande
sans jeton valide. Le serveur ne voit jamais votre mot de passe.

Dans toute cette méthode, remplacez :

- `your-computer.your-tailnet.ts.net` par l’adresse de l’étape B1 ;
- `your-tenant.eu.auth0.com` par le domaine de l’étape B2.

Une autre valeur ne change jamais : votre **adresse de serveur**,
`https://your-computer.your-tailnet.ts.net/mcp/standard`. Elle sert à quatre
endroits et doit s’écrire partout de la même façon, sans barre finale.

### B1. Obtenir une adresse avec Tailscale

1. Créez un compte sur [tailscale.com](https://tailscale.com) et installez
   Tailscale sur l’ordinateur où tourne Obsidian.
2. Le nom de la machine sera inscrit dans une liste publique de certificats. S’il
   en dit trop sur vous, renommez-la d’abord, dans la console d’administration,
   sous **Machines**.
3. Dans la console d’administration, sous **DNS**, activez **MagicDNS**, puis
   **Enable HTTPS**.
4. Notez le nom complet de la machine, `your-computer.your-tailnet.ts.net`.

Cette méthode a été essayée sous Windows et sur un Mac avec la version open source
de Tailscale. Pour l’application macOS, vérifiez les limites sur la
[page Funnel de Tailscale](https://tailscale.com/kb/1223/funnel).

N’ouvrez pas encore Funnel : le serveur doit d’abord être protégé.

### B2. Préparer la connexion avec Auth0

Créez un compte sur [auth0.com](https://auth0.com). L’offre gratuite n’a qu’un seul
tenant : choisissez sa région à la création, elle ne se change plus ensuite.

**Applications → APIs → Create API**. Remplissez les trois premières lignes, puis
ouvrez les onglets **Permissions** et **Settings** de la nouvelle API pour les
autres :

| Réglage                                  | Valeur                                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------------------- |
| Identifier                               | votre adresse de serveur, `https://your-computer.your-tailnet.ts.net/mcp/standard` |
| JSON Web Token (JWT) Profile             | **RFC 9068**. Avec le profil Auth0, le serveur répond 401                          |
| Signing algorithm                        | RS256                                                                              |
| Permissions                              | ajoutez-en une : `vault:use`                                                       |
| Access token lifetime                    | 3600 secondes au plus, et la valeur « navigateur » pas au-dessus                   |
| Enable RBAC                              | activé                                                                             |
| Add Permissions in the Access Token      | activé                                                                             |
| Allow Offline Access                     | activé, sinon il faut se reconnecter toutes les heures                             |
| Default Permissions for Third Party Apps | **User-Delegated Access** : **Authorized**, pour `vault:use` seulement. Laissez **Client Access** fermé |

**Authentication → Database → Username-Password-Authentication** :

- activez **Disable Sign Ups** : personne ne peut se créer un compte sur votre
  serveur ;
- activez **Promote Connection to Domain Level** : sans lui, la page de connexion
  dit qu’aucune connexion n’est activée pour le client.

Sous **Authentication → Social**, déconnectez Google s’il est présent : les clés de
test partagées d’Auth0 cassent les longues sessions.

**User Management → Users** : créez votre utilisateur, avec un long mot de passe
tiré d’un gestionnaire. Dans son onglet **Permissions**, donnez-lui `vault:use`.
Activez un code à usage unique sous **Security → Multi-factor Auth** si votre offre
le permet.

Terminez par **Settings → Advanced**, et activez :

- **Resource Parameter Compatibility Profile** ;
- **Include Issuer in Authorization Responses** ;
- **Dynamic Client Registration (DCR)**, aussi affiché **OIDC Dynamic Application
  Registration**, pour que Claude et ChatGPT puissent s’enregistrer eux-mêmes.
  Activez-le en dernier, une fois les permissions ci-dessus réglées.

À partir de là, n’importe quelle application peut s’enregistrer, mais seul votre
utilisateur peut se connecter. Gardez une règle : n’acceptez qu’une connexion que
vous avez lancée vous-même, depuis Claude ou ChatGPT.

### B3. Démarrer un serveur protégé

Dans un dossier privé, hors du dépôt et du coffre, créez `remote.env` :

```dotenv
NODE_ENV=production
OBSIDIAN_VAULT=/chemin/vers/coffre
OBSIDIAN_RUNTIME_MODE=live
OBSIDIAN_BASE_URL=http://127.0.0.1:27123
OBSIDIAN_API_KEY=cle-local-rest-api
OBSIDIAN_SHARED_CACHE_DB_PATH=/home/vous/optimike/remote-cache.sqlite

MCP_TRANSPORT_TYPE=http
MCP_HTTP_HOST=127.0.0.1
MCP_HTTP_PORT=3014
MCP_HTTP_PORT_RETRIES=0
MCP_TOOL_PROFILE=standard
MCP_WRITE_MODE=readonly

MCP_AUTH_MODE=oauth
OAUTH_ISSUER_URL=https://your-tenant.eu.auth0.com/
OAUTH_AUDIENCE=https://your-computer.your-tailnet.ts.net/mcp/standard
OAUTH_RESOURCE_URL=https://your-computer.your-tailnet.ts.net/mcp/standard
MCP_AUTH_REQUIRED_SCOPES=vault:use
OAUTH_ALLOWED_SUBJECTS=votre-user-id-auth0
MCP_ALLOWED_ORIGINS=https://claude.ai,https://claude.com,https://chatgpt.com
MCP_TRUSTED_PROXIES=127.0.0.1/32,::1/128
MCP_HTTP_CHATGPT_RESULT_COMPAT=auto
```

`OAUTH_ISSUER_URL` finit par une barre ; les deux adresses en dessous, non. Laissez
`MCP_HTTP_HOST` sur `127.0.0.1` : le serveur ne doit jamais écouter directement sur
votre réseau.

`OAUTH_ALLOWED_SUBJECTS` est un second verrou : même avec un jeton valable, tout autre
compte est refusé. Dans Auth0, ouvrez **User Management → Users**, puis votre
utilisateur, et copiez son `user_id` en entier, avec la partie avant `|`. Pour
autoriser plusieurs comptes, séparez-les par des virgules. Ne laissez jamais la ligne
vide : le serveur ne démarrerait pas. Les règles exactes sont dans
[Operations](../OPERATIONS.fr.md#limiter-le-serveur-à-vos-comptes).

Démarrez-le depuis le dossier du serveur, et laissez la fenêtre ouverte :

```bash
node --env-file=/home/vous/optimike/remote.env dist/index.js
```

Dans une autre fenêtre, vérifiez le verrou **avant** d’ouvrir la porte. Dans Windows
PowerShell, écrivez `curl.exe` à la place de `curl` :

```bash
curl -i http://127.0.0.1:3014/healthz
curl -i http://127.0.0.1:3014/.well-known/oauth-protected-resource/mcp/standard
curl -i http://127.0.0.1:3014/mcp/standard
```

Attendez-vous à `200`, puis `200` avec votre adresse de serveur dans `resource`,
puis **`401`**. Si la dernière réponse n’est pas `401`, arrêtez-vous ici.

Vérifiez ensuite que votre liste de comptes est active, maintenant et **après chaque
démarrage**. Depuis le dossier du serveur, dans PowerShell :

```powershell
Select-String -Path logs/combined.log -Pattern oauthAccountAllowlist | Select-Object -Last 1
```

Sous macOS et Linux :

```bash
grep oauthAccountAllowlist logs/combined.log | tail -n 1
```

La ligne doit dire **`"enabled":true`**, avec l’heure de ce démarrage dans `timestamp`
(UTC). Si elle dit `false`, ou s’il n’y a pas de ligne, arrêtez-vous ici : le serveur
accepte peut-être tous les comptes de votre tenant Auth0. Vérifiez
`OAUTH_ALLOWED_SUBJECTS` et le chemin de `remote.env`.

### B4. Ouvrir l’adresse

Regardez d’abord ce que cet ordinateur partage déjà :

```bash
tailscale serve status
```

La réponse doit dire qu’il n’y a aucune configuration. Si elle liste quelque chose,
arrêtez-vous ici : ouvrir Funnel sur le même port rendrait aussi ce service public.

N’ouvrez ensuite que les trois chemins nécessaires :

```bash
tailscale funnel --bg --set-path=/healthz http://127.0.0.1:3014/healthz
tailscale funnel --bg --set-path=/.well-known/oauth-protected-resource http://127.0.0.1:3014/.well-known/oauth-protected-resource
tailscale funnel --bg --set-path=/mcp/standard http://127.0.0.1:3014/mcp/standard
tailscale funnel status
```

La première fois, Tailscale peut ouvrir une page qui vous demande d’autoriser
Funnel. Le nom public peut mettre jusqu’à dix minutes à marcher.

Vérifiez de l’extérieur, par exemple depuis votre téléphone sans Wi-Fi :

| Adresse                                                                                       | Attendu                               |
| --------------------------------------------------------------------------------------------- | ------------------------------------- |
| `https://your-computer.your-tailnet.ts.net/healthz`                                           | `200`                                 |
| `https://your-computer.your-tailnet.ts.net/.well-known/oauth-protected-resource/mcp/standard` | `200` avec votre adresse de serveur   |
| `https://your-computer.your-tailnet.ts.net/mcp/standard`                                      | `401` : le verrou marche              |
| `https://your-computer.your-tailnet.ts.net/mcp/full`                                          | `404` : pas ouvert                    |

### B5. L’ajouter à Claude

Avec une offre Free, Pro ou Max, vous l’ajoutez vous-même ; Free permet un seul
connecteur personnalisé. Avec Team ou Enterprise, un propriétaire l’ajoute d’abord
dans **Organization settings → Connectors**, puis chaque personne se connecte. Les
autres peuvent voir son nom, mais seul votre utilisateur Auth0 peut se connecter.

1. Ouvrez [claude.ai/customize/connectors](https://claude.ai/customize/connectors),
   puis **Add → Add custom connector**.
2. Collez votre adresse de serveur et choisissez **Continue**.
3. Gardez **OAuth** avec **Automatic registration (DCR)**, puis **Add**.
4. Choisissez **Connect** et connectez-vous avec l’utilisateur Auth0 de l’étape B2.

Le connecteur marche alors dans Claude sur le web, sur le bureau et au téléphone.
Ses réglages ne se modifient plus ensuite : pour changer l’adresse, retirez-le et
ajoutez-le de nouveau.

### B6. L’ajouter à ChatGPT

Dans [chatgpt.com/plugins](https://chatgpt.com/plugins) : bouton plus, **Add custom
MCP server**, un nom, votre adresse de serveur sous **Connection**, **OAuth** pour
l’authentification, puis **Create as a plugin**. Installez le plugin et
connectez-vous. Les mêmes conditions de compte que dans la méthode A s’appliquent.

---

## Vérifier que tout marche

Ouvrez une **nouvelle** conversation. Dans ChatGPT, tapez `@` et choisissez votre
plugin ; dans Claude, activez le connecteur. Demandez, dans cet ordre :

1. « Appelle `obsidian_runtime_status` et donne-moi `writePolicy.mode`. » La réponse
   doit être **`readonly`**. Sinon, arrêtez-vous : un autre serveur répond, ou
   l’ancien tourne encore. Voir [Changer un réglage](#changer-un-réglage).
2. « Liste les notes à la racine de mon coffre. »
3. « Lis la note `…` et cite sa première ligne. »
4. « Appelle `obsidian_note_create_plan` pour une note `MCP test.md`. Ne l’applique
   pas. » La demande doit être refusée avec `write_mode_readonly` : votre verrou
   marche, et rien n’a été écrit.

## Changer un réglage

Arrêter le tunnel ou fermer ChatGPT n’arrête pas le serveur de la méthode A : il
garde ses anciens réglages. Après avoir modifié `chatgpt.env` ou `remote.env` :

- **A** : arrêtez `tunnel-client`, arrêtez le serveur avec les commandes ci-dessous,
  puis relancez `tunnel-client` ;
- **B** : faites `Ctrl+C` dans la fenêtre du serveur, puis relancez-le. Si le
  surveillant de [Le garder en marche](#le-garder-en-marche) l’a démarré, utilisez les
  commandes ci-dessous avec `3014` : le surveillant le relance avec les nouveaux
  réglages.

Regardez d’abord quel programme utilise le port. Remplacez `3011` si votre fichier a un
autre `MCP_HTTP_PORT`. Dans PowerShell :

```powershell
$port = 3011
$server = Get-CimInstance Win32_Process -Filter "ProcessId = $((Get-NetTCPConnection -LocalPort $port -State Listen).OwningProcess)"
$server | Format-List ProcessId, CommandLine
```

Sous macOS et Linux :

```bash
pid="$(lsof -ti tcp:3011 -sTCP:LISTEN)"
ps -o pid=,args= -p "$pid"
```

La commande doit contenir le chemin complet de **votre** dossier
`optimike-obsidian-mcp`, puis `dist/index.js` (ou `dist\index.js`) ; pour la méthode
B, le chemin complet de votre `remote.env`. **Sinon, ou en cas de doute, ne l’arrêtez
pas** : vérifiez le numéro de port, ou redémarrez plutôt l’ordinateur. Une erreur veut
dire qu’aucun serveur ne tourne. Ensuite, dans la même fenêtre, arrêtez le programme
que vous venez de voir. Dans PowerShell :

```powershell
Stop-Process -Id $server.ProcessId
```

Sous macOS et Linux :

```bash
kill "$pid"
```

Redémarrer l’ordinateur a le même effet. Redemandez ensuite `writePolicy.mode`.

## Autoriser les écritures, plus tard

**Méthode A : regardez d’abord qui peut utiliser votre tunnel.** Le mode d’écriture est
le même pour tous ceux qui atteignent le serveur. Avec les écritures actives, chacun
d’eux peut aussi modifier votre coffre, et les confirmations de votre plugin ne
s’appliquent pas à eux. Si vous ne voulez pas le permettre à tous, gardez `readonly`,
ou prenez la méthode B.

1. Regardez qui demande avant d’écrire. Dans ChatGPT, vérifiez les permissions du
   plugin : ChatGPT **peut** demander une confirmation, selon elles et selon l’action ;
   n’y comptez pas à chaque fois. Dans Claude, réglez chaque outil d’écriture pour
   qu’il demande, dans **Tool permissions** du connecteur.
2. Activez **Autoriser les écritures atomiques** et **Autoriser la création
   exclusive de notes** dans les réglages d’Optimike Atomic Write Bridge
   ([Première installation, étape 4](getting-started.fr.md#4-choisir-ce-quun-agent-peut-écrire)).
3. Dans `chatgpt.env` ou `remote.env`, remplacez `readonly` par `guarded`. Ce mode
   permet de créer et de modifier des notes, pas de les déplacer ni de les
   supprimer.
4. Appliquez-le comme dans [Changer un réglage](#changer-un-réglage).

## Le garder en marche

Les deux méthodes s’arrêtent avec leur fenêtre ou avec l’ordinateur.

- **A**, macOS : le client d’OpenAI peut
  [démarrer à l’ouverture de session](https://github.com/openai/tunnel-client#start-at-macos-login).
  Windows : créez une tâche planifiée qui lance
  `tunnel-client.cmd run --profile optimike` à l’ouverture de session.
- **B** : Tailscale rouvre l’adresse tout seul après un redémarrage. Sous Windows,
  cette commande relance le serveur chaque fois qu’il s’arrête ; lancez-la depuis
  une tâche planifiée, comme l’explique
  [Surveillance du backend](backend-supervision.fr.md) :

  ```powershell
  pwsh -NoProfile -File scripts/supervise-backend.ps1 -WorkingDirectory "C:/chemin/vers/optimike-obsidian-mcp" -Port 3014 "-LaunchArguments:--env-file=C:/Users/vous/optimike/remote.env dist/index.js"
  ```

Après une mise à jour d’Optimike, relancez le serveur comme dans
[Changer un réglage](#changer-un-réglage), utilisez **Refresh** sur le plugin dans
ChatGPT, puis ouvrez une nouvelle conversation.

## Fermer la porte

**Méthode A.** Arrêtez `tunnel-client` : ChatGPT n’atteint plus le serveur. Depuis un
autre appareil, supprimez la clé dans les
[API keys](https://platform.openai.com/settings/organization/api-keys) d’OpenAI. Pour
tout retirer, supprimez aussi le plugin et le tunnel.

**Méthode B.** Fermez l’adresse :

```bash
tailscale funnel --https=443 --set-path=/mcp/standard off
tailscale funnel --https=443 --set-path=/.well-known/oauth-protected-resource off
tailscale funnel --https=443 --set-path=/healthz off
tailscale funnel status
```

La première ligne suffit à couper l’accès. `tailscale funnel reset` ferme tout d’un
coup, mais peut aussi effacer ce que cet ordinateur partage avec `tailscale serve`.
Arrêter le serveur ne suffit pas si le surveillant tourne : il le relance ; arrêtez
d’abord le surveillant.

Depuis un autre appareil, retirez `vault:use` à votre utilisateur dans Auth0. Un jeton
déjà émis marche encore jusqu’à son expiration, une heure au plus. Pour tout retirer,
supprimez aussi le connecteur et l’API dans Auth0.

## Si quelque chose ne va pas

| Vous voyez                                                         | Regardez                                                                                                                                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pas de **Add custom MCP server** dans ChatGPT                      | Votre offre ou l’administrateur de votre espace ne le permet pas                                                                                                     |
| ChatGPT ne trouve aucun outil en créant le plugin                  | `tunnel-client run` doit tourner à ce moment-là, avec Obsidian ouvert                                                                                                |
| ChatGPT affiche `{}` à la place d’une note                         | La ligne `…RESULT_COMPAT` manque (A2 ou B3)                                                                                                                          |
| `writePolicy.mode` n’est pas celui de votre fichier                | L’ancien serveur tourne encore ([Changer un réglage](#changer-un-réglage)), le port est partagé (A2), ou une variable du système l’emporte sur le fichier            |
| Claude n’atteint pas le serveur                                    | L’adresse répond `401` depuis votre téléphone (B4) ; attendez dix minutes après la première ouverture                                                                |
| Auth0 : aucune connexion n’est activée pour le client              | **Promote Connection to Domain Level** (B2)                                                                                                                          |
| Auth0 : accès refusé, ou client non autorisé                       | **Default Permissions for Third Party Apps**, et `vault:use` sur votre utilisateur (B2)                                                                              |
| Vous vous connectez, puis le connecteur dit encore 401             | Le profil **RFC 9068**, la barre finale d’`OAUTH_ISSUER_URL`, et la même adresse de serveur dans Auth0 et dans `remote.env`                                          |
| Vous vous connectez, puis le connecteur dit 403                    | `OAUTH_ALLOWED_SUBJECTS` doit contenir le `user_id` exact du compte utilisé (B3), et cet utilisateur doit avoir `vault:use` (B2)                                     |
| La connexion est redemandée toutes les heures                      | **Allow Offline Access** (B2)                                                                                                                                        |
| `429`                                                              | La limite est de 100 demandes par quart d’heure. Augmentez `MCP_HTTP_IDENTITY_RATE_LIMIT_MAX`, par exemple à `400`                                                   |
| Le serveur ne démarre pas                                          | Son message nomme le réglage. `EADDRINUSE` veut dire que le port est pris                                                                                            |

## Sources

- OpenAI : [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels),
  [Connexion depuis ChatGPT](https://developers.openai.com/plugins/deploy/connect-chatgpt)
- Anthropic : [Connecteurs personnalisés](https://claude.com/docs/connectors/custom/remote-mcp).
  Claude Enterprise a aussi ses propres
  [tunnels MCP](https://platform.claude.com/docs/en/agents-and-tools/mcp-tunnels/overview), sur demande
- Tailscale : [Funnel](https://tailscale.com/kb/1223/funnel)
- Ce projet : [Sécurité](../SECURITY.fr.md),
  [réglages OAuth](../OPERATIONS.fr.md)
