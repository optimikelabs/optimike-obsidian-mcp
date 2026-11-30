# Protocole d’écriture headless

Un serveur headless qui écrit exige un reçu Sync récent et réussi. Le
script exécute `ob sync-status --path <coffre> --json` avant et après la
synchronisation, vérifie le chemin local canonique et compare l’identité
de la configuration distante. Le reçu garde uniquement une empreinte de
cette identité. Utilisez un HOME par réplique. Le client stocke son état
par identifiant du coffre distant. Réutiliser un HOME pour un autre dossier
local peut reprendre cet état et annoncer une réussite trompeuse.
Un reçu v2 peut renseigner la lecture. Seul un reçu v3 lié autorise l’écriture.

Les patches du corps ou du frontmatter, le remplacement et la création de
note, ainsi qu’Operon vérifient le reçu avant de sceller l’intention, puis
de nouveau sous le verrou du coffre avant l’écriture. Un nouveau plan
refusé ne fournit aucune référence. Si le reçu expire entre le plan et
l’application, l’opération échoue avec `upstream_sync_write_blocked` avant
toute écriture. Relancez Sync et utilisez une nouvelle clé d’idempotence
pour soumettre un nouveau plan. La consultation du statut reste disponible.

Le délai maximal d’écriture peut être plus court que le seuil de fraîcheur
des lectures. Pendant une synchronisation, la provenance décrit le dernier
pull réussi. Les écritures attendent la fin du pull en cours, avec le motif
`pull_in_progress` si le pull précédent est encore assez récent.

Utilisez `OPTIMIKE_VAULT_TIMEZONE` pour Markdown et Operon. L’ancienne
variable `OPERON_TIMEZONE` fournit encore le fuseau avec un avertissement.
En cas de désaccord, l’opération renvoie `vault_timezone_conflict`.

## Confirmation et reprise

Markdown, les lignes de Bases, Operon, les déplacements et la corbeille
utilisent le même fichier de journal SQLite et le même verrou système pour
le coffre local. Le verrou se trouve à côté du coffre, quel que soit le dossier
d’état du serveur. Il refuse un autre journal configuré. Si le dossier parent
ne peut pas accueillir le verrou, l’écriture est refusée. Arrêtez les anciens serveurs
avant la mise à jour. Gardez l’ancien journal de déplacement pour l’audit
et terminez ses opérations pendantes à l’aide de l’ancienne version avant
démarrage. Pour conserver les références Markdown, pointez
`MCP_HEADLESS_GOVERNED_JOURNAL_PATH` vers l’ancien journal Markdown. Une
nouvelle installation stocke son journal hors du coffre dans l’état local.

Le moteur scelle les octets et empreintes avant et après pour chaque fichier.
Il vérifie tous les états initiaux sous verrou avant le premier effet.
Il synchronise sur disque les octets préparés avant publication, journalise
le début de l’effet et relit le fichier et le témoin. Après un arrêt, il
reprend le même plan à partir de l’état observé de chaque fichier. Le retour
arrière est une nouvelle transaction scellée qui vérifie les empreintes
après. Les outils de reprise du déplacement et de la corbeille le proposent
avec `action: "rollback"`.

Un processus externe peut observer chaque effet séparément, puis modifier un
fichier après confirmation. Un reçu frais indique une passe Sync récente.
Il ne bloque pas les écrivains externes. Si les octets déplacés ou relus
divergent, l’opération signale la divergence et le journal garde les preuves
disponibles. Windows continue à refuser un remplacement qui exige un échange
atomique. L’option d’absence transitoire reste réservée aux copies isolées.
Ne l’utilisez jamais avec une synchronisation bidirectionnelle active.

## Historique et vérification

Une écriture confirmée est perdue, dans un historique de test complet, si
une lecture disque ultérieure contredit l’empreinte finale et qu’aucune
écriture externe, suppression ou inversion confirmée ne l’explique. Le
vérificateur signale un écart ou un historique incomplet. Il ne déduit jamais
un événement Sync d’un écart inexpliqué et ne peut reconstruire les événements
d’un coffre ordinaire.

`scripts/test-vault-image-transaction.mjs` coupe le processus après chaque
étape disque instrumentée, rouvre le même journal et vérifie les octets,
le nettoyage et l’inversion. Un mutant retire le fsync du fichier et
simule la perte des octets encore en mémoire. Arrêter un processus ne suffit
pas à simuler une coupure électrique. Le modèle TLA+ explore deux fichiers,
les coupures, la reprise du verrou, les reçus périmés ou liés au mauvais
chemin, et les lectures, écritures et suppressions externes. La CI vérifie
les types, l’absence de perte confirmée inexpliquée, la cohérence de la
confirmation et la libération du verrou en état terminal. Une variante du
modèle doit trouver un contre-exemple si la condition de durabilité est retirée.
