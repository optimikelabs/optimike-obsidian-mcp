// Repeat the SQLite concurrency scenarios of the reconciler: `node scripts/test-sync-reconciler-sqlite-race.mjs [runs] [processes...]`.
// Prints the successes per scenario and exits non-zero on any failure.
import { mixed, race } from "./test-support/sync-reconciler-column-race.mjs";

const runs = Number(process.argv[2] ?? 3);
const sizes = process.argv.slice(3).map(Number);
const failures = [];
const tally = {};
for (const n of sizes.length ? sizes : [4]) {
  for (const kind of ["journal", "ledger"]) {
    const key = `${kind}x${n}`;
    tally[key] = 0;
    for (let i = 0; i < runs; i++) {
      const results = await race(kind, n);
      if (results.every(r => r.ok)) tally[key]++;
      else failures.push({ key, run: i, results: results.filter(r => !r.ok) });
    }
  }
}
tally.mixed = 0;
for (let i = 0; i < runs; i++) {
  const results = await mixed();
  if (results.every(r => r.ok)) tally.mixed++;
  else failures.push({ key: "mixed", run: i, results: results.filter(r => !r.ok) });
}
console.log(JSON.stringify({ platform: process.platform, runs, tally, failures: failures.slice(0, 5) }));
if (failures.length) process.exitCode = 1;
