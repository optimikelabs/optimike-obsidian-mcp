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
const FAULTS = ["silent-refusal", "lost-blob", "lost-intermediate", "closed-parasite", "dropped-duplicate"];
const states = (globalThis.__r3FaultyStores ??= new Map());
const stateFor = dir => {
  const key = String(dir);
  if (!states.has(key)) states.set(key, { seqs: new Set(), blobs: new Set(), closed: [], seen: [], triggered: false });
  return states.get(key);
};
const isCapacity = a => (a?.reasonCode ?? a?.reason) === "journal-capacity";

function wrapStore(real, fault) {
  if (!FAULTS.includes(fault)) throw new Error(`unknown fault ${fault}`);
  return {
    ...real,
    openJournal(...args) {
      const journal = real.openJournal(...args);
      const st = stateFor(journal.directory);
      const shown = list => (fault === "silent-refusal" ? list.filter(a => !isCapacity(a)) : list);
      return new Proxy(journal, {
        get(target, prop) {
          if (prop === "append") {
            return input => {
              let entry;
              try {
                entry = target.append(input);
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
