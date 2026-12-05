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

// The release witness of the real corpus that the faults act on (its refusal at awaitsRelease triggers them).
export function saturationWitness(runnerDir) {
  const file = path.join(runnerDir, "corpus", "path-purge.purge.json");
  const w = JSON.parse(readFileSync(file, "utf8")).find(x => x.id === "purge-remplacement-verifie-sans-perte-31j");
  if (!w) throw new Error(`purge-remplacement-verifie-sans-perte-31j absent de ${file}`);
  return w;
}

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
