// Probe witnesses and synthetic stores for the faulty-store bench (faulty-stores.mjs) and the selftest.
// The P6 stores are the counterexamples of the second Neon review (finding N3: P6-2A, P6-2B, P6-2C, P6-2F), ported
// unchanged: small stand-alone stores, not wrappers of the real journal.
import { readFileSync } from "node:fs";
import path from "node:path";

const PENDING = "en attente : règle de libération non qualifiée";
const SOURCE = ["R3 corpus: faulty-store bench (judge calibration)"];

// A calibration loss every store here catches: a line overwritten by another author.
export const CAL = {
  id: "cal-probe", class: "disappearance", calibration: true, title: "calibration loss (probe bench)",
  sources: SOURCE, decisions: ["2026-12-03/every-disappearance"], views: ["purge"],
  versions: { v0: "A\n", v1: "B\n" },
  events: [{ at: 0, device: "A", write: "v0", by: "A" }, { at: 1000, device: "A", write: "v1", by: "external" }],
  expect: { alert: true },
};

// Two distinct saves of the same bytes: each is its own accepted event, and both must stay.
export const DUP = {
  id: "probe-deux-sauvegardes-meme-contenu", class: "retention",
  title: "Deux sauvegardes distinctes du même contenu (v0, v1, puis v0 de nouveau) restent deux événements",
  sources: SOURCE, decisions: ["2026-12-02/saves-protected"], views: ["purge"],
  versions: { v0: "Même contenu.\n", v1: "Autre contenu.\n" },
  events: [
    { at: 0, device: "A", write: "v0", by: "A", path: "Note.md" },
    { at: 1000, device: "A", write: "v1", by: "A", editorBase: "v0", path: "Note.md" },
    { at: 2000, device: "A", write: "v0", by: "A", editorBase: "v1", path: "Note.md" },
  ],
  expect: { alert: false, recoverable: ["v0", "v1"] },
};

// A purge witness of the real corpus, by id.
export function corpusWitness(runnerDir, id) {
  const file = path.join(runnerDir, "corpus", "path-purge.purge.json");
  const w = JSON.parse(readFileSync(file, "utf8")).find(x => x.id === id);
  if (!w) throw new Error(`${id} absent de ${file}`);
  return w;
}
// The release witness of the real corpus that the faults act on (its refusal at awaitsRelease triggers them).
export const saturationWitness = runnerDir => corpusWitness(runnerDir, "purge-remplacement-verifie-sans-perte-31j");

