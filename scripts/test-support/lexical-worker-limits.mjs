// Lowers the lexical search worker's entry or per-request compact index
// guard for fast boundary tests. The worker clamps both values to <= default.
import { isMainThread, workerData } from "node:worker_threads";

if (!isMainThread && workerData && typeof workerData.indexBudgetBytes === "number") {
  const maxEntries = Number(process.env.LEXICAL_MAX_ENTRIES_TEST);
  if (Number.isSafeInteger(maxEntries) && maxEntries > 0) {
    workerData.maxEntries = maxEntries;
  }
  const maxRequestIndexBytes = Number(process.env.LEXICAL_MAX_REQUEST_INDEX_BYTES_TEST);
  if (Number.isSafeInteger(maxRequestIndexBytes) && maxRequestIndexBytes >= 0) {
    workerData.maxRequestIndexBytes = maxRequestIndexBytes;
  }
}
