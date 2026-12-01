import { parentPort } from "node:worker_threads";
import { exactMatches } from "./headlessExactSearch.js";
import type { ExactSearchWork } from "./headlessExactSearch.js";

parentPort!.on("message", (work: ExactSearchWork) => {
  parentPort!.postMessage(exactMatches(work));
});
