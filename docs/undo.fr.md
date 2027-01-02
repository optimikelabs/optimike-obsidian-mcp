# Annuler un changement

Un agent peut défaire un changement fait par ce serveur : une modification, une création, une suppression, un renommage ou un déplacement. L’ancien texte revient à l’octet près, et une annulation n’écrase jamais ce qui a été écrit depuis.

Cela ne touche ni à l’historique d’Obsidian (Ctrl+Z) ni à la récupération de fichiers.

## Les trois outils

| Outil | Ce qu’il fait |
| --- | --- |
| `obsidian_undo_status` | Sans `planRef` : les changements récents faits par ce serveur, du plus récent au plus ancien, et si chacun peut être annulé. Avec `planRef` : où en est cette annulation, étape par étape. Lecture seule. |
| `obsidian_undo_plan` | Montre ce que ferait l’annulation, étape par étape. N’écrit rien. Prend le `planRef` du changement, ou un `changeRef` de la liste. |
| `obsidian_undo_apply` | Exécute l’annulation prévisualisée. Si elle s’arrête ou si la réponse se perd, rappeler avec les mêmes arguments : une étape finie n’est jamais refaite. |

L’aperçu donne dans `affectedPaths` chaque note que l’annulation déplace ou écrit, et chaque fichier qui cite une note qui retourne à sa place, ou par un lien court une autre note du même nom, car Obsidian réparera ces liens. Les règles du coffre et les dossiers interdits s’appliquent à tous. Au-delà de 50, la réponse donne les 10 premiers et leur nombre dans `affectedPathsTotal` ; au-delà de 50 étapes, `steps` garde les notes qui se déplacent et les étapes qui ont quelque chose à dire, à côté de `stepsTotal` et `stepsDone`. Les listes de notes à regarder sont toujours entières : `linksRepairedOnly`, `linksNotRepaired`, `emptyNotesFilled`, `notesLeftEmpty`, `changedSince`, et `sameNamePaths`, donnée quand `affectedPaths` est coupée, qui nomme les fichiers qui ne citent pas une note déplacée mais une autre du même nom. Les autres listes sont coupées de la même façon, avec un `Total`.

Un aperçu reste valable 24 heures. Chaque étape passe par les mêmes opérations gouvernées qu’une écriture ordinaire, avec les mêmes contrôles et les mêmes reçus.

Une annulation est aussi un changement. Pour rétablir ce qui a été annulé, annuler l’annulation : donner sa référence comme `changeRef` (le `planRef` de l’annulation, `redoRef` dans un refus, ou le `changeRef` du changement de sorte `undo` dans la liste). Chaque note redit exactement ce qu’elle disait avant l’annulation. Quand Obsidian s’était fermé au milieu du déplacement que vous rétablissez, cela comprend les liens qu’il n’avait pas réparés alors ; seule une note qu’il avait laissée vide n’est pas vidée à nouveau.

Une annulation qui a elle-même été annulée ne peut plus être rappelée, même si elle était restée inachevée : rien n’est écrit, et le refus (`undo_already_undone`) donne le `changeRef` pour demander l’aperçu d’une nouvelle annulation.

« Annule » dit deux fois ne ramène pas l’erreur : quand le seul changement restant est une annulation, la liste répond `ask_person` au lieu de la proposer. Un agent qui prend toujours le premier changement de la liste tournerait en rond.

La liste marque par `thisConnection` les changements faits par la connexion qui demande. Quand plusieurs changements correspondent à la demande, l’agent reçoit la consigne de demander à la personne. Un appelant dont l’identité n’est pas vérifiée n’a pas cette marque.

## Ce qui revient

