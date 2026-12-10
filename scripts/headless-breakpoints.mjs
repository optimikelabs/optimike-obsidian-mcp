// Event ordering for the headless witnesses (docs/testing.md, rule 6): no sleep, polling loop or real-time delta orders
// a step. A step awaits the event that marks it (a held call, a file the product writes at a test seam); a watchdog only
// fails a hung step. Shared by scripts/headless-apply-race.mjs and scripts/headless-dates-frontier.mjs.
import { existsSync, watch as watchDirectory } from "node:fs";
import path from "node:path";

/** Hold the first call of object[method] whose arguments match, until opened; `reached` gives those arguments.
 * `open(step)` releases the call and returns true only if the call was still held at that moment (it had not reached
 * the real method): a step that relies on the hold is then observed, not declared. Otherwise it throws
 * `not exercised: <step>`, so a breakpoint that holds nothing fails the witness instead of vouching for an order. */
export function hold(object, method, matches = () => true) {
  let hit, release, used = false, holding = false;
  const reached = new Promise(resolve => { hit = resolve; });
  const opened = new Promise(resolve => { release = resolve; });
  const real = object[method].bind(object);
  object[method] = async (...args) => {
    if (!used && matches(...args)) { used = true; holding = true; hit(args); await opened; holding = false; }
    return real(...args);
  };
  const open = (step = `${method} held until opened`) => {
    if (!holding) throw new Error(`not exercised: ${step} (the call was not held)`);
    release();
    return true;
  };
  return { reached, open, get used() { return used; } };
}

/** A watchdog that only fails a hung step: it never orders events. */
export const watch = (promise, step, ms = 60_000) => {
  let timer;
  const hung = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`hung: ${step}`)), ms); });
  return Promise.race([promise, hung]).finally(() => clearTimeout(timer));
};

/** `event` must happen before `other` settles: otherwise the scenario did not exercise the order it names, and fails. */
export const ahead = (event, other, step) => watch(Promise.race([event,
  other.then(value => { throw new Error(`not exercised: ${step} (answered first: ${JSON.stringify(value)})`); })]), step);

/** The creation of `file` (a marker a worker writes at a test seam), awaited as a file system event, never polled. */
export function appeared(file) {
  return new Promise((resolve, reject) => {
    const watcher = watchDirectory(path.dirname(file), () => { if (existsSync(file)) { watcher.close(); resolve(); } });
    watcher.on("error", reject);
    // Created before the watcher started: the check after it cannot miss it.
    if (existsSync(file)) { watcher.close(); resolve(); }
  });
}

/** A slow runner, simulated: the step starts this many ms late. The witnesses must hold whatever the value. */
const lateBy = Number(process.env.OPTIMIKE_TEST_RACE_RESEND_DELAY_MS ?? 0);
export const late = start => (lateBy > 0 ? new Promise(resolve => setTimeout(resolve, lateBy)).then(start) : start());
