# Hub documentaire

English version: [README.md](README.md)

![Carte de la documentation Optimike Obsidian MCP selon le besoin du lecteur](assets/readme/documentation-hub.fr.svg)

Cette page route chaque lecteur vers un document faisant autorité pour sa
question.

## Commencer selon son rôle

| Je suis…                        | Commencer ici                                             | Puis utiliser                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nouvel utilisateur local        | [Première installation](getting-started.fr.md)            | [Profils d’outils](tool-surface-profiles.fr.md), [Exploitation](../OPERATIONS.fr.md)                                                                    |
| Opérateur Codex ou agent local  | [Profils d’outils](tool-surface-profiles.fr.md)           | [Exploitation](../OPERATIONS.fr.md), [Routage agentique](mcp-routing-guide.fr.md)                                                                       |
| Opérateur headless/serveur      | [Profil serveur headless](headless-server-profile.fr.md)  | [Matrice runtime](runtime-capability-matrix.fr.md), [Profils d’outils](tool-surface-profiles.fr.md), [Sécurité](../SECURITY.fr.md)                      |
| Intégrateur d’une gateway       | [Compatibilité gateways OSS](gateway-compatibility.fr.md) | [Sécurité HTTP](http-multiclient-security.fr.md), [Backpressure](http-concurrency-backpressure.fr.md)                                                   |
| Intégrateur d’un client MCP     | [Profils d’outils](tool-surface-profiles.fr.md)           | [Surface des outils](obsidian_mcp_tools_spec.md), [Matrice runtime](runtime-capability-matrix.fr.md)                                                    |
| Utilisateur ChatGPT ou Claude web | [Utiliser son coffre depuis ChatGPT et Claude](connect-from-anywhere.fr.md) | [Première installation](getting-started.fr.md), [Sécurité](../SECURITY.fr.md)                                                                          |
| Opérateur MCP privé ChatGPT     | [Tunnel Secure ChatGPT](chatgpt-secure-tunnel.fr.md)      | [Profils d’outils](tool-surface-profiles.fr.md), [Sécurité](../SECURITY.fr.md), [Exploitation](../OPERATIONS.fr.md)                                    |
| Opérateur de documents externes | [Configuration des racines](external-roots-setup.fr.md)   | [ADR racines externes](adr/ADR-External-Document-Roots.md), [ADR intégrité des références](adr/ADR-External-Reference-Integrity.fr.md)                  |
| Opérateur Tasks/Operon          | [Contrat MCP Operon](operon-mcp-contract.fr.md)           | [Audit CLI/API](operon-cli-audit.fr.md), [Validation locale](operon-local-validation.md), [profil public ÉLYSIA](../profiles/elysia-tasks/README.fr.md) |
| Contributeur ou relecteur       | [Décisions d’architecture](adr/README.md)                 | [Arbre du dépôt](tree.md), README des plugins                                                                                                           |

