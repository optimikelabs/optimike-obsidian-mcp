import { parentPort, workerData } from "node:worker_threads";
import { exactMatches } from "./headlessExactSearch.js";
import type { ExactSearchWork } from "./headlessExactSearch.js";

parentPort!.postMessage(exactMatches(workerData as ExactSearchWork));
