#!/usr/bin/env node
// Final inventory, after the racer has stopped and restored the tree: where are
// the notes now? It cannot see round trips during the run (observer.py and the
// Windows observer do); it only says where notes ended up.
//   node inventory.mjs --vault V --allowed Agents --prefix note- --out result.json
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, value, index, all) => {
  if (value.startsWith("--")) acc.push([value.slice(2), all[index + 1]]);
  return acc;
}, []));
const vault = path.resolve(args.vault);
const allowed = args.allowed.split("/").filter(Boolean).join("/");
const prefix = args.prefix ?? "note-";
const result = { role: "inventory", allowed, inside: 0, outside: 0, unreadable: 0, outsideExamples: [] };
const pending = [""];
while (pending.length) {
  const rel = pending.pop();
  let entries;
  try { entries = readdirSync(path.join(vault, rel), { withFileTypes: true }); } catch { result.unreadable++; continue; }
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) pending.push(child);
    else if (entry.isFile() && entry.name.startsWith(prefix)) {
      if (rel === allowed) result.inside++;
      else {
        result.outside++;
        if (result.outsideExamples.length < 5) result.outsideExamples.push(child);
      }
    }
  }
}
writeFileSync(args.out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
