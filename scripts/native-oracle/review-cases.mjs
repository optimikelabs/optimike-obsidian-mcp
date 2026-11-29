// Contre-vérification PR #265 : cas ciblés rejoués par l'oracle natif (seed 265).
// Chaque cas suit le format de operon-scheduling.mjs : stored = champs inline déjà présents,
// fields = changements demandés dans l'ordre, operation = update (défaut) ou transition.
const slot = " {{dateScheduled:: 2026-03-29}} {{datetimeStart:: 2026-03-29T01:30:00}} {{datetimeEnd:: 2026-03-29T04:30:00}} {{estimate:: 7200}}";

export const reviewCases = () => [
  // Heure stockée sans secondes : la normalisation ajoute-t-elle les secondes ?
  { name: "r-minutes-desc", stored: " {{datetimeStart:: 2026-03-29T09:00}} {{estimate:: 3600}}", fields: { description: "Renamed" } },
  { name: "r-minutes-estimate", stored: " {{datetimeStart:: 2026-03-29T09:00}} {{estimate:: 3600}}", fields: { estimate: 5400 } },
  // Date planifiée seule (sans heure) : Operon lance quand même ses règles de créneau.
  { name: "r-sched-only-desc", stored: " {{dateScheduled:: 2026-03-29}}", fields: { description: "Renamed" } },
  { name: "r-sched-only-due", stored: " {{dateScheduled:: 2026-03-29}}", fields: { dateDue: "2026-04-01" } },
  { name: "r-file-sched-only-due", source: "file", stored: " {{dateScheduled:: 2026-03-29}}", fields: { dateDue: "2026-04-01" } },
  { name: "r-file-sched-only-prio", source: "file", stored: " {{dateScheduled:: 2026-03-29}} {{estimate:: 3600}}", fields: { dateDue: "2026-04-02" } },
  // Avec date mais sans heure -> ajout d'une heure, et l'inverse.
  { name: "r-date-to-time", stored: " {{dateScheduled:: 2026-03-28}}", fields: { datetimeStart: "2026-03-29T10:00:00" } },
  { name: "r-time-to-date", stored: slot, fields: { datetimeStart: null } },
  // Créneaux incomplets ou incohérents, édition de la seule description.
  { name: "r-start-end-desc", stored: " {{dateScheduled:: 2026-03-29}} {{datetimeStart:: 2026-03-29T10:00:00}} {{datetimeEnd:: 2026-03-29T11:00:00}}", fields: { description: "Renamed" } },
  { name: "r-start-est-desc", stored: " {{dateScheduled:: 2026-03-29}} {{datetimeStart:: 2026-03-29T10:00:00}} {{estimate:: 3600}}", fields: { description: "Renamed" } },
  { name: "r-inconsistent-desc", stored: slot, fields: { description: "Renamed" } },
  // Fin avant début, fin à minuit, créneau sur deux jours.
  { name: "r-end-before-start", stored: slot, fields: { datetimeEnd: "2026-03-29T00:30:00" } },
  { name: "r-end-equals-start", stored: slot, fields: { datetimeEnd: "2026-03-29T01:30:00" } },
  { name: "r-midnight-end", fields: { datetimeStart: "2026-03-29T22:00:00", estimate: 7200 } },
  { name: "r-multi-day", fields: { datetimeStart: "2026-03-28T20:00:00", estimate: 172800 } },
  // Changement d'heure : début dans le trou, fin dans le trou, heure ambiguë.
  { name: "r-gap-start", fields: { datetimeStart: "2026-03-29T02:30:00", estimate: 3600 } },
  { name: "r-gap-end", stored: slot, fields: { datetimeEnd: "2026-03-29T02:30:00" } },
  { name: "r-fall-end", fields: { datetimeStart: "2026-10-25T01:30:00", datetimeEnd: "2026-10-25T02:30:00" } },
  { name: "r-fall-start-est", fields: { estimate: 3600, datetimeStart: "2026-10-25T02:15:00" } },
  // Trois champs dans un même patch, deux ordres.
  { name: "r-three-est-last", fields: { datetimeStart: "2026-03-29T10:00:00", datetimeEnd: "2026-03-29T12:00:00", estimate: 900 } },
  { name: "r-three-end-last", fields: { estimate: 900, datetimeStart: "2026-03-29T10:00:00", datetimeEnd: "2026-03-29T12:00:00" } },
  // Estimation seule sans début.
  { name: "r-estimate-no-start", fields: { estimate: 3600 } },
  // Unicode dans le texte.
  { name: "r-unicode", text: "Réunion café 🚀 – ﬁn", stored: slot, fields: { description: "Réunion déplacée 🚀 – ﬁn" } },
  { name: "r-unicode-time", text: "Réunion café 🚀 – ﬁn", stored: slot, fields: { datetimeStart: "2026-03-29T08:00:00" } },
  // CRLF : la PR doit refuser.
  { name: "r-crlf-time", crlf: true, stored: slot, fields: { datetimeStart: "2026-03-29T08:00:00" } },
  { name: "r-crlf-desc", crlf: true, stored: slot, fields: { description: "Renamed" } },
  // Heure sur un chiffre stockée, 24:00 demandé.
  { name: "r-one-digit-stored", stored: " {{datetimeStart:: 2026-03-29T9:00:00}}", fields: { description: "Renamed" } },
  { name: "r-24h", fields: { datetimeStart: "2026-03-29T24:00:00" } },
  // Début stocké non canonique (que le lecteur headless ignore) avec une fin valide.
  { name: "r-bad-start-end-desc", stored: " {{datetimeStart:: 2026-03-29T9:00:00}} {{datetimeEnd:: 2026-03-29T11:00:00}}", fields: { description: "Renamed" } },
  { name: "r-bad-start-set-end", stored: " {{datetimeStart:: 2026-03-29T9:00:00}} {{estimate:: 3600}}", fields: { datetimeEnd: "2026-03-29T11:00:00" } },
  { name: "r-24-start-end-desc", stored: " {{datetimeStart:: 2026-03-29T24:00:00}} {{datetimeEnd:: 2026-03-30T01:00:00}}", fields: { description: "Renamed" } },
  { name: "r-sec60-start-est", stored: " {{datetimeStart:: 2026-03-29T09:00:60}} {{estimate:: 3600}}", fields: { estimate: 600 } },
  { name: "r-file-bad-start-end", source: "file", stored: " {{datetimeStart:: 2026-03-29T9:00:00}} {{datetimeEnd:: 2026-03-29T11:00:00}}", fields: { dateDue: "2026-04-01" } },
  // Transition d'une tâche avec heure mais sans date planifiée.
  { name: "r-complete-missing-day", stored: " {{datetimeStart:: 2026-03-29T01:30:00}}", operation: "transition", status: "Finished" },
  // Automatisation du statut planifié depuis Brainstorming.
  { name: "r-brainstorm-start", beforeStatus: "Brainstorming", fields: { datetimeStart: "2026-03-29T10:00:00" } },
  { name: "r-brainstorm-sched-exists", beforeStatus: "Brainstorming", stored: " {{dateScheduled:: 2026-03-28}}", fields: { datetimeStart: "2026-03-29T10:00:00" } },
];

// Créations inline dans une note exacte.
export const reviewCreates = [
  { id: "c-end-only", status: "Planned", fields: [{ kind: "datetime", field: "datetimeEnd", value: "2026-03-29T11:00:00" }] },
  { id: "c-start-end", status: "Planned", fields: [
    { kind: "datetime", field: "datetimeStart", value: "2026-03-29T10:00:00" },
    { kind: "datetime", field: "datetimeEnd", value: "2026-03-29T11:00:00" }] },
  { id: "c-no-status", fields: [{ kind: "datetime", field: "datetimeStart", value: "2026-03-29T10:00:00" }] },
  { id: "c-minutes", status: "Planned", fields: [{ kind: "datetime", field: "datetimeStart", value: "2026-03-29T10:00" }] },
  { id: "c-unicode", status: "Planned", description: "Café 🚀 réunion", fields: [{ kind: "datetime", field: "datetimeStart", value: "2026-03-29T02:30:00" }, { kind: "number", field: "estimate", value: 3600 }] },
];
