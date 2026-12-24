# ChatGPT via OpenAI Secure MCP Tunnel

English version: [chatgpt-secure-tunnel.md](chatgpt-secure-tunnel.md)

Optimike peut se connecter directement à ChatGPT via OpenAI Secure MCP Tunnel. Chat On Steroids n’est pas une dépendance runtime de cette voie.

Secure MCP Tunnel est un transport sortant pour un serveur MCP privé. Il ne publie pas Optimike comme plugin ChatGPT public. Chaque opérateur doit disposer d’un espace ChatGPT éligible, d’une association au tunnel Platform, d’un `tunnel_id` et d’une clé runtime avec **Tunnels Read + Use**.

## Préparer le tunnel et choisir les outils

![Sur Platform, associer le tunnel à un espace. Sur le PC, démarrer le client de tunnel. Dans ChatGPT, sélectionner le même tunnel.](assets/readme/chatgpt-tunnel.fr.svg)

1. Dans [ChatGPT sur le web](https://chatgpt.com/plugins), vérifier que **Ajouter → Ajouter un serveur MCP personnalisé → Tunnel** est disponible. Fermer le formulaire sans créer le plugin. Si l’option manque, vérifier les droits du compte et de l’espace avant de poursuivre.
2. Sur [OpenAI Platform → Tunnels](https://platform.openai.com/settings/organization/tunnels), retrouver le tunnel dédié au coffre ou choisir **Create tunnel** et renseigner le nom et la description. **Organizations** désigne l’organisation Platform. Dans **ChatGPT workspaces**, sélectionner l’espace où le plugin sera utilisé. Une organisation personnelle seule ne suffit pas. Si l’espace est méconnaissable, vérifier son identité avant de valider.
3. Relever le `tunnel_id` pour la commande `init`. La création ou la modification exige **Tunnels Read + Manage**. Pour sélectionner ou exécuter le tunnel, il faut **Read + Use**. Fournir la clé restreinte au client via `CONTROL_PLANE_API_KEY`. Garder la clé Obsidian éventuelle séparée.

### Quel profil choisir ?

| Profil Optimike | Quand l’utiliser |
| --- | --- |
| `standard` | Lecture, recherche et modifications gouvernées de notes et de propriétés. C’est le défaut du paquet sans sélection explicite. |
| `operational` | Usage quotidien étendu avec tâches, Bases, Canvas et documents externes configurés. Privilégie les opérations gouvernées. Les exemples ci-dessous utilisent ce profil. |
| `full` | Compatibilité ou administration nécessitant un outil réservé à ce profil, comme `bases_upsert_config` pour remplacer une configuration complète. |

Le [profil d’outils](tool-surface-profiles.fr.md) filtre le catalogue. Le mode d’exécution et les autorisations déterminent les actions possibles.

**Premier essai en lecture seule.** Définir `OBSIDIAN_RUNTIME_MODE=headless-readonly` au démarrage du serveur Optimike qui dessert le coffre de test. Modifier uniquement le lanceur du tunnel ne reconfigure pas un serveur déjà actif. Si ce serveur fonctionne dans un autre mode, utiliser une instance de test isolée ou coordonner son redémarrage avec les autres utilisateurs. Avant de connecter ChatGPT, vérifier le mode effectif avec [`obsidian_runtime_status`](capability-doctor.fr.md) sur cette instance. En cas de doute, s’arrêter.

**Deux réglages distincts.** `--profile optimike-chatgpt` nomme la configuration locale du client de tunnel. `--tool-profile operational` choisit les outils du proxy Optimike et prime sur `MCP_TOOL_PROFILE`. Renommer la configuration du tunnel ne change pas les outils. Pour un profil existant, conserver son nom et modifier la commande du proxy ou son lanceur.

## Installer le client de tunnel officiel

Utiliser le téléchargement des réglages Platform ou la dernière release publique de [openai/tunnel-client](https://github.com/openai/tunnel-client/releases/latest). Ne pas recopier le binaire depuis une autre application desktop.

Sous Windows, ce dépôt fournit un installateur qui vérifie le checksum :

```powershell
pwsh -NoProfile -File scripts/install-openai-tunnel-client.ps1
```

Épingler une version revue lorsque la reproductibilité compte :

```powershell
pwsh -NoProfile -File scripts/install-openai-tunnel-client.ps1 -Version 0.0.14
```

Le script télécharge l’archive Windows officielle et `SHA256SUMS.txt`, refuse un digest incorrect, contrôle la version annoncée par le binaire et installe dans `%LOCALAPPDATA%\Optimike\tunnel-client\vX.Y.Z\windows-<arch>`. Il crée aussi le lanceur stable `%LOCALAPPDATA%\Optimike\tunnel-client\tunnel-client.cmd` ; une nouvelle exécution retélécharge les entrées officielles et refuse un exécutable existant qui a dérivé. Aucun secret n’est écrit dans le dépôt.

## Connecter Optimike

Depuis la racine du dépôt, construire Optimike. Remplacer le chemin et l’identifiant fictifs ci-dessous. Si un lanceur local est nécessaire, utiliser la variante de la section suivante à la place de cette commande `init`.

```powershell
npm install
npm run build
```

Utiliser le workflow de profils du client officiel. Conserver la clé API dans l’environnement protégé d’un processus ou d’un service, jamais dans Git, une note du coffre, une transcription de commande ou la commande MCP.

```powershell
$tunnelClient = Join-Path $env:LOCALAPPDATA "Optimike\tunnel-client\tunnel-client.cmd"

& $tunnelClient init `
  --sample sample_mcp_stdio_local `
  --profile optimike-chatgpt `
  --tunnel-id tunnel_0123456789abcdef0123456789abcdef `
  --mcp-command "node C:/chemin/vers/optimike-obsidian-mcp/dist/stdio-proxy.js --tool-profile operational"

& $tunnelClient doctor --profile optimike-chatgpt --explain
& $tunnelClient run --profile optimike-chatgpt
```

### Vérifier la connexion dans ChatGPT

1. Laisser `run` ouvert. Quand le client est prêt, revenir dans [Plugins](https://chatgpt.com/plugins) et choisir **Ajouter → Ajouter un serveur MCP personnalisé**. Nommer le plugin, choisir **Tunnel** et sélectionner le tunnel associé ou saisir son identifiant. Si le tunnel manque, contrôler l’espace associé et les droits **Read + Use**.
2. Choisir l’authentification attendue par le serveur MCP, lire l’avertissement et vérifier les outils découverts lors de la [création du plugin](https://developers.openai.com/api/docs/guides/custom-mcp-server).
3. Dans une nouvelle conversation, sélectionner le plugin et demander la liste des dossiers à la racine d’un coffre de test. Comparer avec Obsidian. Comparer la liste des outils découverts par ChatGPT aux [profils d’outils](tool-surface-profiles.fr.md). Le backend partagé peut indiquer `full` alors que le proxy présente `operational` à ChatGPT.

Définir `MCP_PROXY_CHATGPT_RESULT_COMPAT=1` **uniquement dans le lanceur du proxy ChatGPT** pour contourner le [problème tunnel #91](https://github.com/openai/tunnel-client/issues/91). Dans les résultats réussis du backend, une clé racine `content` d’un objet JSON dans un bloc texte devient `note_content` ; ordre, mise en forme, autres clés, textes non JSON, blocs non texte et erreurs sont conservés. Si `note_content` existe déjà ou si `content` est dupliqué, le bloc reste inchangé pour éviter une perte. Désactivé par défaut : ni le backend partagé ni les autres clients ne changent. Redémarrer le tunnel après modification de son lanceur. Ce contournement ne prouve pas à lui seul le résultat de bout en bout dans ChatGPT.

## Charger une configuration locale et des racines externes

Le processus lancé par `tunnel-client` doit recevoir la même configuration qu’un client stdio local. Les secrets Obsidian et les chemins privés restent hors Git. Pour injecter proprement le profil d’outils et le fichier de racines, créer un lanceur PowerShell local, par exemple `C:\Users\vous\.config\optimike\start-chatgpt-mcp.ps1` :

```powershell
$ErrorActionPreference = "Stop"
$repository = "C:\chemin\vers\optimike-obsidian-mcp"
$externalRoots = "C:\Users\vous\.config\optimike\external-roots.json"

$env:MCP_PROXY_CHATGPT_RESULT_COMPAT = "1"
$env:MCP_TOOL_PROFILE = "operational"
$env:MCP_EXTERNAL_ROOTS_FILE = $externalRoots

Set-Location -LiteralPath $repository
& node (Join-Path $repository "dist\stdio-proxy.js")
exit $LASTEXITCODE
```

Le processus `tunnel-client` hérite de son environnement. Les clés nécessaires peuvent donc être fournies par le gestionnaire de secrets ou le service qui lance le tunnel, sans les écrire dans le script. Référencer ensuite ce lanceur dans le profil :

```powershell
& $tunnelClient init `
  --sample sample_mcp_stdio_local `
  --profile optimike-chatgpt `
  --tunnel-id tunnel_0123456789abcdef0123456789abcdef `
  --mcp-command 'pwsh -NoProfile -File "C:/Users/vous/.config/optimike/start-chatgpt-mcp.ps1"'
```

Pour ajouter un dossier, copier d’abord [`external-roots.example.json`](external-roots.example.json) hors du dépôt, puis ajouter une entrée à `roots`. Exemple strictement lecture seule :

```json
{
  "id": "mes-documents",
  "path": "D:\\Documents\\Références",
  "capabilities": ["visible", "readable"],
  "include": ["**/*.md", "**/*.txt", "**/*.json"],
  "exclude": ["**/.git/**", "**/node_modules/**", "**/*.zip"],
  "limits": {
    "maxDepth": 8,
    "maxFileBytes": 1048576,
    "maxListEntries": 500,
    "maxTextChars": 200000
  }
}
```

Ne pas remplacer les entrées existantes : ajouter la nouvelle racine dans le même tableau `roots`. Employer `visible` + `readable` tant qu’un déplacement externe n’est pas explicitement nécessaire. Le schéma, les plafonds et les règles de confinement sont détaillés dans [Configuration External Roots](external-roots-setup.fr.md).

La configuration des racines est chargée au démarrage du processus MCP. Après une modification du JSON, arrêter le `tunnel-client` de ce profil, puis relancer :

```powershell
$healthFile = Join-Path $env:TEMP "optimike-tunnel-health.url"

& $tunnelClient doctor --profile optimike-chatgpt --explain
& $tunnelClient run `
  --profile optimike-chatgpt `
  --health.listen-addr 127.0.0.1:0 `
  --health.url-file $healthFile
```

La commande `run` reste active au premier plan. La laisser tourner et ouvrir une seconde fenêtre PowerShell. Les variables de la première fenêtre ne sont pas héritées : redéfinir le chemin, puis contrôler les deux endpoints :

```powershell
$healthFile = Join-Path $env:TEMP "optimike-tunnel-health.url"
$healthBase = (Get-Content -LiteralPath $healthFile -Raw).Trim()

Invoke-RestMethod -Uri ($healthBase + "/healthz")
Invoke-RestMethod -Uri ($healthBase + "/readyz")
```

Appeler ensuite `external_roots_list`, `external_list` et `external_read` sur un petit fichier témoin. `Ctrl+C` arrête proprement le client dans la première fenêtre lorsque l’exploitation doit cesser. Avec un service ou un superviseur, redémarrer uniquement l’instance liée au profil Optimike ; ne pas tuer tous les processus `tunnel-client` de la machine.

Ajouter une racine externe ne nécessite pas de redémarrer Obsidian ni ses Bridges. Les Bridges concernent les opérations natives dans le coffre. Après une mise à niveau d’un Bridge, suivre [Bundle des Bridges et rollback](bridge-packaging.fr.md), recharger Obsidian, puis vérifier `obsidian_runtime_status`. Un simple reload de Local REST API est récupéré automatiquement par le [superviseur de lifecycle](bridge-lifecycle.fr.md).

## Actualiser après une mise à niveau d’Optimike

Le runtime serveur et une conversation ChatGPT n’ont pas le même cycle de vie.

1. Redémarrer le backend Optimike et l’instance `tunnel-client` du profil concerné.
2. Contrôler les endpoints `/healthz` et `/readyz` du client de tunnel.
3. Dans ChatGPT, ouvrir **Paramètres → Plugins → application Optimike → Actualiser**.
4. Démarrer une nouvelle conversation et vérifier quelques noms d’outils du profil choisi.

Pour une simple modification du fichier de racines, le redémarrage du `tunnel-client` suffit : il recrée le proxy stdio avec la nouvelle configuration. Pour un nouveau build de `dist`, redémarrer aussi le backend Optimike. Pour de nouveaux noms d’outils, l’actualisation de l’application ChatGPT et une nouvelle conversation sont obligatoires ; une conversation déjà ouverte conserve ses bindings initiaux.

Pendant le pilote Optimike 3.9.1, l’actualisation de l’application a découvert immédiatement les nouveaux outils, tandis que les conversations créées avant l’actualisation ont conservé leurs 77 bindings initiaux. Une nouvelle conversation a reçu les 87 outils du profil `full`. La surface réellement injectée dans la conversation courante fait foi côté client ; `obsidian_runtime_status` décrit les capacités du backend et ne peut pas modifier rétroactivement les bindings d’une conversation.

## Frontière d’exploitation

- `tunnel-client` assure uniquement le transport. Optimike possède l’enregistrement des outils, les policies, journaux, schémas et comportements backend.
- L’extension navigateur utilisée par Chat On Steroids n’est pas nécessaire à Optimike via Secure MCP Tunnel.
- Le poste local, le backend Optimike, Obsidian Desktop pour les capacités live et `tunnel-client` doivent rester disponibles.
- Après une réponse de mutation perdue, utiliser `status` ou le cockpit des opérations. Ne jamais rejouer une mutation seulement parce que le tunnel ou la conversation a perdu la réponse.
- Appliquer le [guide de sécurité](../SECURITY.fr.md), les [profils d’outils](tool-surface-profiles.fr.md) et le [guide d’exploitation](../OPERATIONS.fr.md).

Documentation OpenAI actuelle du transport : [Secure MCP Tunnel](https://developers.openai.com/fr-FR/api/docs/guides/secure-mcp-tunnels).
