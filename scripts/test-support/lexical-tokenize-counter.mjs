// Counts lexical note tokenizations in every thread of the server process.
// indexLexicalNote matches each ASCII/Latin field with this exact expression,
// so a test can count retokenizations without a production hook.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { threadId } from "node:worker_threads";

const directory = process.env.LEXICAL_TOKENIZE_COUNTER_DIR;
if (directory) {
  const file = path.join(directory, `thread-${process.pid}-${threadId}.txt`);
  const match = String.prototype.match;
  let count = 0;
  String.prototype.match = function (pattern) {
    if (pattern instanceof RegExp && pattern.source === "[A-Za-z0-9À-ÖØ-öø-ÿŒœ]+" && pattern.flags === "g") {
      writeFileSync(file, String(++count));
    }
    return match.call(this, pattern);
  };
}
