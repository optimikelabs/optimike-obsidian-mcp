import assert from "node:assert/strict";
import test from "node:test";
import { choiceChanges, waitingLinks } from "./attractedLinks.js";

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
test("a link that leads nowhere waits for the note that takes the name it asks for", () => {
  const asked = (link: string, destination: string, citing = "G/Citing.md") => waitingLinks({ [citing]: { [link]: 1 } }, destination).map((item) => item.asked);
  for (const link of ["Été", "été.md", "Été#Titre"]) assert.deepEqual(asked(link, "G/Far/Été.md"), ["été.md"], link);
  assert.deepEqual(asked("Far/Été", "G/Far/Été.md"), ["far/été.md"]);
  assert.deepEqual(asked("../Far/Été", "Far/Été.md"), ["far/été.md"], "a relative path");
  for (const link of ["Far/Été", "Bel Été", "Autre", ""]) assert.deepEqual(asked(link, "Été.md"), [], link);
  assert.deepEqual(waitingLinks({ "A.md": { "Été": 1, "été#Titre": 2, "G/Été": 1 }, "B.canvas": { "Été": 1 }, "C.md": {} }, "G/Été.md"),
    [{ path: "A.md", asked: "été.md" }, { path: "A.md", asked: "g/été.md" }, { path: "B.canvas", asked: "été.md" }]);
});
