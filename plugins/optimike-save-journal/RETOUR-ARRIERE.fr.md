# Retour arrière vers 075a457e après activation de R3 : règle (lot IV, 06/12)

## Ce que fait 075a457e (lu dans son code, copie `temoin-bascule\prod-075a457e`)

- Mode par défaut : `OBSIDIAN_RUNTIME_MODE` vaut `live` (`src/config/index.ts:83-91`). Toute écriture passe par l'API Local REST d'Obsidian. Sans Obsidian joignable, chaque plan d'écriture est refusé (`SERVICE_UNAVAILABLE`, témoin `temoins\d-retour-arriere.test.cjs`).
- 075a457e ne connaît pas le journal de sauvegarde : il n'y lit aucune suspension, aucune génération.
- Ce qui active des écritures **sans Obsidian** :
  - `OBSIDIAN_RUNTIME_MODE=headless-filesystem`, avec une politique d'écriture autre que `readonly` (`MCP_WRITE_MODE` absent vaut `guarded` dans ce mode, `src/config/index.ts:716-723`) ;
  - pour la publication d'une note neuve (prouvé, rouge documenté) : `OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES` et `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES` contenant `note-create`, `OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS`, `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES`, `OBSIDIAN_HEADLESS_CREATE_PROTECTION`, un dossier de staging et un reçu de synchronisation frais (`OBSIDIAN_SYNC_HEARTBEAT_FILE`, `OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS`) (`src/services/operations/headlessMarkdownPlanPolicy.ts:13-27`) ;
  - lu, non éprouvé ici : `OPERATIONS.md:112-113` décrit aussi des écritures fichier en `headless-guarded` et `headless-filesystem` (ajout en tête ou fin de note, remplacement de texte, frontmatter, déplacement, archivage et suppression avec `expectedHash`, lignes de Bases, Canvas). En `headless-guarded` avec `MCP_TOOL_PROFILE=full`, la surface expose des outils `operon_*` d'écriture (sondé, non exécuté).
- Constat annexe : en configuration par défaut, le serveur crée son cache `.obsidian/optimike-mcp/shared-cache.sqlite` dans le coffre. Ce n'est pas une note ; le témoin le journalise à part.

## Règle

Après activation de R3, revenir à 075a457e ne réintroduit aucune écriture non protégée **seulement si les quatre conditions tiennent, pour chaque instance du serveur sur la machine** :

1. Aucune instance 075a457e ne tourne en `headless-guarded` ni en `headless-filesystem` avec une politique d'écriture autre que `readonly`. En particulier, `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES` est vide ou absente. Modes admis : `live`, `hybrid` avec clé d'API, `headless-readonly`, ou n'importe quel mode avec `MCP_WRITE_MODE=readonly`.
2. En `live` ou en `hybrid`, l'effet passe par Obsidian : l'extension de la génération active y reste installée et chargée. Ce lot ne prouve pas que l'extension refuse une écriture 075a457e par Local REST API pendant une suspension ; c'est à éprouver avant de compter dessus.
3. Les journaux, le fichier `generation-authority.sqlite` et le fichier d'appareil restent en place, intacts. Le retour arrière ne supprime, ne renomme et ne migre rien. Les octets se récupèrent avec `reader.cjs --file`.
4. Reprendre une écriture sans Obsidian après le retour arrière est une décision explicite de Mike, prise après la levée des suspensions dans la génération active. Ce n'est jamais un effet du retour arrière.

Si une condition manque, le retour arrière vers 075a457e réintroduit l'écriture du rouge documenté (`temoins\d-retour-rouge.test.cjs` : note `Allowed/Rollback.md` écrite pendant la suspension de N+1, journaux inchangés).

## Ce que le runbook d'activation doit contenir

- L'inventaire des instances du serveur sur la machine, avec, pour chacune, `OBSIDIAN_RUNTIME_MODE`, `MCP_WRITE_MODE`, `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES` et `MCP_TOOL_PROFILE`, relevés avant l'activation et de nouveau avant tout retour arrière.
- La procédure de retour arrière dans cet ordre : arrêter d'abord les instances en mode headless qui écrivent ; remettre leur configuration en `readonly`, ou retirer l'opt-in de publication ; puis seulement installer 075a457e.
- La porte de contrôle : rejouer `d-retour-arriere.test.cjs` (vert attendu) avec la configuration réelle de chaque instance, transposée sur un coffre de test. Une instance dont la configuration fait écrire le rouge documenté bloque le retour arrière.
- La mention que le retour arrière ne touche pas l'extension : revenir à un ancien prototype de l'extension (format 4 ou antérieur) reste hors contrat. Son exclusion est une précondition.
- La conservation : aucun fichier de journal n'est supprimé, ni pendant le retour arrière ni après. Les alertes ouvertes restent dans la génération qui les porte.
