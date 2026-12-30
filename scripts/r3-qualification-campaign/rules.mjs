// The rules of the R3 campaign, written down before it runs. This file is part of the judge's fingerprint: changing a rule
// makes every calibration and every campaign played with the former one worthless, so no rule can be adjusted afterwards.
// The texts are in French: the report prints them as they are, for the person who decides.

/** The owner's criterion (2026-12-03), laboratory half. */
export const SAVES = 3_000;

/** Minimum passages, on top of the random draw, each one counted only when it was really reached. */
export const MINIMUMS = { stop: 10, delete: 30, rename: 30, disk: 3, identical: 10, exchange: 5 };

/** The exact steps a random kill rarely hits: the product's own stop points (inert outside NODE_ENV=test). */
export const STOPS = [
  { name: "replace before_replace_dates", kind: "replace", env: { OPTIMIKE_TEST_R3_CRASH: "before_replace_dates" } },
  { name: "replace after_replace_prepare", kind: "replace", env: { OPTIMIKE_TEST_R3_CRASH: "after_replace_prepare" } },
  { name: "replace during_stage_write", kind: "replace", env: { OPTIMIKE_TEST_R3_CRASH: "during_stage_write" } },
  { name: "replace after_exchange", kind: "replace", env: { OPTIMIKE_TEST_R3_CRASH: "after_exchange" } },
  { name: "replace after_publication", kind: "replace", env: { OPTIMIKE_TEST_R3_CRASH: "after_publication" } },
  { name: "create after_prepare", kind: "create", env: { OPTIMIKE_TEST_R3_CRASH: "after_prepare" } },
  { name: "create stage_partial", kind: "create", env: { OPTIMIKE_TEST_HEADLESS_CREATE_CRASH: "stage_partial" } },
  { name: "create linking_recorded", kind: "create", env: { OPTIMIKE_TEST_HEADLESS_CREATE_CRASH: "linking_recorded" } },
  { name: "create after_link", kind: "create", env: { OPTIMIKE_TEST_HEADLESS_CREATE_CRASH: "after_link" } },
  { name: "person before exchange", kind: "replace", env: {}, intruder: true },
  { name: "person before exchange, then a stop", kind: "replace", env: { OPTIMIKE_TEST_R3_CRASH: "after_exchange" }, intruder: true },
];

/** Displaced versions whose alert is easily lost, doubled or misnamed. The same person's text displaced on two notes, then
 * once more on the first one after a person closed its alert; the same with an empty version, what a save in place leaves
 * between its truncation and its write; each time with a stop right after the exchange, so that the restart settles it.
 * Then: the next plan, not a recovery, settles the stopped one and displaces the same text again; a stop between the
 * alert and the settlement; the save journal refuses the displaced version for a while. */
export const EXCHANGES = { pair: "same text displaced on two notes", again: "same text displaced again, first alert closed", empty: "empty version displaced on two notes",
  next: "same text displaced again by the next plan, which settles the stopped one", recorded: "stop between the alert and the settlement", outage: "displaced version refused by the save journal, then recovered" };
/** How many of each: a displaced case costs one to two minutes of a loaded machine. */
export const leastOf = name => name === EXCHANGES.pair || name === EXCHANGES.again ? MINIMUMS.identical : MINIMUMS.exchange;
/** The stop point of `recorded`: the campaign's own (witness.mjs), unknown to the product. */
export const RECORDED = { kind: "replace", env: { OPTIMIKE_TEST_R3_CRASH: "r3_campaign_alert_recorded" }, intruder: true };

/** A real full disk (a small tmpfs filled to its last byte) at each place the server writes. */
export const DISK_CASES = ["journal/create", "journal/replace", "vault/create", "vault/replace", "state/create", "state/replace", "journal/person"];

/** Longest run of one launch, in minutes: a server that keeps suspending agents would otherwise keep it going for ever. */
export const MAX_MINUTES = 150;

/** The one unknown outcome the campaign can accept (PENDING below), and the one stop point where a creation may end as
 * "failed", the product's final but uncertified outcome. Neither counts among the recognised saves. */
export const PENDING_REASON = "save_journal_publication_pending";
export const FAILED_AT = "stop: create linking_recorded";
/** The two answers of an outage the campaign causes: the plan whose displaced version is not recorded yet, and any other
 * replacement, refused until it is. Admitted during that outage only (COUNTED_BY_EXCHANGE below). */
export const OUTAGE_REASONS = ["displaced_version_kept_on_disk", "headless_replace_previous_unsettled"];
/** Added on 2026-12-30, before the candidate was frozen (KILLED below): the reason of a creation killed too early. */
export const KILLED_REASON = "publication_private_file_unidentified";

