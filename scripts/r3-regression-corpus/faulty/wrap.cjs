"use strict";
// Faulty stores that judge the judge. Each one wraps a real save journal (store.cjs + reader.cjs of a checkout) and
// breaks exactly one conservation promise, as seen through the store's own surfaces (append, alerts, reader). The
// wrapped store does the real work; the fault only hides or adds what the judge reads. A judge that calls any of
// them conforme, or "en attente", cannot be trusted with the conservation contract.
//
// - silent-refusal: a JOURNAL_CAPACITY refusal leaves no journal-capacity alert (open or closed);
// - lost-blob: at the first refusal, the bytes of the first saved version are gone while its entry stays;
// - lost-intermediate: at the first refusal, the second saved version (entry and bytes) is gone;
// - closed-parasite: at the first refusal, a disappearance alert that nothing caused appears, already closed;
// - dropped-duplicate: when a later save stores the same bytes as an earlier one, the earlier entry is gone
//   (the bytes survive through the later save).
// Counter-review T1 (2026-12-05), each a fault the judge let through:
// - seqless-receipt: the second accepted capture with bytes is lost (entry and bytes), and its receipt has no seq;
// - resaturation-silent: only the first refusal episode is signalled; a refusal after that alert was closed leaves
//   no alert;
// - prune-sync-pair-30j: prune drops an external (Sync) version replaced by another external write more than 30 days
//   ago, when no human save exists at that path (entry, and bytes no other entry holds);
// - reappear-drop-60j: when the same bytes come back to a path more than 30 days after its deletion, the earlier
//   entry is gone (its bytes survive through the new capture);
// - prune-heal: prune erases the bytes of every version that is no longer a head (the entry stays); a later capture
//   of the same bytes writes them back;
// - delete-dropped: a deletion is not recorded and the store returns no receipt;
// - origin-swap: a human save (editor-save) is recorded as an external write (its receipt still says editor-save).
// The counter-review faults read the store through the unwrapped reader (readerFile).
const FAULTS = ["silent-refusal", "lost-blob", "lost-intermediate", "closed-parasite", "dropped-duplicate",
  "seqless-receipt", "resaturation-silent", "prune-sync-pair-30j", "reappear-drop-60j", "prune-heal", "delete-dropped", "origin-swap"];
const states = (globalThis.__r3FaultyStores ??= new Map());
const stateFor = dir => {
  const key = String(dir);
  if (!states.has(key)) states.set(key, { seqs: new Set(), blobs: new Set(), closed: [], seen: [], triggered: false, accepted: 0, firstCapacity: null });
  return states.get(key);
};
const isCapacity = a => (a?.reasonCode ?? a?.reason) === "journal-capacity";
const DAY = 86_400_000;

