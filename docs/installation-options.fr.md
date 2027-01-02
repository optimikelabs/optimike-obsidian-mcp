# Configuration selon votre installation

Installez ensemble le MCP et le bundle des Bridges de la même version. Le serveur exige Atomic Write Bridge 0.10.1 ou plus récent pour le remplacement de note entière et les patchs gouvernés de texte et de frontmatter. Atomic Write Bridge 0.9.0 ou plus récent permet la création gouvernée de Bases et de Canvas, la version 0.9.2 ou plus récente permet la préparation native des dates, la version 0.10.0 ou plus récente permet de vérifier le Markdown contre le coffre la version 0.11.0 ou plus récente prouve la racine du coffre pour les instructions en mode `verified-local`, et la version 0.12.0 ou plus récente permet d’annuler une suppression, de créer les dossiers manquants d’un déplacement, de déplacer une note placée dans un Canvas et de cocher une tâche. Bases Bridge 1.3.0 ou plus récent permet au moteur d’Obsidian de vérifier les formules de Base, et la version 1.3.3 ou plus récente applique le tri enregistré dans une vue. Voir [Bundle des Bridges, mise à niveau et rollback](bridge-packaging.fr.md) et les [notes de version](releases/).

Le profil `operational` privilégie les écritures gouvernées ; `full` conserve les outils de compatibilité. Choisissez le profil selon vos clients et vos workflows. Les permissions restent contrôlées indépendamment du catalogue.

Si plusieurs clients partagent un backend HTTP et la même identité authentifiée, ils partagent aussi le quota. En cas de refus `429`, vérifiez les compteurs et `Retry-After` avant de modifier les limites. `MCP_HTTP_IDENTITY_RATE_LIMIT_MAX` permet de définir un plafond adapté ; par exemple `1000` requêtes par fenêtre de 15 minutes peut convenir à une installation locale sollicitée. Ce n'est ni une valeur imposée ni une séparation des clients. Conservez une limite finie et les protections HTTP ; choisissez la valeur selon l'exposition et l'usage. Voir [les protections HTTP](http-multiclient-security.fr.md).

Local REST API `5.4.0` a été exercée sur les parcours de lecture et d'écriture gouvernée décrits dans [le suivi de performance](governed-performance.md). Cela ne certifie pas tous les outils ou plugins. Sans signal de fin FDM compatible, la certification conserve son attente prudente. L'intégration [FDM facultative](fdm-completion.md) concerne un add-on précisément qualifié, pas le plugin FDM officiel inchangé. Chaque installateur choisit ses plugins et réglages.

FDM signifie **Frontmatter Date Manager** : il automatise les dates des notes,
notamment `création` et `modification`. Notre add-on ajoute un signal de fin de
traitement entre ce plugin et Atomic Write Bridge. Le MCP peut alors vérifier
les octets finaux et certifier plus tôt, sans modifier lui-même les dates.
Vous n'en avez pas besoin : sans lui, les modifications sont vérifiées de la même façon,
environ 40 secondes plus tard avec les réglages par défaut de FDM. Il n'est pas disponible
pour FDM 1.7.0.
L'installation reste facultative, limitée au build FDM 1.6.0 audité, avec
sauvegarde et rollback décrits dans [la procédure](fdm-completion.md#optional-installation-and-rollback).
Si un reçu indique `completionAddOn: outdated`, [remplacez l’add-on](fdm-completion.md#replace-an-earlier-add-on).

La recherche sémantique avec le modèle intégré de Smart Connections (BGE Micro par défaut) demande le paquet optionnel `@huggingface/transformers` à côté du MCP : `npm install @huggingface/transformers`. Il n'est pas installé par défaut car il ajoute environ 470 Mo ; les configurations Ollama ou compatibles OpenAI n'en ont pas besoin. Voir [embedders](../README_EMBEDDERS.md).
