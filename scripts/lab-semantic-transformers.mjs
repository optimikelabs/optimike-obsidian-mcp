#!/usr/bin/env node
// Local laboratory run, not a CI test: it needs the optional package
// @huggingface/transformers and the sealed model files in --model-dir.
// It builds a synthetic vault only and never touches a real vault.
//   node scripts/lab-semantic-transformers.mjs --model-dir DIR --work EMPTY_DIR [--mutant-dir DIR]
import "./test-support/isolated-state.mjs";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";

const { values: args, positionals } = parseArgs({ allowPositionals: true, options: {
  "model-dir": { type: "string" }, work: { type: "string" }, "mutant-dir": { type: "string" },
  queries: { type: "string" }, env: { type: "string" },
} });
const e5 = { model: "Xenova/multilingual-e5-small", revision: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
  sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193" };

if (positionals[0] === "query") {
  // Child process: the real headless search path, including its semantic worker.
  Object.assign(process.env, JSON.parse(args.env));
  const { searchHeadless } = await import("../dist/services/headlessVaultSearch.js");
  const out = [];
  for (const { query, target } of JSON.parse(args.queries)) {
    const started = performance.now();
    let reply;
    try {
      for (let attempt = 0; attempt < 600; attempt++) {
        reply = await searchHeadless({ query, mode: "ranked", responseMode: "compact", page: 1, pageSize: 10,
          maxMatchesPerFile: 1, contextLength: 50, freshRead: true }, { sinceDate: null, untilDate: null });
        if (reply.hybridSearch.semanticStatus !== "slow") break;
        await delay(100);
      }
    } catch (error) {
      out.push({ query: query.slice(0, 60), error: error.details?.reasonCode ?? error.message });
      continue;
    }
    const paths = reply.results.map(hit => hit.path);
    out.push({ query: query.slice(0, 60), target, rank: paths.indexOf(target) + 1, top3: paths.slice(0, 3),
      ms: Math.round(performance.now() - started), provenance: reply.hybridSearch });
  }
  console.log(JSON.stringify({ results: out, maxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024) }));
  process.exit(0);
}

const run = promisify(execFile);
const work = path.resolve(args.work);
const vault = path.join(work, "vault");
const index = path.join(work, "index");
const log = (label, value) => console.log(label + " " + JSON.stringify(value));
const topics = {
  "Cuisine/tarte-pommes.md": "La tarte aux pommes se prépare avec une pâte brisée, des fruits coupés en lamelles, du beurre et un peu de cannelle. On enfourne quarante minutes jusqu'à ce que le dessus soit bien doré.",
  "Cuisine/risotto.md": "Le risotto demande un riz arborio, un bouillon chaud versé louche après louche, du parmesan et une cuisson patiente en remuant sans cesse pour obtenir une texture crémeuse.",
  "Astronomie/eclipse.md": "Une éclipse solaire totale se produit lorsque la Lune masque entièrement le disque du Soleil. La couronne devient visible et la température baisse de quelques degrés.",
  "Astronomy/exoplanets.md": "Exoplanets are detected by the transit method, when a planet passes in front of its star and dims its light, or by measuring the wobble of the star with radial velocity.",
  "Finance/budget.md": "Un budget mensuel répartit les revenus entre loyer, alimentation, transport, épargne et loisirs. Suivre chaque dépense permet de repérer les fuites et d'ajuster les priorités.",
  "Finance/inflation.md": "Inflation erodes purchasing power: when consumer prices rise faster than wages, households buy less with the same salary, and central banks usually respond by raising interest rates.",
  "Musique/piano.md": "Apprendre le piano commence par les gammes, la position des mains et la lecture des partitions. Une pratique quotidienne courte vaut mieux qu'une longue séance hebdomadaire.",
  "Music/guitar.md": "Guitar players tune their six strings, learn open chords, then practise strumming patterns and barre chords before moving on to scales and improvisation over a backing track.",
  "Sport/marathon.md": "Préparer un marathon exige plusieurs mois d'entraînement progressif, des sorties longues le week-end, une alimentation adaptée et une récupération soignée entre les séances.",
  "Sport/swimming.md": "Swimming improves endurance with low impact on the joints. Freestyle, breaststroke and backstroke each train different muscles, and interval sets build speed in the pool.",
  "Histoire/revolution.md": "La Révolution française débute en 1789 avec la convocation des États généraux, la prise de la Bastille et la Déclaration des droits de l'homme et du citoyen.",
  "History/rome.md": "The Roman Empire built roads, aqueducts and a legal system across the Mediterranean, and its western half fell in 476 when the last emperor was deposed by Odoacer.",
  "Jardin/f1-cible.md": "Les tomates poussent au soleil dans une terre riche. On les arrose au pied le matin, on retire les gourmands et on tuteure les tiges pour soutenir les grappes de fruits rouges.",
};
const fill = text => text + "\n\n" + text.split(". ").reverse().join(". ") + "\n\n" + text;
const changed = "La batterie lithium d'un téléphone peut entrer en emballement thermique : sa température grimpe, l'électrolyte se décompose, des gaz s'échappent et le boîtier gonfle avant un possible incendie.";
const producerArgs = ["scripts/semantic-index-producer.mjs", "--enable", "--backend", "transformers",
  "--vault", vault, "--index", index, "--model-dir", path.resolve(args["model-dir"]),
  "--model", e5.model, "--revision", e5.revision, "--model-sha256", e5.sha256];

