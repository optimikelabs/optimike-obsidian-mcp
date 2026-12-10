// Controlled clock (docs/testing.md, rule 6), preloaded with --import by a test into the server and its workers:
// Date.now is the real time plus the offset the test writes to OPTIMIKE_TEST_CLOCK_CONTROL. Time is advanced, never waited.
import { readFileSync } from "node:fs";
const real = Date.now.bind(Date), file = process.env.OPTIMIKE_TEST_CLOCK_CONTROL;
Date.now = () => { let offset = 0; try { offset = JSON.parse(readFileSync(file, "utf8")).offset ?? 0; } catch {} return real() + offset; };
