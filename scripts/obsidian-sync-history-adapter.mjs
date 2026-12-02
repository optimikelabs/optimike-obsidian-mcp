#!/usr/bin/env node
// Read-only access to Obsidian Sync version history through the installed
// obsidian-headless client. The client exposes no public history API, so this
// adapter loads the installed client in memory, after checking that its exact
// bytes are a qualified release, and stops it before any file synchronization.
// No client code is copied: only short anchors locate the three hook points.
//
// Usage: obsidian-sync-history-adapter.mjs --ob-cli <cli.js> --path <reader directory>
// The reader directory must be linked to the remote vault (`ob sync-setup`) as
// its own device and must not be the vault the server writes to.
// Protocol: one JSON object per line on stdin ({id, path, sinceMs}) and stdout.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import readline from "node:readline";

const QUALIFIED = {
  "0.0.14": {
    sha256: "c6307dc72c00bcf6f22093fb3e0eb91fdc417fc9dd05884ff2c36e5a19cd0196",
    anchors: {
      sync: "async _sync(){let e=await this.getServer();if(!e)return!1;",
      allow: "_allowSyncFile(e,t){",
      push: "async push(e,t,i,n,r,o,a,l){",
    },
  },
};
const MAX_PAGES = 200;
const CACHE_LIMIT = 4000;

const emit = message => process.stdout.write(JSON.stringify(message) + "\n");
function argument(name) {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
}

const cli = argument("--ob-cli");
const reader = argument("--path");
if (!cli || !reader) {
  emit({ type: "refused", reason: "usage" });
  process.exit(2);
}
const cliPath = realpathSync(cli);
const source = readFileSync(cliPath);
const sha256 = createHash("sha256").update(source).digest("hex");
let version;
try {
  version = JSON.parse(readFileSync(path.join(path.dirname(cliPath), "package.json"), "utf8")).version;
} catch {
  version = null;
}
const release = typeof version === "string" && Object.hasOwn(QUALIFIED, version) ? QUALIFIED[version] : undefined;
if (!release || release.sha256 !== sha256) {
  emit({ type: "refused", reason: "unqualified_client", client: { version, sha256 } });
  process.exit(3);
}
let code = source.toString("utf8");
const hooks = {
  sync: "return globalThis.__optimikeSyncHistory(e,this);",
  allow: "return!1;",
  push: "throw Error('read-only history adapter');",
};
for (const [name, anchor] of Object.entries(release.anchors)) {
  const at = code.indexOf(anchor);
  if (at < 0 || code.indexOf(anchor, at + 1) >= 0) {
    emit({ type: "refused", reason: "anchor_mismatch", client: { version, sha256 } });
    process.exit(3);
  }
  code = code.slice(0, at + anchor.length) + hooks[name] + code.slice(at + anchor.length);
}
if (code.startsWith("#!")) code = "//" + code.slice(2);

const cache = new Map();
async function history(server, request) {
  const versions = [];
  let last = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const reply = await server.listHistory(request.path, last);
    const items = reply?.items ?? [];
    let older = false;
    for (const row of items) {
      if (row.path !== request.path) throw new Error("History returned another path.");
      if (typeof request.sinceMs === "number" && row.ts < request.sinceMs) { older = true; continue; }
      let body = cache.get(row.uid);
      if (!body) {
        if (row.deleted || row.folder) body = { sha256: null, text: null };
        else {
          const bytes = Buffer.from(await server.pull(row.uid));
          body = { sha256: createHash("sha256").update(bytes).digest("hex"), text: bytes.toString("utf8") };
        }
        cache.set(row.uid, body);
        if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
      }
      versions.push({ uid: row.uid, device: row.device, ts: row.ts, deleted: !!row.deleted, size: row.size ?? null,
        relatedpath: row.relatedpath ?? null, ...body });
    }
    if (!items.length || !reply.more || older) return { versions, complete: true };
    last = items[items.length - 1].uid;
  }
  return { versions, complete: false };
}

globalThis.__optimikeSyncHistory = async (initial, sync) => {
  let server = initial;
  emit({ type: "ready", client: { version, sha256 } });
  const lines = readline.createInterface({ input: process.stdin });
  for await (const line of lines) {
    let request;
    try { request = JSON.parse(line); } catch { continue; }
    try {
      let result;
      try { result = await history(server, request); }
      catch {
        server = await sync.getServer();
        if (!server) throw new Error("Sync server unavailable.");
        result = await history(server, request);
      }
      emit({ id: request.id, ok: true, ...result });
    } catch (error) {
      emit({ id: request.id, ok: false, error: String(error?.message ?? error).slice(0, 300) });
    }
  }
  process.exit(0);
};

// Client messages go to stderr; stdout carries only the protocol.
for (const level of ["log", "info", "warn", "debug"]) {
  console[level] = (...parts) => process.stderr.write(parts.map(String).join(" ") + "\n");
}
process.argv = [process.execPath, cliPath, "sync", "--path", reader];
const loaded = new Module(cliPath);
loaded.filename = cliPath;
loaded.paths = Module._nodeModulePaths(path.dirname(cliPath));
loaded._compile(code, cliPath);
