// Preloaded (--import) into the server and its write workers while a stop point is armed. The product's stop points all end
// in process.kill(process.pid, "SIGKILL"), and nothing else in the product does: this writes down, flushed to disk, that
// the armed point is about to kill this very process, with the product's own call stack, then lets it die.
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";
import path from "node:path";

const kill = process.kill.bind(process), directory = process.env.R3_CAMPAIGN_WITNESS;
if (directory) process.kill = (pid, signal) => {
  if (pid === process.pid && signal === "SIGKILL") {
    const file = openSync(path.join(directory, `stopped-${process.pid}.json`), "w");
    writeSync(file, JSON.stringify({ pid, point: process.env.OPTIMIKE_TEST_R3_CRASH ?? process.env.OPTIMIKE_TEST_HEADLESS_CREATE_CRASH ?? null,
      stack: new Error().stack.split("\n").slice(2, 6).map(line => line.trim()) }));
    fsyncSync(file);
    closeSync(file);
  }
  return kill(pid, signal);
};
