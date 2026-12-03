// Entrypoint for the headless note-creation witness corpus and vault syscall audit.
// Delegates to scripts/headless-note-create-corpus/run.mjs with all CLI flags preserved.

import { runCorpus } from "./headless-note-create-corpus/run.mjs";

await runCorpus(process.argv.slice(2));