| Changement | Son annulation |
| --- | --- |
| Modification (`obsidian_text_patch_*`, `obsidian_frontmatter_patch_*`, `obsidian_note_replace_*`, `bases_rows_patch_*`) | L’ancien texte, exactement. |
| Création (`obsidian_note_create_*`) | La note part à la corbeille choisie dans Obsidian. Les liens vers elle ne mèneront plus nulle part ; l’aperçu donne les notes qui la citent à ce moment-là. Un lien écrit entre l’aperçu et l’annulation ne mènera plus nulle part non plus, sans avoir été annoncé. |
| Suppression (`obsidian_note_delete_*`) | La note est réécrite à sa place avec son texte exact. Les dates du fichier sont nouvelles, et la copie reste dans la corbeille. |
| Renommage ou déplacement (`obsidian_note_move_*`) | La note retourne à sa place. Les notes dont Obsidian avait réécrit les liens, et celles qui avaient un lien vers le nouveau nom avant qu’une note le porte, retrouvent leur ancien texte exact, si personne ne les a changées depuis. Cela comprend les commentaires et les espaces qu’Obsidian retire quand il répare un lien dans les propriétés. Sinon leur texte est gardé, avec les liens réparés par Obsidian, et `linksRepairedOnly` les nomme. Un commentaire ajouté dans les propriétés depuis le déplacement ne survit pas si Obsidian y répare un lien. |
| Plusieurs notes déplacées avec un seul plan | Tout le lot avec son `planRef`, ou une seule note avec le `planRef` de son étape. Les dossiers créés par le déplacement restent. Un Canvas qui montre ces notes retrouve ses chemins, mais Obsidian le réécrit ; il figure dans `linksRepairedOnly` quand il n’est pas identique. |

Non couverts : les tâches Operon, les fichiers Base (vues, filtres, formules), les Canvas, les pièces jointes, les lots de tags et les outils directs (`obsidian_update_note`, `obsidian_delete_note`, etc.). Ces écritures apparaissent quand même dans la liste, marquées impossibles à annuler, pour que « annule ce que tu viens de faire » ne vise jamais un changement plus ancien. Une case cochée avec `obsidian_text_patch_*` est une modification : elle s’annule.

## Quand il refuse

Un aperçu refusé n’écrit rien.

| Raison | Sens |
| --- | --- |
| `undo_note_changed` | La note a changé depuis. `laterChanges` nomme les changements suivants faits par ce serveur ; les annuler d’abord. |
| `undo_path_taken` | Une autre note occupe le chemin d’origine. |
| `undo_note_missing` | La note n’est plus là où le changement l’avait laissée. |
| `undo_folder_missing` | Le dossier d’origine n’existe plus. Le recréer, puis refaire l’aperçu. |
| `undo_permission_missing` | Un réglage est coupé ; la réponse le nomme. |
| `undo_text_expired` | L’ancien texte a été effacé (âge ou taille). |
| `undo_note_too_large` | La note supprimée dépassait 2 Mio : son texte n’a pas été gardé. |
| `undo_not_recorded` | L’outil n’est pas couvert, ou le changement date d’avant cette fonction. |
| `undo_origin_uncertain` | On ne sait pas si le changement a été écrit. Lire d’abord son propre état. Un déplacement qu’Obsidian faisait quand il s’est fermé s’annule si la note est à son nouveau chemin, même si quelqu’un y a écrit depuis. Si la note trouvée là n’a plus toutes ses lignes, le refus donne `path` et `newPath` : demander à la personne et, si c’est bien cette note, la remettre à sa place avec `obsidian_note_move_plan`. Son nouveau texte reste. |
| `undo_already_undone` | Déjà annulé, en tout ou en partie. `redoRef` permet de le rétablir. Quand `planRef` est donné aussi, cette annulation a commencé et n’est pas finie : `obsidian_undo_apply` avec ce `planRef` et n’importe quel `idempotencyKey` la termine, même depuis une autre conversation. La liste la marque `unfinished`. |
| `undo_requires_obsidian` | Obsidian ne répond pas. La liste marche quand même. |
| `undo_bridge_update_required` | Rendre une note supprimée demande un Atomic Write Bridge plus récent. |

L’annulation d’un déplacement a deux autres refus : `move_neighborhood_limit` (plus de 200 fichiers citent la note déplacée, ou plus de 16 avec un Atomic Write Bridge d’avant la 0.12.0) et `denied_folder` (l’un d’eux est dans un dossier fermé). Le plan du déplacement prévient du premier avec `undo_will_be_refused`, quand des liens demandent déjà le nouveau nom. Il ne dit rien du second, connu seulement au moment d’annuler.

