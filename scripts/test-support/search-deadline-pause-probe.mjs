// Two concurrent searches on a cold server, called in process. From SEARCH_PAUSE_AT ms the main thread is blocked
// for SEARCH_PAUSE_MS, so timer callbacks and worker replies due meanwhile run late, in an order Node chooses.
// Prints each search's outcome, the pause and the worker log as JSON.
import { readFileSync } from "node:fs";

const { searchHeadless } = await import(process.env.SEARCH_MODULE);
const start = process.hrtime.bigint();
process.env.SEARCH_PAUSE_START = String(start);
const elapsed = () => Number(process.hrtime.bigint() - start) / 1e6;
const search = async () => {
  try {
    const result = await searchHeadless({ query: "heldword", mode: "ranked", responseMode: "compact", page: 1,
      pageSize: 100, maxMatchesPerFile: 3, contextLength: 100, freshRead: true }, { sinceDate: null, untilDate: null });
    return { files: result.totalFilesFound, at: elapsed() };
  } catch (error) {
    return { reason: error.details?.reasonCode ?? String(error), at: elapsed() };
  }
};
const searches = [search(), search()];
const pause = await new Promise(resolve => setTimeout(() => {
  const from = elapsed();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.SEARCH_PAUSE_MS));
  resolve([from, elapsed()]);
}, Number(process.env.SEARCH_PAUSE_AT) - elapsed()));
const results = await Promise.all(searches);
let workers = [];
try {
  workers = readFileSync(process.env.SEARCH_PAUSE_LOG, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
} catch {}
console.log(JSON.stringify({ results, pause, workers }));
