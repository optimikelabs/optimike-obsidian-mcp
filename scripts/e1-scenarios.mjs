import assert from "node:assert/strict";

export const families = ["sync", "order", "extension", "folder", "rename", "offline", "restart", "clock"];
const pairs = ["desktop>phone", "phone>desktop", "tablet>phone", "phone>tablet", "desktop>tablet", "tablet>desktop"];
const delays = [10, 120, 800, 3200, 15000];
const sizes = [2, 8, 24, 64];
const shapes = ["section", "list", "blank", "duplicate", "unicode", "case"];
const phases = ["immediate", "after-peer-read", "after-client-reopen", "after-reconciliation-poll"];
const dimensions = { pair: pairs, delayMs: delays, size: sizes, shape: shapes, phase: phases };

function materialize(k, f, localId, inject) {
  // Mixed-radix digits with a reversible triangular rotation. Lower digits
  // vary higher dimensions even in the first thirty scenarios of a family.
  const a = k % 6, b = Math.floor(k/6) % 5, c = Math.floor(k/30) % 4;
  const d = Math.floor(k/120) % 6, e = Math.floor(k/720) % 4;
  const pair = pairs[(a+f)%6], delayMs = delays[(b+a+f)%5], size = sizes[(c+b+2*a+f)%4];
  const shape = shapes[(d+b+c+a+f)%6], phase = phases[(e+b+a+2*c+d+f)%4];
  const [writer, peer] = pair.split(">");
  const labels = {
    section: ["## Beta", "## Alpha"], list: ["- [ ] Beta", "- [x] Alpha"], blank: ["Beta", "", "Alpha"],
    duplicate: ["Beta", "twice", "twice", "Alpha"], unicode: ["Café 東京", "Cafe\u0301 📝"], case: ["Title", "title"],
  };
  const lines = labels[shape].map(line => line && line + " " + localId);
  const background = Array.from({ length: size }, (_, j) => {
    switch (shape) {
      case "section": return j%4 ? "Paragraph " + j : "## Section " + j;
      case "list": return "- Item " + j;
      case "blank": return j%2 ? "" : "Paragraph " + j;
      case "duplicate": return "A repeated paragraph.";
      case "unicode": return "Étage " + j + " — 目次";
      case "case": return j%2 ? "Title case" : "TITLE CASE";
    }
  });
  const doc = order => ["# Inventory", ...background, ...order, "End.", ""].join("\n");
  const dir = "Allowed/case-" + localId, name = dir + "/note.md", names = [name];
  if (families[f] === "rename") names.push(dir + "/from-" + writer + ".md", dir + "/from-" + peer + ".md");
  return { family: families[f], pair, writer, peer, delayMs, size, shape, phase, lines, dir, name, names, localId,
    uid: 100000+3*localId, inject, base: doc([...lines].reverse()), saved: doc(lines) };
}

export function scenarios(calibration = false) {
  const cases = [];
  for (let k=0; k<(calibration ? 60 : 375); k++) {
    for (let f=0; f<families.length; f++) {
      cases.push(materialize(calibration ? 450+k : k, f, (calibration ? 4000 : 0)+8*k+f,
        calibration ? k<30 : (k+f)%8 === 0));
    }
  }
  return cases;
}

export function coverage(cases) {
  const signatures = new Set(), byFamily = {}, counts = {}, cross = {};
  for (const [dimension, levels] of Object.entries(dimensions))
    counts[dimension] = Object.fromEntries(levels.map(level => [level, 0]));
  for (const s of cases) {
    const signature = JSON.stringify([s.family, ...Object.keys(dimensions).map(key => s[key])]);
    signatures.add(signature);
    byFamily[s.family] = 1+(byFamily[s.family] ?? 0);
    cross[s.family] ??= {};
    for (const key of Object.keys(dimensions)) {
      counts[key][s[key]]++;
      const bins = cross[s.family][key] ??= {};
      bins[s[key]] = 1+(bins[s[key]] ?? 0);
    }
  }
  assert.equal(signatures.size, cases.length, "replayed structural scenario");
  for (const family of families) for (const [key, levels] of Object.entries(dimensions)) {
    assert.ok(levels.every(level => cross[family][key][level] >= 2), "insufficient coverage " + family + "/" + key);
  }
  return { distinct: signatures.size, byFamily, dimensions: counts, minimumWithinFamily: Object.fromEntries(
    Object.keys(dimensions).map(key => [key, Math.min(...families.flatMap(f => Object.values(cross[f][key])))])) };
}
