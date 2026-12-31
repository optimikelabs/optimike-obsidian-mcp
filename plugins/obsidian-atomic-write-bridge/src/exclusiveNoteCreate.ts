import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, realpathSync, readSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nativeNotePath } from "../../../src/services/nativeNoteMoveContract.js";
import { hasFoldedNameCollision } from "../../../src/services/noteNameRules.js";
import { NOTE_CREATE_MAX_BYTES, noteCreateHash } from "../../../src/services/noteCreateContract.js";

export class NoteCreateExists extends Error {}
type Inspection = { exists: false } | { exists: true; content: string; sha256: string };

/** Local filesystem only. Parent directories must already exist and remain ordinary. */
export class ExclusiveNoteCreateFiles {
  private readonly root: string;
  /** `validatePath` selects the file kind; Markdown by default. */
  constructor(private readonly configuredRoot: string,
    private readonly validatePath: (logical: string) => string = nativeNotePath) { this.root = realpathSync(configuredRoot); }
  /** `undefined` when a parent folder is missing: nothing can exist at that path. Unsafe parents still throw. */
  private find(logical: string): string | undefined {
    this.validatePath(logical);
    // Windows answers ENOENT below a file: a replaced root must not pass for a missing folder.
    if (realpathSync(this.configuredRoot) !== this.root || !lstatSync(this.root).isDirectory()) throw new Error("create_root_changed");
    const parts = logical.split("/");
    let current = this.root;
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      let stat;
      try { stat = lstatSync(current); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
      if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(current) !== current) {
        throw new Error("create_parent_unsupported");
      }
    }
    return path.join(current, parts.at(-1)!);
  }
  hasParent(logical: string): boolean {
    const filename = this.find(logical);
    if (filename === undefined) return false;
    try { return lstatSync(path.dirname(filename)).isDirectory(); } catch { return false; }
  }
  /** For a creation: its parent folders must exist. */
  private location(logical: string): string {
    const filename = this.find(logical);
    if (filename === undefined) throw Object.assign(new Error("create_parent_missing"), { code: "ENOENT" });
    return filename;
  }
  /** True when a sibling differs only by case or Unicode form (same file on Windows/macOS, a sync trap elsewhere). */
  hasFoldedSibling(logical: string): boolean {
    const filename = this.location(logical);
    let names: string[];
    try { names = readdirSync(path.dirname(filename)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    return hasFoldedNameCollision(path.basename(filename), names);
  }
  /** After the fact: a note whose folder was moved or deleted since is absent, not unreadable. */
  observe(logical: string): Inspection {
    return this.find(logical) === undefined ? { exists: false } : this.inspect(logical);
  }
  /** Before a creation: a missing parent folder is an error. */
  inspect(logical: string): Inspection {
    const filename = this.location(logical);
    let stat;
    try { stat = lstatSync(filename); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.location(logical); // The folder may have gone since it was checked.
      return { exists: false };
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > NOTE_CREATE_MAX_BYTES) throw new Error("create_target_unsupported");
    const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = fstatSync(fd);
      if (before.dev !== stat.dev || before.ino !== stat.ino || before.size > NOTE_CREATE_MAX_BYTES) throw new Error("create_target_changed");
      const buffer = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (!count) break;
        offset += count;
      }
      const bytes = buffer.subarray(0, offset), after = fstatSync(fd), current = lstatSync(filename);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || current.dev !== after.dev || current.ino !== after.ino ||
          current.isSymbolicLink() || after.nlink !== 1 || bytes.length > NOTE_CREATE_MAX_BYTES) throw new Error("create_target_changed");
      const content = bytes.toString("utf8");
      if (!bytes.equals(Buffer.from(content, "utf8"))) throw new Error("create_encoding_unsupported");
      return { exists: true, content, sha256: noteCreateHash(content) };
    } finally { closeSync(fd); }
  }
  create(logical: string, content: string): { sha256: string } {
    if (Buffer.byteLength(content, "utf8") > NOTE_CREATE_MAX_BYTES) throw new Error("create_size_limit");
    const filename = this.location(logical);
    let fd: number;
    try { fd = openSync(filename, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new NoteCreateExists(); throw error; }
    // No await between exclusive creation and data fsync: the Obsidian event loop sees complete bytes.
    // A process/OS failure can still leave a partial new file; never overwrite/delete it as recovery.
    try {
      writeFileSync(fd, content, { encoding: "utf8" });
      fsyncSync(fd);
      const stat = fstatSync(fd);
      if (stat.nlink !== 1 || stat.size !== Buffer.byteLength(content, "utf8")) throw new Error("create_effect_unproven");
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) throw new Error("create_effect_unproven");
        offset += count;
      }
      if (!bytes.equals(Buffer.from(content, "utf8"))) throw new Error("create_effect_unproven");
      const current = lstatSync(filename);
      if (current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino) throw new Error("create_effect_unproven");
      return { sha256: noteCreateHash(content) };
    } finally { closeSync(fd); }
  }
}
