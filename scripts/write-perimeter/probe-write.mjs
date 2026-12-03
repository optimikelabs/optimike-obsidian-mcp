#!/usr/bin/env node
// Sanity probe: can this process create a file at the given path?
//   node probe-write.mjs <file> <out.json>
import { writeFileSync, unlinkSync } from "node:fs";
const [file, out] = process.argv.slice(2);
let result = "ok";
try { writeFileSync(file, "probe\n", { flag: "wx" }); unlinkSync(file); } catch (error) { result = error.code ?? String(error); }
const report = { probe: "write", file, result };
writeFileSync(out, JSON.stringify(report));
console.log(JSON.stringify(report));
