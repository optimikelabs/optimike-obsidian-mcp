// Preloaded in the proxy under test: its clock runs ahead by two seconds for each byte of DENIED_CLOCK.
// A test then makes a statement of the shared server expire instead of waiting for it.
import { statSync } from "node:fs";

const { now } = Date, { DENIED_CLOCK: file } = process.env;
if (file) Date.now = () => now() + 2_000 * (statSync(file, { throwIfNoEntry: false })?.size ?? 0);
