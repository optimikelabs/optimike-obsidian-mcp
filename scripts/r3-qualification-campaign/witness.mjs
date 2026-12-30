// Preloaded (--import) into the server and its write workers while a stop point is armed. The product's stop points all end
// in process.kill(process.pid, "SIGKILL"), and nothing else in the product does: this writes down, flushed to disk, that
// the armed point is about to kill this very process, with the product's own call stack, then lets it die.
// Two things are the campaign's own, outside the product: an armed point fires once (a worker started after a stop runs
// without it, so that the next plan can settle the stopped one), and the point RECORDED (rules.mjs), which no version of
// the product needs to know: the process stops as soon as the save journal has stored the alert of a displaced version.
import { closeSync, fsyncSync, openSync, readdirSync, writeSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import { RECORDED } from "./rules.mjs";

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
if (directory && readdirSync(directory).some(name => name.startsWith("stopped-"))) delete process.env.OPTIMIKE_TEST_R3_CRASH;
if (directory && process.env.OPTIMIKE_TEST_R3_CRASH === RECORDED.env.OPTIMIKE_TEST_R3_CRASH) {
  const load = Module._load;
  Module._load = function (...args) {
    const loaded = load.apply(this, args);
    if (typeof loaded?.openJournal !== "function" || !/store\.cjs$/u.test(String(args[0]))) return loaded;
    return { ...loaded, openJournal(config) {
      const journal = loaded.openJournal(config);
      return { ...journal, recordDisplacement(displacement) { journal.recordDisplacement(displacement); process.kill(process.pid, "SIGKILL"); } };
    } };
  };
}
