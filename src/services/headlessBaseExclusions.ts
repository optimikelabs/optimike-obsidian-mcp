import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { McpError } from "../types-global/errors.js";
import { requiresDesktop } from "./headlessBaseSelectionCompiler.js";

const maxBytes = 256 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

export async function readBaseExclusionSettings(root: string): Promise<string | undefined> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.name.startsWith(".") || entry.name === ".obsidian" ||
          !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const alternate = await lstat(path.join(root, entry.name, "app.json")).catch(error => {
        if (!missing(error)) throw error;
      });
      if (alternate) return requiresDesktop("obsidian_config_directory");
    }
    const directory = path.join(root, ".obsidian");
    const folder = await lstat(directory).catch(error => {
      if (!missing(error)) throw error;
    });
    if (!folder) return undefined;
    if (!folder.isDirectory() || await realpath(directory) !== directory) {
      return requiresDesktop("obsidian_config_directory");
    }
    const filename = path.join(directory, "app.json");
    const info = await lstat(filename).catch(error => {
      if (!missing(error)) throw error;
    });
    if (!info) return undefined;
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) {
      return requiresDesktop("obsidian_excluded_files");
    }
    const handle = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile() ||
          await realpath(filename) !== filename) return requiresDesktop("obsidian_excluded_files");
      const bytes = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const current = await lstat(filename);
      if (length > maxBytes || length !== opened.size || !current.isFile() ||
          current.nlink !== 1 || current.dev !== opened.dev || current.ino !== opened.ino ||
          current.size !== opened.size || current.mtimeMs !== opened.mtimeMs ||
          current.ctimeMs !== opened.ctimeMs || await realpath(filename) !== filename) {
        return requiresDesktop("obsidian_excluded_files");
      }
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof McpError) throw error;
    return requiresDesktop("obsidian_excluded_files");
  }
}

export function compileBaseExclusions(settings: string | undefined): (file: string) => boolean {
  try {
    // Desktop does not load app.json with a BOM. Refuse invalid JSON instead of repairing it.
    const parsed: unknown = settings === undefined ? {} : JSON.parse(settings);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return requiresDesktop("obsidian_excluded_files");
    }
    const filters = Object.hasOwn(parsed, "userIgnoreFilters") ?
      (parsed as Record<string, unknown>).userIgnoreFilters : null;
    if (filters === null) return () => false;
    if (!Array.isArray(filters) || filters.length > 256) return requiresDesktop("obsidian_excluded_files");
    const patterns: RegExp[] = [];
    for (const filter of filters) {
      if (typeof filter !== "string" || filter.length > 1024) return requiresDesktop("obsidian_excluded_files");
      const value = filter.trim();
      if (!value) continue;
      if (value.length > 2 && value.startsWith("/") && value.endsWith("/")) {
        const expression = value.slice(1, -1);
        // Only run bounded expressions. More complex patterns require Desktop.
        if (!/^\^?(?:[a-zA-Z0-9 _/\-]|\\\.)+\$?$/u.test(expression)) {
          return requiresDesktop("obsidian_excluded_files");
        }
        patterns.push(new RegExp(expression, "i"));
      } else {
        patterns.push(new RegExp("^" + value.replace(/[.?*+^$[\]\\(){}|-]/gu, "\\$&"), "i"));
      }
    }
    return file => patterns.some(pattern => pattern.test(file));
  } catch {
    return requiresDesktop("obsidian_excluded_files");
  }
}