Annuler d’abord le changement le plus récent. Si une note qui cite la note déplacée a été corrigée après le déplacement, annuler le déplacement en premier fonctionne, mais cette correction ne peut plus être annulée ensuite (`undo_note_changed`) : rien n’est écrasé.

Si un lien vers une note qui retourne à sa place est écrit après l’aperçu, dans un fichier que l’aperçu ne donnait pas, l’annulation s’arrête à cette note avec `move_unannounced_file`. `blockingPath` nomme le fichier, qui n’est pas touché. Si aucune étape n’est faite, refaire l’aperçu avec un nouvel `idempotencyKey`. Si des étapes sont faites, annuler cette annulation, puis refaire l’aperçu de la première ; ou retirer le lien et rappeler `obsidian_undo_apply`.

Les dates tenues à jour par un plugin de dates pris en charge ne comptent pas comme un changement. Quand ce plugin enregistre sa date, Obsidian réécrit tout l’en-tête de la note et retire les commentaires et la mise en forme de ses propriétés. Cela ne bloque pas non plus une annulation, mais le plugin recommence après elle : l’aperçu prévient avec `header_reformatted_by_date_plugin`, et le résultat nomme ces notes dans `headersReformatted` au lieu de les compter dans `exactNotes`. Une note sans date de création s’annule comme les autres.

**Une note vide retrouve son texte.** Quand Obsidian se ferme pendant qu’il écrit, il peut laisser une note vide ; la personne peut aussi l’avoir vidée. Rien sur le disque ne distingue les deux, et une note vide ne contient rien à perdre : l’annulation remet donc le texte gardé. Elle le dit toujours : `empty_notes_get_text_back` nomme ces notes dans l’aperçu quand elles sont déjà vides, et `emptyNotesFilled` les nomme dans la réponse finale. Seuls un déplacement, une annulation ou un lot pendant lesquels Obsidian s’est fermé font cela. Une note que l’IA a vidée elle-même par ce serveur reste vide, et `linksRepairedOnly` la nomme. Toute autre note vide dont le serveur garde encore l’ancien texte est laissée vide et nommée dans `notesLeftEmpty`, avec où chercher ce texte : la personne l’a vidée, ou Obsidian s’est fermé pendant qu’une annulation ou un rétablissement l’écrivait, et cette opération a été elle-même annulée au lieu d’être finie.

Une annulation coupée par un arrêt brutal peut attendre jusqu’à 30 secondes avant de reprendre. Elle ne reprend que si plus rien de la première tentative ne peut arriver dans le coffre. Quand Obsidian s’est fermé pendant le renommage lui-même, le même appel rend à chaque note son texte gardé, qu’Obsidian l’ait déjà réparée ou non. Aucun lien n’est deviné. Dans une note que quelqu’un a changée entre-temps, ou qui cite la note déplacée depuis peu, seul un lien qui ne mène nulle part et ne peut désigner aucune autre note est réparé ; quand un nom est partagé, rien n’est écrit et `linksNotRepaired` nomme la note, à vérifier. Un cas ne demande rien à deviner : l’arrêt est arrivé avant que le déplacement répare la note, quelqu’un y a écrit ensuite, et ses liens étaient encore écrits comme dans le texte gardé au début de l’annulation. Si l’annulation amène Obsidian à écrire l’un d’eux en entier, pour une autre note du même nom, il est réécrit comme avant. Un lien vers cette autre note déjà là au début de l’annulation reste : quelqu’un l’a peut-être choisi. Une fois toutes les étapes faites, chaque note est relue : une note qui n’a pas son texte gardé est toujours nommée, et celle dont un lien ne mène plus où mène celui du texte gardé est dans `linksNotRepaired`, jamais dans `linksRepairedOnly`. Tant qu’elles ne sont pas relues, l’annulation n’est pas finie : l’état reste `in_progress`, et `obsidian_undo_apply` avec les mêmes arguments la termine. Tant qu’une écriture peut encore arriver, l’étape reste `uncertain`, et rien n’est annoncé comme fait : rappeler quand Obsidian répond.