async function produce() {
  const started = performance.now();
  const { stdout, stderr } = await run("/usr/bin/time", ["-f", "TIME %M %e", process.execPath, ...producerArgs],
    { maxBuffer: 1 << 26 });
  const [, rss] = stderr.match(/TIME (\d+)/u);
  const receipt = JSON.parse(stdout.trim().split("\n").at(-1));
  return { ms: Math.round(performance.now() - started), maxRssMiB: Math.round(Number(rss) / 1024),
    generation: receipt.generation, notes: receipt.notes, sections: receipt.sections, encoded: receipt.encoded,
    reused: receipt.reused, skipped: receipt.skipped };
}

async function snapshot(...roots) {
  const rows = [];
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else {
        const info = await stat(file, { bigint: true });
        rows.push([file, String(info.size), String(info.mtimeNs), createHash("sha256").update(await readFile(file)).digest("hex")]);
      }
    }
  }
  for (const root of roots) await walk(root);
  return JSON.stringify(rows.sort());
}

async function query(queries, extraEnv = {}) {
  const manifest = JSON.parse(await readFile(path.join(index, "generations",
    (await readFile(path.join(index, "CURRENT"), "utf8")).trim(), "generation.json"), "utf8"));
  const env = { OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_HEADLESS_SEARCH: "true",
    OBSIDIAN_HEADLESS_HYBRID_SEARCH: "true", OBSIDIAN_VAULT: vault, ENABLE_QUERY_EMBEDDING: "true",
    SMART_ENV_GENERATION_POINTER: path.join(index, "CURRENT"), SMART_ENV_QUERY_FINGERPRINT: manifest.fingerprint,
    TRANSFORMERS_MODEL_DIR: path.resolve(args["model-dir"]), ...extraEnv };
  const { stdout } = await run(process.execPath, [import.meta.filename, "query", "--queries", JSON.stringify(queries),
    "--env", JSON.stringify(env)], { maxBuffer: 1 << 26 });
  return { builtAt: manifest.builtAt, ...JSON.parse(stdout) };
}

await mkdir(work);
for (const [relative, text] of Object.entries(topics)) {
  await mkdir(path.dirname(path.join(vault, relative)), { recursive: true });
  await writeFile(path.join(vault, relative), `# ${path.basename(relative, ".md")}\n\n${fill(text)}\n`);
}
await writeFile(path.join(vault, "Long.md"), "# Long\n\n" + "Chronique détaillée du marché couvert du samedi matin. ".repeat(220));
const target = "Jardin/f1-cible.md";
const semantic = { query: "accumulateur smartphone surchauffant explosion", target };
// Under the lexical budget (1024 characters, 64 terms) but over 512 tokens.
const longQuery = { query: "zq-".repeat(333), target };

log("bootstrap", await produce());
log("read-before-change", await query([semantic]));
const writer = spawn(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(path.join(vault, target))}, ${JSON.stringify(`# f1-cible\n\n${fill(changed)}\n`)})`]);
log("writer", { pid: writer.pid, exit: (await new Promise(resolve => writer.on("exit", resolve))) });
const changedAt = performance.now();
const beforeStaleRead = await snapshot(vault, index);
log("F2-stale-before-producer", await query([semantic]));
const staleReadWrites = beforeStaleRead !== await snapshot(vault, index);
log("F1-oneshot", await produce());
const beforeFreshRead = await snapshot(vault, index);
const fresh = await query([semantic, longQuery]);
log("F1-after-producer", { ...fresh, freshnessMs: Math.round(performance.now() - changedAt) });
log("D8-writes-during-reads", { staleRead: staleReadWrites, freshRead: beforeFreshRead !== await snapshot(vault, index) });
await delay(2_000);
log("F2-generation-too-old", await query([semantic], { SMART_ENV_GENERATION_MAX_AGE_SECONDS: "1" }));
if (args["mutant-dir"]) log("F3-mutant-same-dimension", await query([semantic], { TRANSFORMERS_MODEL_DIR: path.resolve(args["mutant-dir"]) }));
