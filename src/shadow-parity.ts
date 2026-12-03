#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { setShadowPaused, shadowDirectory, shadowReport } from "./services/shadowParity/journal.js";

const command = process.argv[2] ?? "report";
try {
  const pause = command === "pause" || command === "resume";
  if (!pause && command !== "report") throw new Error("Use report, pause, or resume.");
  const vault = process.env.OBSIDIAN_VAULT;
  if (pause && !vault) throw new Error("Set OBSIDIAN_VAULT to the live vault location.");
  const roots = [fileURLToPath(new URL("../", import.meta.url)), vault,
    process.env.MCP_SHADOW_REPLICA].filter((root): root is string => Boolean(root));
  const directory = await shadowDirectory(roots, pause);
  if (pause) {
    await setShadowPaused(directory, command === "pause");
    console.log(JSON.stringify({ paused: command === "pause" }));
  } else {
    console.log(JSON.stringify(await shadowReport(directory), null, 2));
  }
} catch {
  console.error("Shadow parity command failed. Check arguments and private state permissions.");
  process.exitCode = 1;
}