/** Any of these stops the campaign at once: the cause is given back, nothing is counted further. */
export const BLOCKING = { unrecoverable: "sauvegarde irrécupérable", "altered-bytes": "octets altérés dans le magasin", unsignalled: "disparition non signalée", "misnamed-alert": "alerte au nom d’un autre plan", "duplicate-alert": "alerte en double", "outage-not-held": "plan réglé ou version effacée pendant une panne de capture", "outage-not-over": "réponse de panne de capture en dehors de la panne provoquée",
  "false-alert": "fausse alerte", "alert-not-shown": "alerte stockée mais non montrée", "false-success": "faux succès", "false-refusal": "faux refus",
  "foreign-bytes": "octets que personne n’a écrits", vanished: "note disparue", "reach-mismatch": "sauvegarde hors de portée non prévue", "failed-wrong-content": "création « failed » avec un contenu inattendu à sa place", "unproven-unknown": "issue inconnue sans preuve ni avis" };
/** A family of defects: its kind, and the cause when the judge names one. */
export const familyOf = violation => violation.cause ? violation.kind + ":" + violation.cause : violation.kind;
export const familyName = family => { const [kind, cause] = family.split(":"); return (BLOCKING[kind] ?? kind) + (cause === "displaced" ? " (version humaine déplacée)" : cause ? ` (${cause})` : ""); };

/** Printed at the top of every report. */
export const LIMITS = [
  "Une écriture par un programme qui gardait la note ouverte avant l’échange n’est pas testée.",
  "Le fichier d’attente (la version écartée, gardée à côté de la note) supprimé par un tiers pendant une panne du journal de sauvegardes n’est pas testé.",
  "Un dossier parent renommé pendant cette attente n’est pas testé.",
  "Les autres appareils sont simulés par des écritures sur un seul disque.",
  "Aucun vrai Obsidian Sync : une version d’un autre appareil jamais arrivée sur le serveur n’est pas testée.",
  "Aucun téléphone : les 300 sauvegardes réelles, dont 30 sur téléphone, restent à faire.",
  "Aucune capture dans Obsidian : l’extension du magasin de sauvegardes n’est pas lancée.",
  "Une alerte est vérifiée jusqu’à la réponse de l’outil seulement : rien ne prouve qu’une personne la voit.",
  "La restauration d’une version par une personne n’est pas jouée : le juge vérifie que les octets exacts sont là.",
  "Arrêt brutal de processus seulement : une coupure de courant n’est pas testée.",
];

export const OUT_OF_REACH = "Une sauvegarde est « hors de portée » seulement si les trois conditions sont vraies : une personne l’a écrite ; une personne l’a remplacée avant qu’un agent demande quoi que ce soit sur cette note ; le banc l’avait annoncée AVANT de l’écrire. Le serveur ne lit une note que lorsqu’un agent la demande ou l’a déjà écrite : il n’a eu aucune occasion de la voir. Dans un vrai coffre, c’est l’extension Obsidian qui la garde. Nombre attendu : une par manche complète. Toute autre sauvegarde perdue est une violation.";

export const DISPLACED = "Une version humaine déplacée par l’échange d’un agent exige une alerte ouverte, stockée et listée, qui nomme la note et l’empreinte de cette version humaine. Le reçu de l’agent, ou un avis qui ne cite que la version de l’agent, ne compte pas : c’est une disparition non signalée (décision du 30/12/2026).";

export const COUNTED_BY_EXCHANGE = "Chaque échange qui écarte une version humaine exige sa propre alerte : une alerte sur une note n’en couvre pas une autre, même avec les mêmes octets, et une alerte déjà fermée ne couvre pas un nouvel échange sur la même note. RÈGLE MODIFIÉE le 30/12/2026, avant le gel de la version candidate et après une relecture : ce n’est pas une règle d’origine. L’alerte doit aussi nommer le plan dont l’échange a écarté la version, et une même perte qui ouvre deux alertes est maintenant une violation. Une alerte manquante, en double, au nom d’un autre plan ou sur une autre note rend donc le verdict ROUGE, même sans octet perdu, dans toutes les manches. Avant, le nom du plan n’était pas vérifié et un doublon était seulement compté à part. Pendant une panne de capture du magasin, le plan ne doit pas être réglé et la version écartée doit rester à côté de la note ; le produit peut alors répondre displaced_version_kept_on_disk pour ce plan et headless_replace_previous_unsettled pour un autre remplacement. En dehors de cette panne, ces deux réponses sont une violation.";