La [CI des pull requests](testing.md#local-checks-and-heavy-suites) ignore les jobs
sur les PR en brouillon et les lance au passage à « prête à relire », puis à
chaque push tant que la PR reste prête, selon les filtres existants.

## Trouver la page qui fait foi

| Question                                                                            | Autorité                                                                                |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Quel profil serveur d’outils faut-il exposer à un client ?                          | [Profils de surface d’outils](tool-surface-profiles.fr.md)                              |
| Quels outils existent ?                                                             | [Surface des outils](obsidian_mcp_tools_spec.md)                                        |
| Quels outils sont disponibles dans chaque runtime ?                                 | [Matrice des capacités](runtime-capability-matrix.fr.md)                                |
| Pourquoi une capacité est-elle masquée, indisponible ou non autorisée ?             | [Doctor des capacités runtime](capability-doctor.fr.md)                                 |
| Comment lancer et maintenir le service ?                                            | [Exploitation](../OPERATIONS.fr.md)                                                     |
| Comment utiliser mon coffre depuis ChatGPT, Claude sur le web ou un téléphone ?     | [Utiliser son coffre depuis ChatGPT et Claude](connect-from-anywhere.fr.md)             |
| Comment connecter un runtime Optimike privé à ChatGPT ?                             | [ChatGPT via Secure MCP Tunnel](chatgpt-secure-tunnel.fr.md)                            |
| Comment les Bridges récupèrent-ils après un démarrage ou reload Local REST ?        | [Récupération du lifecycle](bridge-lifecycle.fr.md)                                     |
| Comment installer, mettre à niveau ou restaurer les trois Bridges ?                 | [Bundle des Bridges et rollback](bridge-packaging.fr.md)                                |
| Quel outil un agent doit-il choisir dans son profil ?                               | [Guide de routage](mcp-routing-guide.fr.md)                                             |
| Comment mesurer la qualité du routage et décider des profils ?                      | [Évaluation du routage P6](tool-routing-evaluation-p6.fr.md)                            |
| Comment fonctionner sans Obsidian Desktop ?                                         | [Profil serveur headless](headless-server-profile.fr.md)                                |
| Comment tester les métadonnées Desktop sur un coffre synthétique ?                 | [Oracle Desktop](native-oracle.fr.md)                                              |
| Comment un agent qui ne voit le coffre que par MCP reçoit-il ses AGENTS.md ?        | [Instructions d’agent du coffre](vault-instructions.fr.md)                              |
| Comment interdire certains dossiers de mon coffre à l’IA ?                         | [Interdire des dossiers à l’IA](denied-folders.fr.md)                                   |
| Comment fonctionnent lecture, handoff, move et réparation de liens externes ?       | [Configuration des racines](external-roots-setup.fr.md)                                 |
| Quelle frontière de sécurité HTTP est supportée ?                                   | [Sécurité](../SECURITY.fr.md) et [ADR HTTP](adr/ADR-HTTP-External-Artifact-Delivery.md) |
| Quel profil de gateway OSS a été prouvé de bout en bout ?                           | [Compatibilité gateways OSS](gateway-compatibility.fr.md)                               |
| Comment les lectures et mutations Operon sont-elles gouvernées ?                    | [Contrat MCP Operon](operon-mcp-contract.fr.md)                                         |
| Comment fonctionne le remplacement atomique gouverné ?                              | [Contrat de remplacement gouverné](governed-note-replacement.fr.md)                     |
| Comment retrouver une opération gouvernée en attente dont la référence est perdue ? | [Cockpit des opérations P5](operation-cockpit-p5.fr.md)                                 |
| Comment clore une opération incertaine que rien ne peut régler ?                    | [Clôture administrative](administrative-closure.fr.md)                                  |
| Comment supprimer une note sans risque, et comment l’activer ?                      | [Suppression gouvernée de note](governed-note-delete.md) (en anglais)                   |
| Comment annuler un changement fait par un agent ?                                   | [Annuler](undo.fr.md)                                                                   |
| Quels noms de notes le MCP accepte-t-il ?                                           | [Règles de noms de notes](note-name-rules.fr.md)                                        |
| Comment garder le backend HTTP partagé en marche ?                                  | [Supervision du backend](backend-supervision.fr.md)                                     |
| Comment ajouter, préfixer ou remplacer du texte sans écraser une concurrence ?      | [Patch texte gouverné P4](governed-text-patch-p4.fr.md)                                 |
| Comment muter sûrement les formules nommées d’une Base Obsidian ?                   | [Formules Base gouvernées P2](governed-base-formula-p2.fr.md)                           |
| Comment muter sûrement le graphe d’un JSON Canvas existant ?                        | [Canvas gouverné P3](governed-canvas-p3.fr.md)                                          |
| Pourquoi le MCP expose-t-il des fonctions Operon au lieu d’appeler la CLI ?         | [Audit CLI / Developer API](operon-cli-audit.fr.md)                                     |
| Pourquoi une décision d’architecture a-t-elle été prise ?                           | [Index des ADR](adr/README.md)                                                          |
| Qu’est-ce qui a changé ?                                                            | [Changelog](../CHANGELOG.md) et [notes de version](releases/)                           |

Frontmatter gouvernée source-preserving : [contrat P1](governed-frontmatter-p1.fr.md).
Formules Base gouvernées source-preserving : [contrat P2](governed-base-formula-p2.fr.md).

## Familles de capacités

### Coffre et structures Obsidian

- notes, métadonnées et tags : [Surface des outils](obsidian_mcp_tools_spec.md#core-notes) ;
- Bases : [Surface des outils](obsidian_mcp_tools_spec.md#bases) ;
- Canvas et validation : [Surface des outils](obsidian_mcp_tools_spec.md#canvas-and-format-validation).

### Tâches et exécution

- lectures compatibles Tasks : [Surface des outils](obsidian_mcp_tools_spec.md#tasks) ;
- contrat Operon gouverné : [Contrat MCP Operon](operon-mcp-contract.fr.md) ;
- frontière MCP et CLI : [Audit CLI / Developer API](operon-cli-audit.fr.md) ;
- bridge Operon inclus : [README Operon Bridge](../plugins/obsidian-operon-bridge/README.md) ;
- bridge Bases inclus : [README Bases Bridge](../plugins/obsidian-bases-bridge/README.md) ;
- remplacement atomique gouverné : [contrat](governed-note-replacement.fr.md) et [README Atomic Write Bridge](../plugins/obsidian-atomic-write-bridge/README.md).
- inventaire des plans perdus et opérations incertaines : [cockpit P5](operation-cockpit-p5.fr.md).
- patches texte gouvernés du corps Markdown : [contrat P4](governed-text-patch-p4.fr.md).

### Recherche et runtime

- profils publics d’exposition : [Profils de surface d’outils](tool-surface-profiles.fr.md) ;
- corpus, métriques déterministes et décisions de profils : [évaluation P6](tool-routing-evaluation-p6.fr.md) ;
- recherche sémantique et providers : [Exploitation](../OPERATIONS.fr.md) ;
- modes runtime : [Matrice des capacités](runtime-capability-matrix.fr.md) ;
- diagnostic live profil/backend/grant : [Doctor des capacités runtime](capability-doctor.fr.md) ;
- cache, santé et maintenance : [Exploitation](../OPERATIONS.fr.md).
- bundle de release vérifié et rollback : [Packaging des Bridges](bridge-packaging.fr.md).

### Documents externes

- configuration et parcours clients : [Configuration des racines](external-roots-setup.fr.md) ;
- routage agentique : [Guide de routage](mcp-routing-guide.fr.md#routage-documentaire-externe) ;
- frontière de livraison HTTP : [ADR HTTP](adr/ADR-HTTP-External-Artifact-Delivery.md) ;
- planification diagnostique du move local, preuves redacted et mutation différée :
  [ADR intégrité des références](adr/ADR-External-Reference-Integrity.fr.md).

## Propriété documentaire

- Les README présentent le produit et le premier démarrage réussi.
- Les Profils de surface d’outils portent `standard`, `authoring`, `tasks`, `full`, leur sélection et la sémantique d’exposition client.
- Les guides d’exploitation portent le runtime local et le dépannage.
- La surface des outils porte les noms et la sémantique des outils.
- La matrice runtime porte la disponibilité backend par mode.
- Le guide de routage porte la priorité canonique entre outils qui se chevauchent.
- Les guides de configuration portent les exemples.
- Les ADR portent décisions, statuts, frontières et options rejetées.
- Le changelog porte les versions et changements non publiés.

Ne pas recopier limites, variables d’environnement ou registres d’outils dans
plusieurs pages lorsqu’un lien vers l’autorité suffit.

## Cache assiste par evenements

Option de fraicheur du cache : [contrat et validation](cache-events.fr.md).

## Bridge OpenAPI

- [Inventaire des routes OpenAPI des Bridges](bridge-openapi.fr.md) : documentation facultative ; ni autorisation ni schémas complets des payloads.

## Images

- [Import volontaire d’images (candidat facultatif, sources serveur + fichiers hôte ChatGPT)](asset-import.fr.md)