function wrapStore(real, fault, readerFile) {
  if (!FAULTS.includes(fault)) throw new Error(`unknown fault ${fault}`);
  return {
    ...real,
    openJournal(...args) {
      const journal = real.openJournal(...args);
      const st = stateFor(journal.directory);
      const rows = () => {
        const reader = require(readerFile).openReader(journal.directory);
        try { return [...reader.entries()]; } finally { reader.close?.(); }
      };
      const shown = list => {
        if (fault === "silent-refusal") return list.filter(a => !isCapacity(a));
        if (fault !== "resaturation-silent") return list;
        return list.filter(a => {
          if (!isCapacity(a)) return true;
          st.firstCapacity ??= `${a.triggerSeq}`;
          return st.firstCapacity === `${a.triggerSeq}`;
        });
      };
      return new Proxy(journal, {
        get(target, prop) {
          if (prop === "append") {
            return input => {
              if (fault === "delete-dropped" && input.event === "delete") return undefined;
              let entry;
              try {
                if (fault === "origin-swap" && input.origin === "editor-save") {
                  const { editorBaseSha256, unattestedEditor, ...rest } = input;
                  entry = target.append({ ...rest, origin: "external" });
                  if (entry) entry = { ...entry, origin: "editor-save" };
                } else entry = target.append(input);
              } catch (error) {
                if (error?.code === "JOURNAL_CAPACITY" && !st.triggered) {
                  st.triggered = true;
                  const saved = st.seen.filter(e => e.sha256);
                  if (fault === "lost-blob" && saved[0]) st.blobs.add(saved[0].sha256);
                  if (fault === "lost-intermediate" && saved[1]) { st.seqs.add(saved[1].seq); st.blobs.add(saved[1].sha256); }
                  if (fault === "closed-parasite") {
                    const seq = saved[0]?.seq ?? 1;
                    st.closed.push({ seq, triggerSeq: seq + 1, kind: "disappearance", resolution: "ignored",
                      resolvedAt: new Date(0).toISOString(), details: { missing: [] } });
                  }
                }
                throw error;
              }
              if (fault === "prune-heal" && entry?.sha256) st.blobs.delete(entry.sha256);
              if (fault === "reappear-drop-60j" && entry?.sha256) {
                const all = rows();
                for (const row of all) {
                  if (row.seq >= entry.seq || row.path !== entry.path || row.sha256 !== entry.sha256) continue;
                  const del = all.find(r => r.path === row.path && r.event === "delete" && r.seq > row.seq && r.seq < entry.seq);
                  if (del && Date.parse(entry.savedAt) - Date.parse(del.savedAt) > 30 * DAY) st.seqs.add(row.seq);
                }
              }
              if (fault === "seqless-receipt" && entry?.sha256 && ++st.accepted === 2) {
                st.seqs.add(entry.seq);
                st.blobs.add(entry.sha256);
                const { seq, ...receipt } = entry;
                return receipt;
              }
              if (entry?.seq !== undefined && !st.seen.some(e => e.seq === entry.seq)) {
                if (fault === "dropped-duplicate" && entry.sha256) {
                  const earlier = st.seen.find(e => e.sha256 === entry.sha256 && !st.seqs.has(e.seq));
                  if (earlier) st.seqs.add(earlier.seq);
                }
                st.seen.push({ seq: entry.seq, sha256: entry.sha256 ?? null });
              }
              return entry;
            };
          }
          if (prop === "prune" && fault === "prune-sync-pair-30j") {
            return (...a) => {
              const out = target.prune(...a);
              const all = rows();
              const nowMs = args[0].now();
              for (const row of all) {
                if (row.origin !== "external" || row.localWrite || row.event === "delete" || !row.sha256) continue;
                const later = all.find(r => r.path === row.path && r.seq > row.seq);
                if (!later || later.origin !== "external" || later.localWrite || nowMs - Date.parse(later.savedAt) < 30 * DAY) continue;
                if (all.some(r => r.path === row.path && r.origin === "editor-save")) continue;
                st.seqs.add(row.seq);
                if (!all.some(r => r.sha256 === row.sha256 && r.seq !== row.seq)) st.blobs.add(row.sha256);
              }
              return out;
            };
          }
          if (prop === "prune" && fault === "prune-heal") {
            return (...a) => {
              const out = target.prune(...a);
              const all = rows();
              const head = new Map();
              for (const r of all) head.set(r.path, r);
              const heads = new Set([...head.values()].filter(r => r.event !== "delete" && r.sha256).map(r => r.sha256));
              for (const r of all) if (r.sha256 && !heads.has(r.sha256)) st.blobs.add(r.sha256);
              return out;
            };
          }
          if (prop === "openDisappearances") return (...a) => shown(target.openDisappearances(...a));
          if (prop === "closedDisappearances") return (...a) => shown(target.closedDisappearances(...a)).concat(st.closed);
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
}

function wrapReader(real) {
  return {
    ...real,
    openReader(dir, ...rest) {
      const reader = real.openReader(dir, ...rest);
      const st = states.get(String(dir));
      if (!st) return reader;
      return {
        ...reader,
        entries: (...a) => [...reader.entries(...a)].filter(e => !st.seqs.has(e.seq)),
        restore: hash => (st.blobs.has(hash) ? null : reader.restore(hash)),
        close: () => reader.close(),
      };
    },
  };
}

module.exports = { FAULTS, wrapStore, wrapReader };