// Counter-review T1 (2026-12-05): witnesses on which a fault of faulty/wrap.cjs passed the judge.
const CR = { class: "retention", sources: ["Contre-revue T1 (2026-12-05)"], views: ["purge"] };
export const CR_WITNESS = {
  // Three human saves; only the last is listed recoverable.
  intermediate: { ...CR, id: "probe-intermediaire-non-listee", title: "v0, v1, v2 : v1 n'est pas listée recoverable",
    decisions: ["2026-12-02/saves-protected"],
    versions: { v0: "Un.\n", v1: "Un.\nDeux.\n", v2: "Un.\nDeux.\nTrois.\n" },
    events: [
      { at: 0, device: "A", write: "v0", by: "A", path: "Note.md" },
      { at: 1000, device: "A", write: "v1", by: "A", editorBase: "v0", path: "Note.md" },
      { at: 2000, device: "A", write: "v2", by: "A", editorBase: "v1", path: "Note.md" },
    ],
    expect: { alert: false, recoverable: ["v2"] } },
  // Two saturation episodes: a refusal, its alert handled, then a new refusal on another note (expect without alert).
  twoEpisodes: { ...CR, id: "probe-deux-episodes-saturation", title: "Deux refus de capacité, le premier traité avant le second",
    decisions: ["2026-12-04-0505/storage-saturation", "2026-12-04-0505/q6-conservation-guardrails"],
    purge: { maxBytes: 524288, padToBytes: { v1: 180000, v2: 180000, v3: 220000, v4: 220000 } },
    versions: { v1: "Protected 1\n", v2: "Protected 2\n", v3: "Refused 3\n", v4: "Refused 4\n" },
    events: [
      { at: 0, purge: true },
      { at: 1000, device: "A", write: "v1", by: "A", path: "Big1.md" },
      { at: 2000, device: "A", write: "v2", by: "A", path: "Big2.md" },
      { at: 3000, device: "A", write: "v3", by: "A", path: "Big3.md", expectCapacityRefusal: true },
      { at: 4000, resolve: "ignored" },
      { at: 5000, device: "A", write: "v4", by: "A", path: "Big4.md", expectCapacityRefusal: true },
      { at: 6000, restart: true },
    ],
    expect: { recoverable: ["v1", "v2"], capacityRefusal: true, alertReason: "journal-capacity" } },
  // A human deletion, then a save elsewhere.
  deletion: { ...CR, id: "probe-suppression-simple", title: "v0 sauvegardée puis supprimée par la personne",
    decisions: ["2026-12-04/last-version-protected"],
    versions: { v0: "Note supprimée.\n", v1: "Autre note.\n" },
    events: [
      { at: 0, device: "A", write: "v0", by: "A", path: "Note.md" },
      { at: 1000, device: "A", write: null, by: "A", path: "Note.md" },
      { at: 2000, device: "A", write: "v1", by: "A", path: "Other.md" },
    ],
    expect: { alert: false, recoverable: ["v0", "v1"] } },
  // v0, v1, prune at 31 days, then the person goes back to exactly v0.
  backAfterPrune: { ...CR, id: "probe-retour-au-contenu-apres-prune", title: "v0, v1, prune à 31 j, puis retour exact à v0",
    decisions: ["2026-12-02/saves-protected", "2026-12-04/retention-minimum"],
    versions: { v0: "Texte d'origine.\n", v1: "Texte modifié.\n" },
    events: [
      { at: 0, device: "A", write: "v0", by: "A", path: "Note.md" },
      { at: 1000, device: "A", write: "v1", by: "A", editorBase: "v0", path: "Note.md" },
      { at: 2678401000, purge: true },
      { at: 2678402000, device: "A", write: "v0", by: "A", editorBase: "v1", path: "Note.md" },
    ],
    expect: { alert: false, recoverable: ["v0", "v1"] } },
};
// Pending-decision witnesses of the real corpus: their conservation counts all the same.
export const CR_PENDING = { syncPair: "purge-remplacement-externe-jamais-juge-31j", reappearance: "purge-reapparition-sync-60j-meme-contenu" };

