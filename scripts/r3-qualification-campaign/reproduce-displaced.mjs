#!/usr/bin/env node
// Short reproducer: a person's save lands between an agent's last check and its exchange. Which signal can a person see?
//   node reproduce-displaced.mjs --work <directory on a Linux filesystem> [--repo <checkout>]
// Prints what the agent is told, then every alert the product stores and lists: at once, after a restart, and 16 minutes
// later (the product's own test clock), once with the server alive and once with a stop right after the exchange.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DATED, RAW, freshReceipt, layout, prepareVault, reasonOf, sha, startServer } from "./system.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const option = (name, fallback) => { const at = process.argv.indexOf("--" + name); return at < 0 ? fallback : process.argv[at + 1]; };
const repo = path.resolve(option("repo", path.join(here, "../.."))), work = path.resolve(option("work"));
mkdirSync(work, { recursive: true });
async function play(crash, folder = RAW) {
  const root = mkdtempSync(path.join(work, "displaced-")), dirs = layout(root, repo), seams = path.join(root, "seams"), clock = path.join(root, "clock.json");
  await prepareVault(repo, dirs);
  mkdirSync(seams);
  writeFileSync(clock, "{}");
  const base = { NODE_ENV: "test", OPTIMIKE_TEST_HEADLESS_FAULT_DIR: seams, OPTIMIKE_TEST_CLOCK_CONTROL: clock,
    NODE_OPTIONS: "--import=" + pathToFileURL(path.join(repo, "scripts/headless-test-clock.mjs")).href };
  const name = folder + "/Note.md", head = folder === DATED ? "---\ntitle: \"Note\"\n---\n" : "";
  let first = Buffer.from(head + "# Note\n\nWritten by an agent.\n");
  let server = await startServer(repo, dirs, { extra: { ...base, ...(crash ? { OPTIMIKE_TEST_R3_CRASH: "after_exchange" } : {}) } });
  freshReceipt(dirs);
  const created = await server.call("obsidian_note_create_plan", { path: name, content: String(first), idempotencyKey: "zero" });
  await server.call("obsidian_note_create_apply", { planRef: created.body.planRef, idempotencyKey: "zero" });
  first = readFileSync(path.join(dirs.vault, name));
  const next = first + "A line by the agent.\n", person = Buffer.from(first + "A line by the person.\n");
  freshReceipt(dirs);
  const plan = await server.call("obsidian_note_replace_plan", { path: name, nextContent: next, expectedBeforeSha256: sha(first), idempotencyKey: "one" });
  writeFileSync(path.join(seams, "before-exchange"), person);
  freshReceipt(dirs);
  const key = { planRef: plan.body.planRef, idempotencyKey: "one" };
  let answer = await server.call("obsidian_note_replace_apply", key);
  if (existsSync(path.join(seams, "before-exchange"))) throw new Error("the person's save was not placed");
  const listed = async when => {
    const { body } = await server.call("obsidian_save_journal_alerts", { state: "open", limit: 50 });
    console.log(`  ${when.padEnd(28)} losses ${JSON.stringify(body.losses?.map(loss => loss.alertId))}, publicationsToVerify ${JSON.stringify(body.publicationsToVerify?.map(entry => entry.alertId ?? entry.planId))}`);
    for (const entry of when === "alerts after a restart" ? [...body.losses, ...(body.publicationsToVerify ?? [])] : []) {
      const text = JSON.stringify(entry);
      console.log(`    ${entry.alertId} names the person's lost version: ${text.includes(sha(person)) ? "yes" : "NO"}${entry.details ? `; says missing: ${JSON.stringify(entry.details.missing)}` : ""}`);
    }
  };
  console.log(`\n${crash ? "Worker stopped right after the exchange, then recover" : "Server alive"}, ${folder === DATED ? "note whose dates the server sets" : "note without dates"}:`);
  if (crash) { await server.stop(); server = await startServer(repo, dirs, { extra: base }); answer = await server.call("obsidian_note_replace_recover", key); }
  console.log(`  the agent is told            ${answer.body.outcome} / ${reasonOf(answer)}`);
  const disk = readFileSync(path.join(dirs.vault, name));
  console.log(`  the note on disk             ${sha(disk) === sha(person) ? "the person's version" : "the agent's version: the person's save is no longer in the note"}`);
  await listed("alerts at once");
  await server.stop();
  await new Promise(resolve => setTimeout(resolve, 2_200));
  server = await startServer(repo, dirs, { extra: base });
  await listed("alerts after a restart");
  await server.stop();
  writeFileSync(clock, JSON.stringify({ offset: 16 * 60_000 }));
  server = await startServer(repo, dirs, { extra: base });
  await listed("alerts 16 minutes later");
  await server.stop();
  rmSync(root, { recursive: true, force: true });
  rmSync(dirs.logs, { recursive: true, force: true });
}
for (const folder of [RAW, DATED]) for (const crash of [false, true]) await play(crash, folder);
