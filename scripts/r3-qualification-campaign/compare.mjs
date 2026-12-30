#!/usr/bin/env node
// Is this the product the campaign judged?   node compare.mjs <JUDGED-<commit>.json> <built checkout or unpacked package>
// Exit code 0 only when every judged file is there with the same bytes, and nothing executable was added.
import { existsSync, readFileSync } from "node:fs";
import { productFiles } from "./fingerprint.mjs";

const [judgedFile, directory] = process.argv.slice(2);
if (!judgedFile || !directory || !existsSync(directory)) { console.error("node compare.mjs <JUDGED-<commit>.json> <built checkout or unpacked package>"); process.exit(2); }
const judged = JSON.parse(readFileSync(judgedFile, "utf8")), other = productFiles(directory);
const names = [...new Set([...Object.keys(judged.files), ...Object.keys(other)])].sort();
// npm never puts package-lock.json in a package: its absence is said, not hidden.
const lockAbsent = !other["package-lock.json"];
const differences = names.filter(name => judged.files[name] !== other[name] && !(lockAbsent && name === "package-lock.json"))
  .map(name => `${!other[name] ? "absent " : !judged.files[name] ? "ajouté " : "modifié"} ${name}`);
console.log(`Version jugée : ${judged.commit} (verdict : ${judged.verdict}), ${Object.keys(judged.files).length} fichiers.`);
if (lockAbsent) console.log("package-lock.json absent, comme dans tout paquet npm : les dépendances exactes ne sont pas comparées.");
console.log(differences.length ? `DIFFÉRENT : ${differences.length} fichier(s). Le verdict ne vaut pas pour ce produit.\n${differences.slice(0, 40).join("\n")}` : "IDENTIQUE : le verdict vaut pour ce produit.");
process.exitCode = differences.length ? 1 : 0;
