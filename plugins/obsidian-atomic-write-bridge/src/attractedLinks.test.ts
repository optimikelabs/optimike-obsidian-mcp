import assert from "node:assert/strict";
import test from "node:test";
import { choiceChanges } from "./attractedLinks.js";

// The same cases were compared with what Obsidian 1.16.2 writes again after a rename.
test("a link is written again when the name taken or left is one it could mean", () => {
  const at = (link: string, moved: string, target = "G/Far/Été.md", citing = "G/Citing.md") => choiceChanges(link, citing, target, ["G/Other.md", moved]);
  for (const link of ["Été", "été", "Été.md"]) assert.equal(at(link, "Été.md"), true, link);
  assert.equal(at("Far/Été", "G/Else/Far/Été.md"), true, "a partial path, with the same end");
  assert.equal(at("Far/Été", "Été.md"), false, "a partial path that the new place does not end like");
  assert.equal(at("G/Far/Été", "Été.md"), false, "the whole path");
  assert.equal(at("./Far/Été", "Été.md"), false, "a relative path that leads exactly to its note");
  assert.equal(at("../G/Far/Été.md", "Été.md"), false);
  assert.equal(at("Été", "Été.md", "Été.md"), false, "a note at the root spelled by its name is its whole path");
  assert.equal(at("Été", "G/Bel Été.md"), false, "a name that only ends the same way");
  assert.equal(choiceChanges("Été", "G/Citing.md", "G/Far/Été.md", ["Old/Été.md", "Old/Autre.md"]), true, "the name is left");
  assert.equal(at("", "Été.md", "G/Citing.md"), false, "a link to a heading of the same note");
});
