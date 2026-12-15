// Replaces the estimated ranked index budget that each lexical search worker
// receives from its slot, so a test can reach the budget with a small corpus.
import { isMainThread, workerData } from "node:worker_threads";

const budget = Number(process.env.LEXICAL_INDEX_BUDGET_TEST_BYTES);
if (!isMainThread && Number.isSafeInteger(budget) && budget >= 0 &&
  typeof workerData?.indexBudgetBytes === "number") {
  workerData.indexBudgetBytes = budget;
}
