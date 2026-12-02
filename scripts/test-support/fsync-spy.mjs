// Test preload (NODE_OPTIONS=--import): records every fsync of a regular file
// made through a FileHandle, in the file named by OPTIMIKE_TEST_HEADLESS_PUBLISH_TRACE.
// The server and its forked lock worker both inherit it. Directory syncs are ignored.
import { appendFileSync, fstatSync } from "node:fs";
import { open } from "node:fs/promises";

const trace = process.env.OPTIMIKE_TEST_HEADLESS_PUBLISH_TRACE;
if (trace) {
  const probe = await open(process.execPath, "r");
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const sync = prototype.sync;
  prototype.sync = async function spiedSync(...args) {
    const result = await sync.apply(this, args);
    try { if (fstatSync(this.fd).isFile()) appendFileSync(trace, "fsync\n"); } catch { /* Closed handle. */ }
    return result;
  };
}