**Quelqu’un a touché une note entre l’arrêt et l’appel suivant.** Ce qu’il a fait reste, et l’annulation va jusqu’au bout. `changedSince` nomme chaque note changée, renommée ou supprimée entre-temps : elle est laissée comme elle est, et n’a peut-être pas son ancien texte. Deux notes arrêtent quand même l’annulation, avec `undo_note_missing` et `nextAction: ask_person`, car seule la personne sait où elles sont :

- la note à déplacer. C’est aussi la réponse quand la note trouvée au nouveau chemin n’a plus toutes ses lignes : c’est peut-être une autre note. Une fois remise au chemin de son étape, rappeler `obsidian_undo_apply` avec les mêmes arguments. Si la personne dit que la note au nouveau chemin est bien celle-là, récrite, la remettre d’abord au chemin de son étape avec `obsidian_note_move_plan`, puis redemander l’aperçu comme la réponse l’indique : son nouveau texte reste ;
- la note à mettre à la corbeille. Une suppression n’est annoncée comme faite que si le Bridge la confirme : regarder dans le coffre et dans la corbeille, il n’y a plus rien d’autre à faire.

Quand la note à déplacer a changé depuis l’aperçu, l’étape est refusée avec `undo_note_changed` et `nextAction: plan` : redemander l’aperçu, ou, si des étapes sont faites, annuler d’abord cette annulation.

## Autorisations

Une annulation demande les autorisations de ce qu’elle fait :

| Pour annuler | Réglage d’Atomic Write Bridge |
| --- | --- |
| Une modification | **Autoriser les écritures atomiques** |
| Une création | **Autoriser les suppressions gouvernées de notes**, car l’annuler met la note à la corbeille. Ce réglage autorise aussi les suppressions ailleurs dans le coffre. |
| Une suppression | **Autoriser la création exclusive de notes** |
| Un renommage ou un déplacement | **Autoriser les déplacements natifs gouvernés** et **Autoriser les écritures atomiques** |

Déplacer, supprimer ou rendre une note demande aussi `MCP_WRITE_MODE=full`. Si le coffre a des consignes de dossier (`AGENTS.md`), elles doivent avoir été lues pour chaque note touchée, comme pour toute écriture.

Quand une autorisation manque, rien n’est changé : la réponse nomme le réglage et dit où le trouver. Vous seul pouvez l’activer.

## Où sont gardés les anciens textes

Avant chaque écriture couverte, le serveur garde le texte qui va être remplacé. S’il ne peut pas parce qu’un autre programme tient le fichier, l’écriture est refusée avec `undo_capture_failed` et rien ne change dans le coffre. La suppression d’une note de plus de 2 Mio continue, et son reçu dit qu’elle ne pourra pas être annulée.

| Réglage | Défaut | Effet |
| --- | --- | --- |
| `MCP_OBSIDIAN_UNDO_RETENTION_DAYS` | `30` | Jours pendant lesquels un ancien texte est gardé. `0` n’en garde aucun, efface ceux déjà gardés et retire les trois outils. |
| `MCP_OBSIDIAN_UNDO_MAX_MB` | `200` | Taille maximale des textes gardés. Les plus anciens partent d’abord. |

Un réglage laissé vide compte comme absent : la valeur par défaut s’applique.

Les textes vivent dans un fichier SQLite, hors du coffre, à côté du journal des opérations : `obsidian-undo-….sqlite`, dans `%LOCALAPPDATA%\optimike-obsidian-mcp` sous Windows ou `~/.local/state/optimike-obsidian-mcp` ailleurs. Avec un `MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH` personnalisé, le fichier prend ce nom suivi de `-undo`. Plusieurs serveurs qui partagent un journal partagent ce fichier.

Le serveur écrit le chemin exact sur stderr au démarrage, et `obsidian_runtime_status` rappelle combien de temps les textes sont gardés (`previousTexts`).

Ils sont compressés, **pas chiffrés** : qui peut lire ce fichier peut lire l’ancienne version de vos notes, y compris d’une note supprimée pour de bon, corbeille vidée. Le garder sur cette machine, hors des dossiers synchronisés et des sauvegardes partagées.

