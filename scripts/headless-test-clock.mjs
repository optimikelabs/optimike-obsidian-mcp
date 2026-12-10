// Controlled clock (docs/testing.md, rule 6), preloaded with --import by a test into the server and its workers:
// Date.now is the real time plus the offset the test writes to OPTIMIKE_TEST_CLOCK_CONTROL. Time is advanced, never waited.
// performance.now (the monotonic clock of the product's deadlines, such as the wait for the vault lock) is the real one
// plus `monotonic` from the same file: a test moves it to expire a deadline at once instead of waiting it out.
import { readFileSync } from "node:fs";
const file = process.env.OPTIMIKE_TEST_CLOCK_CONTROL;
const read = () => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
const real = Date.now.bind(Date), realMonotonic = performance.now.bind(performance);
Date.now = () => real() + (read().offset ?? 0);
performance.now = () => realMonotonic() + (read().monotonic ?? 0);
