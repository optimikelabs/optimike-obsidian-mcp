import { basesCases } from "./fixtures.mjs";

// These named views are unsupported by the deployed test image. A different
// error, or the same error from a different call, must fail the cycle.
export const expectedRefusals = Object.freeze(Object.fromEntries(
  ["view-vault", ...basesCases.map(({ id }) => "view-" + id)].map((id) => [id, Object.freeze({
    code: "base_query_requires_obsidian", mcpCode: "SERVICE_UNAVAILABLE", since: "2026-11-30",
    rationale: "The deployed headless image implements only explicit property scans.",
  })]),
));

export const minimumComparisons = 9;
const exits = { pass: 0, error: 1, divergence: 2, incomplete: 3 };
export const exitFor = (status) => Object.hasOwn(exits, status) ? exits[status] : exits.error;

export function summarize(checks, errorStage) {
  const count = (status) => checks.filter((check) => check.status === status).length;
  const matches = count("match");
  const divergences = count("divergence");
  const expectedRefusals = count("expected-refusal");
  const unexpectedRefusals = count("refusal");
  const comparisons = matches + divergences;
  const coverageMet = comparisons >= minimumComparisons;
  const status = errorStage ? "error" : divergences ? "divergence" :
    unexpectedRefusals || !coverageMet ? "incomplete" : "pass";
  return { status, comparisons, matches, divergences, refusals: expectedRefusals + unexpectedRefusals,
    expectedRefusals, unexpectedRefusals, emptyChecks: count("empty"), coverageMet, minimumComparisons };
}