- **Tout effacer.** Mettre la durée à `0` pour chaque serveur qui utilise ce fichier, puis les redémarrer. Ou les arrêter et supprimer tous les fichiers dont le nom commence par `obsidian-undo-` (ou par le nom de votre journal suivi de `-undo`).
- **Après une désinstallation.** Retirer le serveur de votre client, ou son paquet npm, n’efface rien : ces fichiers restent, et le journal des opérations aussi. Les effacer d’abord comme ci-dessus, ou supprimer le dossier.
- **Sans Obsidian.** Un serveur lancé en mode headless n’efface pas les textes gardés auparavant. Ils partent quand un serveur relié à Obsidian tourne de nouveau, ou quand vous supprimez les fichiers.
- **Sauvegardes.** Time Machine copie ce dossier avec le reste du dossier personnel : un texte effacé ici peut rester dans une sauvegarde plus ancienne. Pour l’exclure : `tmutil addexclusion ~/.local/state/optimike-obsidian-mcp`. Toute autre sauvegarde du dossier personnel fait de même.

### Quand le disque est plein ou le fichier abîmé

- **Disque plein.** Toute écriture gouvernée est refusée avec `disk_full` quand le serveur ne peut plus écrire ses propres fichiers, annulation active ou non : rien n’a été écrit dans le coffre. Si le disque se remplit juste après l’écriture, la réponse est `disk_full_after_write`, ou un reçu inachevé : libérer de la place, puis lire l’état de l’opération. Un serveur ne peut pas démarrer sur un disque plein ; stderr nomme la cause.
- **Fichier abîmé.** Le serveur le rouvre, et si le dommage est toujours là, il commence un nouveau fichier à côté (`….sqlite.r2`). Votre écriture passe. Sa réponse et la liste portent un `undoNotice` : les changements d’avant ne sont plus annulables. Le fichier abîmé est effacé quand ses textes ont dépassé la durée de garde, ou au démarrage suivant quand [un dossier est interdit à l’IA](#avec-un-dossier-interdit-à-lia). Un lot de déplacements en cours est expliqué dans [native note move](native-note-move-m3.md#several-notes-behind-one-plan).

### Avec un dossier interdit à l’IA

[`OBSIDIAN_DENIED_FOLDERS`](denied-folders.fr.md) ferme aussi ce que l’annulation a gardé.

- **Quand le serveur démarre avec ce réglage**, il oublie chaque texte, chaque changement et chaque plan de ces dossiers. Rouvrir le dossier plus tard ne les ramène pas : ces changements ne sont plus annulables.
- **Les changements de ces notes ne sont pas listés**, et en demander un donne `undo_not_recorded`, comme pour un changement jamais enregistré. Un lot ou une annulation qui touche aussi une note fermée ne peut plus être lu ni repris.
- **Une note supprimée qui contient `<%` n’est pas rendue** (`denied_folders_template_code`) : la rendre crée une note, et Templater pourrait l’exécuter. La sortir de la corbeille dans Obsidian.
- **Un fichier abîmé part tout de suite**, sans attendre la durée de garde, car il peut contenir des textes que le serveur ne sait plus retrouver. Si un autre serveur le tient, celui-ci réessaie chaque heure. L’`undoNotice` reste affiché pendant la durée de garde. Il n’y a alors plus rien à réparer à la main.
- **Ce n’est pas un effacement sécurisé.** Les fichiers sont supprimés, pas réécrits : un SSD, une sauvegarde Time Machine ou un instantané peut garder une copie plus ancienne. Pour un texte qui doit disparaître, il faut effacer cette copie aussi.

## Où c’est disponible

Avec Obsidian ouvert (`live`, ou `hybrid` quand son API répond), dans les profils `standard`, `authoring`, `operational` et `full`. Les modes headless ne gardent aucun ancien texte et ne proposent pas ces outils. En `headless-guarded` et `headless-filesystem`, `obsidian_search_replace` écrit directement, sans plan, et ne s’annule pas.
