// Final review's hand cases (29, `sync-reconciler-final-cases.json`), replayed through a fixture derived from the
// generator's (`sync-reconciler-hand-fixture.mjs`: a suspended machine, a person's intermediate edit, a write putting
// back the original text, a person on the server machine, a delayed or absent reception). A case without a reception
// leaves the server's disk without the person's version (NORECV). Run in a child process; prints {id, violations} lines.
import { readFileSync } from "node:fs";
const { exercise } = await import("./sync-reconciler-hand-fixture.mjs");
const cases = JSON.parse(readFileSync(new URL("./sync-reconciler-final-cases.json", import.meta.url), "utf8"));
for (const [id, raw] of Object.entries(cases)) {
  const events = Object.keys(raw).filter(k => /^\d+$/.test(k)).sort((a, b) => a - b).map(k => raw[k]);
  if (events.some(e => e.type === "receive")) delete process.env.NORECV; else process.env.NORECV = "1";
  const { violations } = await exercise(events);
  console.log(JSON.stringify({ id, violations }));
}
