import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { SetupStop } from "./report.js";

export const sha256 = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

export function readIfPresent(file: string): Buffer | undefined {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A symlinked configuration (dotfiles repository) stays a symlink. */
function writeTarget(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

/** Writes beside the target, flushes, then renames: a reader sees old or new, never half. */
export function writeAtomic(file: string, data: Buffer | string, mode = 0o600): void {
  const target = writeTarget(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const existing = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : mode;
  const temporary = `${target}.optimike-${randomUUID()}`;
  const handle = fs.openSync(temporary, "wx", existing);
  try {
    fs.writeFileSync(handle, data);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  try {
    renameWithRetry(temporary, target);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/** Windows antivirus and indexers hold files for a few milliseconds. */
export function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/**
 * Edits a file another program may also write. The new content is computed
 * from the bytes just read, and written only if they are still there.
 */
export function editFile(
  file: string,
  backupDirectory: string | undefined,
  edit: (current: string) => string,
): { changed: boolean; backup?: string } {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const before = readIfPresent(file);
    const text = before?.toString("utf8") ?? "";
    if (before && !Buffer.from(text, "utf8").equals(before)) {
      throw new SetupStop(
        "CONFIG_UNREADABLE",
        `${file} is not valid UTF-8 text. It was left untouched.`,
        "Tell the user. Do not rewrite this file yourself.",
      );
    }
    const after = edit(text);
    if (after === text) return { changed: false };
    let backup: string | undefined;
    if (before && backupDirectory) {
      fs.mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
      const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
      backup = path.join(backupDirectory, `${stamp}-${sha256(file).slice(0, 8)}-${path.basename(file)}`);
      fs.writeFileSync(backup, before, { mode: 0o600 });
    }
    const now = readIfPresent(file);
    if (before ? now?.equals(before) : now === undefined) {
      writeAtomic(file, after);
      return { changed: true, backup };
    }
  }
  throw new SetupStop(
    "CONFIG_BUSY",
    `${file} keeps changing while it is edited. It was left untouched.`,
    "Ask the user to close the application that owns this file, then run the same command again.",
  );
}

export function parseJsonObject(text: string, file: string): Record<string, unknown> {
  const source = text.replace(/^\uFEFF/u, "");
  if (source.trim() === "") return {};
  const errors: ParseError[] = [];
  const value: unknown = parse(source, errors, { allowTrailingComma: false, disallowComments: true });
  if (errors.length > 0 || typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SetupStop(
      "CONFIG_INVALID",
      `${file} is not a valid JSON object. It was left untouched.`,
      "Tell the user which file is damaged and ask them to repair it. Do not rewrite it yourself.",
    );
  }
  return value as Record<string, unknown>;
}

/** Sets or removes (undefined) one JSON value and keeps every other byte. */
export function setJson(text: string, file: string, keys: string[], value: unknown): string {
  parseJsonObject(text, file);
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = text.slice(bom.length).trim() === "" ? "{}\n" : text.slice(bom.length);
  // No formatting options: jsonc-parser would otherwise rewrite the neighbouring entries.
  const edits = modify(source, keys, value, {});
  return bom + applyEdits(source, edits);
}
