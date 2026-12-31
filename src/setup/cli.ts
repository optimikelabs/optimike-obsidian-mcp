#!/usr/bin/env node
/**
 * Entry point of the `optimike-obsidian-mcp` command. Without a setup
 * command it is the server, exactly as before.
 */
import { readFileSync } from "node:fs";
import type { SetupOptions } from "./setup.js";

const COMMANDS = ["guide", "setup", "update", "rollback", "uninstall"];
const [command = "", ...rest] = process.argv.slice(2);

if (!COMMANDS.includes(command)) {
  await import("../index.js");
} else {
  process.exitCode = await main();
}

async function main(): Promise<number> {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    console.log(`Node.js ${process.versions.node} is too old: 22.13 or later is required.`);
    console.log("\nRESULT: NODE_TOO_OLD\nNEXT: Ask the user to install the current LTS version from https://nodejs.org, then run the same command again.");
    return 3;
  }
  if (command === "guide") {
    console.log(readFileSync(new URL("../../llms-install.md", import.meta.url), "utf8"));
    return 0;
  }
  const { SetupStop } = await import("./report.js");
  try {
    const options = parse(rest);
    if (typeof options === "string") throw new SetupStop("UNKNOWN_OPTION", options, "Use only the options of the guide: npx -y optimike-obsidian-mcp@latest guide", 2);
    const commands = await import("./setup.js");
    const run = (): Promise<number> => commands[command as "setup" | "update" | "rollback" | "uninstall"](options);
    const { withSetupLock } = await import("./lock.js");
    return await (options.dryRun ? run() : withSetupLock(run));
  } catch (error) {
    if (error instanceof SetupStop) {
      console.log(`\n${error.message}\n\nRESULT: ${error.code}\nNEXT: ${error.next}`);
      return error.exitCode;
    }
    console.log(`\n${error instanceof Error ? error.message : String(error)}\n\nRESULT: UNEXPECTED_ERROR\nNEXT: Show this message to the user and stop. Running the same command again is safe.`);
    return 1;
  }
}

function parse(args: string[]): SetupOptions | string {
  const options: SetupOptions = { waitSeconds: 45 };
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index]!;
    const value = (): string | undefined => args[(index += 1)];
    if (name === "--dry-run") options.dryRun = true;
    else if (name === "--practice") options.practice = true;
    else if (name === "--replace") options.replace = true;
    else if (name === "--vault") options.vault = value();
    else if (name === "--clients") options.clients = value()?.split(",").map((id) => id.trim()).filter(Boolean);
    else if (name === "--wait") options.waitSeconds = Number(value());
    else if (name === "--writes") {
      const wanted = value();
      if (wanted !== "on" && wanted !== "off") return "--writes takes on or off.";
      options.writes = wanted;
    } else return `Unknown option: ${name}`;
  }
  if (!Number.isFinite(options.waitSeconds) || options.waitSeconds < 0 || options.waitSeconds > 600) return "--wait takes a number of seconds.";
  if (options.vault && options.practice) return "Choose --vault or --practice, not both.";
  return options;
}