export const NOT_REQUIRED = "Disparitions que le juge n’exige pas de signaler : une version d’agent remplacée par une écriture d’agent jamais confirmée, ou perdue puis remplacée encore avant que le serveur ait eu une occasion de la voir (2 secondes de repos, documentées). Leurs octets restent exigés ; seul leur nombre est donné ici. RÈGLE PRÉCISÉE le 30/12/2026, avant le gel de la version candidate, après un pilote rouge : ce n’est pas le texte d’origine. Cas vu sur 670ee358 : une version d’agent confirmée, réécrite sans confirmation avec toutes ses lignes, puis réécrite encore sans confirmation avec une partie de ses lignes en moins. Le serveur avait ouvert une alerte juste sur la version confirmée ; le juge ne regardait que l’écriture d’agent précédente et l’avait comptée comme une fausse alerte. Une alerte sur une version d’agent confirmée et non exigée est une fausse alerte, et le verdict est ROUGE, si la tête qu’elle cite (la version qui a pris sa place) garde toutes ses lignes ; elle est tolérée si cette tête en a perdu au moins une, et aussi, comptée à part, quand le banc ne connaît pas cette tête. Elle est tolérée aussi sur une version d’agent confirmée plus ancienne qui portait déjà les lignes perdues : le magasin signale une ligne sous la première version qui l’a portée. Aucune alerte exigée avant ne cesse de l’être.";

export const EARLIER_CHANGE = "RÈGLE PRÉCISÉE le 30/12/2026, après une campagne ROUGE sur la version candidate gelée b3ef4480 (153 sauvegardes, 0 perdue) : ce n’est pas le texte d’origine. Cas vu : une personne retire une ligne que deux versions d’agent confirmées portaient, le serveur ouvre une alerte juste qui cite cette ligne et la version qui l’a retirée, puis la personne enregistre encore sans rien retirer. Le juge ne comparait l’alerte qu’au dernier contenu de la note et comptait une disparition non signalée. Une alerte au nom d’une version d’agent plus ancienne compte maintenant si la tête qu’elle cite est l’un des changements qui ont retiré des lignes de cette version, et chaque ligne absente du dernier contenu doit être citée par une alerte ouverte dont la tête ne la contient plus. Une alerte absente, fermée, sans la ligne, ou dont la tête est un contenu d’avant la perte laisse le verdict ROUGE. Une perte signalée sous le nom exact de la version reste couverte par cette alerte, même si d’autres lignes partent ensuite.";

export const DATES = "RÉGLAGE AJOUTÉ le 30/12/2026, après la même campagne : le banc fait dater des notes par le serveur dans des champs aux noms choisis (created_at, updated_at), et le magasin de sauvegardes demande, dans son mode d’emploi, qu’on lui déclare ces noms (managedDateFields) quand ce ne sont pas ceux par défaut. Le banc ne le faisait pas : le magasin comptait la mise à jour normale de la date comme une disparition. Le banc le déclare maintenant. Sans ce réglage, une version écartée sur une note datée ouvre une alerte de trop : le contrôle dates-undeclared le montre, et le juge la compte comme une fausse alerte.";

export const PENDING = "Une écriture d’agent peut rester « inconnue » pour toujours quand une personne enregistre après l’échange et avant sa confirmation (motif save_journal_publication_pending). Elle n’est admise que si le registre du banc montre cette course : la version de l’agent lue sur le disque, puis la sauvegarde de la personne, avant la réponse. Le juge exige alors les octets exacts de l’agent et de la personne, et un avis ouvert, stocké et listé pour ce plan et cette note après un redémarrage du serveur ; une preuve absente est une violation. Elle ne compte pas dans les 3 000. Le même motif sans cette course, ou tout autre motif inconnu, donne INCOMPLET. C’est le cas de displaced_version_kept_on_disk (version écartée pas encore inscrite) : ce motif est normal pendant une panne provoquée par le banc ; l’acteur lève la panne ou libère le disque, puis demande recover ; s’il reste après, c’est une violation. « failed » n’est admis qu’au point d’arrêt « create linking_recorded », octets retrouvés, hors des 3 000 ; ailleurs, INCOMPLET, sauf la règle ajoutée ci-dessous. (Décision du 30/12/2026, avant tout résultat.)";

export const KILLED = "RÈGLE MODIFIÉE le 30/12/2026, avant le gel de la version candidate et après un pilote : ce n’est pas une règle d’origine. Cas vu sur b37da3ed (1 création sur 30 arrêtées brutalement) : arrêtée avant que son fichier privé soit identifié, une création finit en « failed » (motif publication_private_file_unidentified), réponse définitive et documentée du produit. Raison du changement : la règle d’origine donnait INCOMPLET pour une réponse honnête, sans perte. Elle est admise, hors des 3 000 et comptée à part, seulement si le registre du banc montre son propre arrêt brutal entre le départ et cette réponse, si les octets exacts sont retrouvés, et si l’emplacement visé est vide ou contient ces octets exacts, sans version humaine touchée. Octets introuvables ou autre contenu : violation. Sans arrêt brutal prouvé, ou pour tout autre motif : INCOMPLET. Le nombre est donné par rapport aux créations arrêtées.";

export const STOP_RULE = "Au premier défaut bloquant, la campagne s’arrête et rend sa cause. Tout correctif du serveur, du magasin ou du juge remet le compte à zéro. Si la même famille de défaut revient sur une version corrigée, le lanceur refuse de repartir, pilote compris : Mike arbitre. Une seule écriture à l’issue inconnue non admise, ou 2 h 30 dépassées, donnent INCOMPLET.";