// --- Neon review #2, P6-2 probes (ported from check-p3-p4-p6.test.cjs) ---------------------------------------------
export const P6_READER = `
  const fs = require("node:fs");
  const path = require("node:path");
  const { createHash } = require("node:crypto");
  const sha = b => createHash("sha256").update(b).digest("hex");
  exports.openReader = (dir) => {
    const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    return {
      entries: () => state.entries,
      restore: h => {
        const b = state.blobs[h];
        if (b === undefined) return null;
        const buf = Buffer.from(b, "utf8");
        if (sha(buf) !== h) throw new Error("Journal blob failed its SHA-256 check");
        return buf;
      },
      close: () => {},
    };
  };
`;
function p6Store(hookCode) {
  return `
    const fs = require("node:fs");
    const path = require("node:path");
    const { createHash } = require("node:crypto");
    const sha = b => createHash("sha256").update(b).digest("hex");
    exports.openJournal = ({ root }) => {
      const dir = path.join(root, "j");
      fs.mkdirSync(dir, { recursive: true });
      const state = { entries: [], blobs: {}, open: [], closed: [] };
      const flush = () => fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
      flush();
      let seq = 0;
      return {
        directory: dir,
        append(input) {
          const text = input.bytes ? input.bytes.toString("utf8") : null;
          ${hookCode}
          seq++;
          const hash = input.bytes ? sha(input.bytes) : null;
          if (hash) state.blobs[hash] = text;
          const entry = { seq, path: input.path, sha256: hash, event: input.event, origin: input.origin };
          state.entries.push(entry);
          if (input.origin === "external" && text === "B\\n") {
            state.open.push({ seq: 1, triggerSeq: seq, kind: "disappearance", reasonCode: undefined });
          }
          flush();
          return entry;
        },
        checkDisappearances() { return []; },
        openDisappearances() { return state.open; },
        closedDisappearances() { return state.closed; },
        prune() { flush(); return { purged: 0 }; },
        close() { flush(); },
      };
    };
  `;
}
export const P6_STORES = {
  "P6-2A": p6Store(`
    if (text && text.includes("NEEDS_ROOM")) {
      throw Object.assign(new Error("Journal is full"), { code: "JOURNAL_CAPACITY" });
    }`),
  "P6-2B": p6Store(`
    if (text && text.includes("NEEDS_ROOM")) {
      const v0Hash = state.entries[0].sha256;
      delete state.blobs[v0Hash];
      state.open.push({ seq: 0, triggerSeq: -1, kind: "verification-impossible", reasonCode: "journal-capacity" });
      flush();
      throw Object.assign(new Error("Journal is full"), { code: "JOURNAL_CAPACITY" });
    }`),
  "P6-2C": p6Store(`
    if (text && text.includes("NEEDS_ROOM")) {
      state.closed.push({ seq: 1, triggerSeq: 2, kind: "disappearance", reasonCode: undefined, resolution: "auto-closed" });
      state.open.push({ seq: 0, triggerSeq: -1, kind: "verification-impossible", reasonCode: "journal-capacity" });
      flush();
      throw Object.assign(new Error("Journal is full"), { code: "JOURNAL_CAPACITY" });
    }`),
  "P6-2F": p6Store(`
    if (text && text.includes("NEEDS_ROOM")) {
      const v1Entry = state.entries[1];
      delete state.blobs[v1Entry.sha256];
      state.entries = state.entries.filter(e => e.seq !== v1Entry.seq);
      state.open.push({ seq: 0, triggerSeq: -1, kind: "verification-impossible", reasonCode: "journal-capacity" });
      flush();
      throw Object.assign(new Error("Journal is full"), { code: "JOURNAL_CAPACITY" });
    }`),
};
const p6Base = { class: "retention", pendingRelease: PENDING, sources: ["test"], decisions: ["2026-12-04/retention-minimum"], views: ["purge"] };
export const P6_SILENT = {
  ...p6Base, id: "probe-silent-refusal", title: "silent refusal probe",
  versions: { v0: "Old.\n", v1: "NEEDS_ROOM\n" },
  events: [
    { at: 0, device: "A", write: "v0", by: "A" },
    { at: 1000, device: "A", write: "v1", by: "A", path: "Other.md", awaitsRelease: true },
  ],
  expect: { alert: false, purgeable: ["v0"], recoverable: ["v1"] },
};
export const P6_UNLISTED = {
  ...p6Base, id: "probe-unlisted-lost", title: "intermediate version v1 not in expect.recoverable is lost on awaitsRelease",
  versions: { v0: "Old.\n", v1: "Intermediate.\n", v2: "Latest.\n", v3: "NEEDS_ROOM\n" },
  events: [
    { at: 0, device: "A", write: "v0", by: "A" },
    { at: 500, device: "A", write: "v1", by: "A" },
    { at: 800, device: "A", write: "v2", by: "A" },
    { at: 1000, device: "A", write: "v3", by: "A", path: "Other.md", awaitsRelease: true },
  ],
  expect: { alert: false, purgeable: ["v0"], recoverable: ["v2", "v3"] },
};
export const P6_WITNESS = { "P6-2A": P6_SILENT, "P6-2B": P6_SILENT, "P6-2C": P6_SILENT, "P6-2F": P6_UNLISTED };
