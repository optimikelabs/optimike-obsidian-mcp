// Recovery after a crash confirms an intent only when the published file is the very file staged (its identity), not
// merely the same bytes: since equal bytes never confirm (I3), this check is the one confirmation that does not come
// straight from publish(). The real filesystem backend crashes in a child (fork) before or after the atomic exchange;
// during the downtime a tool may leave the same bytes, in a new file or in place. Witness of the I3 review of ff64b775.
// Prints {name, delivered, expect, ok} lines; exits 1 when one is wrong. Needs a native exchange (Linux, macOS).
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, statSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const checkout = fileURLToPath(new URL("../../", import.meta.url));
const [role, vaultArg, stateArg, planRef, key, mode] = process.argv.slice(2);
const dist = file => pathToFileURL(path.join(checkout, "dist", file)).href;
const initial = "Inventaire.\nLigne humaine.\n";
const published = "Inventaire.\nLigne humaine.\nLigne serveur.\n";

async function load() {
  const { FilesystemNoteBackend } = await import(dist("services/operations/filesystemNoteBackend.js"));
  const { ObsidianNoteReplaceJournal } = await import(dist("services/operations/obsidianNoteReplaceJournal.js"));
  const { ObsidianNoteReplaceOperationAdapter } = await import(dist("services/operations/obsidianNoteReplaceOperationAdapter.js"));
  const { nativeFilesystemExchange } = await import(dist("services/operations/filesystemAtomicExchange.js"));
  return { FilesystemNoteBackend, ObsidianNoteReplaceJournal, ObsidianNoteReplaceOperationAdapter, nativeFilesystemExchange };
}

if (role === "child") {
  const m = await load();
  const journal = new m.ObsidianNoteReplaceJournal(stateArg);
  // The producer dies right before the exchange, or right after it (before the publication acknowledgement).
  const exchange = () => (target, stage) => {
    if (mode === "before") process.exit(95);
    m.nativeFilesystemExchange()(target, stage);
    process.exit(96);
  };
  const backend = new m.FilesystemNoteBackend(vaultArg, stateArg, journal, Date.now, undefined, exchange);
  backend.setPublishedListener(() => {});
  const adapter = new m.ObsidianNoteReplaceOperationAdapter(backend, journal, undefined, { filesystem: backend });
  await adapter.apply(planRef, key);
  process.exit(97); // the crash point was not reached
}

if (process.platform !== "linux" && process.platform !== "darwin") {
  console.log(JSON.stringify({ skipped: `no native exchange on ${process.platform}` }));
  process.exit(0);
}

await import("./isolated-state.mjs");
process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
process.env.OPTIMIKE_VAULT_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const results = [];
async function scenario(name, crash, downtime, expectConfirmed) {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-identity-"));
  try {
    const vault = path.join(root, "vault");
    // The headless backend needs a known date policy: the date plugin, configured as in the other headless tests.
    const plugin = path.join(vault, ".obsidian", "plugins", "frontmatter-date-manager");
    mkdirSync(plugin, { recursive: true });
    writeFileSync(path.join(vault, ".obsidian", "community-plugins.json"), JSON.stringify(["frontmatter-date-manager"]));
    writeFileSync(path.join(plugin, "data.json"), JSON.stringify({ headerCreated: "created_at", headerUpdated: "updated_at",
      headerLastViewed: "viewed_at", enableAutoUpdate: true, enableCreateTime: true, enableModifiedTime: true, enableLastViewed: true,
      enableNumberProperties: false, dateFormat: "yyyy-MM-dd'T'HH:mm:ss", timezone: "", filterRules: "**", countUpdatesEnabled: false,
      postUpdateCommand: "", inversionFixStrategy: "disabled", minSecondsBetweenSaves: 30, hashTrackingMode: "both" }));
    const state = path.join(root, "journal.sqlite");
    const file = path.join(vault, "Note.md");
    writeFileSync(file, initial);
    process.env.OBSIDIAN_VAULT = vault;
    const m = await load();
    let journal = new m.ObsidianNoteReplaceJournal(state);
    let backend = new m.FilesystemNoteBackend(vault, state, journal, Date.now);
    let adapter = new m.ObsidianNoteReplaceOperationAdapter(backend, journal, undefined, { filesystem: backend });
    const plan = await adapter.plan({ path: "Note.md", idempotencyKey: name, nextContent: published });
    journal.close();
    const child = fork(fileURLToPath(import.meta.url), ["child", vault, state, plan.planRef, name, crash],
      { stdio: ["ignore", "ignore", "inherit", "ipc"], env: process.env });
    const [code] = await once(child, "exit");
    const inoBefore = statSync(file).ino;
    // During the downtime, a tool outside the governed journal leaves the very same bytes.
    if (downtime === "rename") { const tmp = path.join(vault, ".tool.tmp"); writeFileSync(tmp, published); renameSync(tmp, file); }
    if (downtime === "inplace") writeFileSync(file, published);
    const inoAfter = statSync(file).ino;
    // Restart a day later: the child's lease has expired.
    const later = Date.now() + 86_400_000;
    journal = new m.ObsidianNoteReplaceJournal(state, { now: () => later });
    backend = new m.FilesystemNoteBackend(vault, state, journal, () => later);
    await backend.restoreInterruptedReplacements();
    const row = journal.get(plan.operationId);
    const pending = journal.pendingPublications().find(p => p.operationId === plan.operationId);
    const delivered = pending ? (pending.unconfirmed ? "unconfirmed" : "confirmed") : "absent";
    const expect = expectConfirmed ? "confirmed" : "unconfirmed";
    results.push({ name, crashExit: code, inode: inoBefore === inoAfter ? "same" : "changed",
      disk: readFileSync(file, "utf8") === published ? "published-bytes" : "other", status: row.status, delivered, expect, ok: delivered === expect });
    journal.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

await scenario("before-exchange+tool-rename-same-bytes", "before", "rename", false);
await scenario("before-exchange+tool-inplace-same-bytes", "before", "inplace", false);
await scenario("before-exchange-no-tool", "before", "none", false);
await scenario("after-exchange-nominal-recovery", "after", "none", true);
await scenario("after-exchange+tool-rename-same-bytes", "after", "rename", false);
for (const r of results) console.log(JSON.stringify(r));
process.exit(results.every(r => r.ok) ? 0 : 1);
