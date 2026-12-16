import { open, stat } from "node:fs/promises";
import { CORE_SCHEMA, load } from "js-yaml";

/**
 * Frontmatter properties of one note, as YAML wrote them. `malformed` marks a
 * note whose frontmatter block exists but does not parse to a mapping.
 */
export type IndexedProperties = {
  properties: Record<string, unknown>;
  /** NFC, lower-cased key to the first exact key with that spelling. */
  folded: Map<string, string>;
  malformed: boolean;
};

type Entry = IndexedProperties & { size: number; mtimeMs: number; ctimeMs: number; ino: number; weight: number };

const HEAD_BYTES = 64 * 1024;
const MAX_NOTE_BYTES = 16 * 1024 * 1024;
const frontmatterBlock = /^﻿?---\r?\n((?:[^\n]*\n)*?)---(?:[ \t]*\r?\n|[ \t]*$)/u;
const opening = /^﻿?---\r?\n/u;

/** Parse the frontmatter block at the start of a note. No block means no properties. */
export function parseDeclaredFrontmatter(text: string): IndexedProperties {
  const match = frontmatterBlock.exec(text);
  if (!match) return { properties: {}, folded: new Map(), malformed: false };
  let parsed: unknown;
  try {
    // CORE_SCHEMA keeps dates as written, as the other headless reads do.
    parsed = load(match[1]!, { schema: CORE_SCHEMA });
  } catch {
    return { properties: {}, folded: new Map(), malformed: true };
  }
  if (parsed === null || parsed === undefined) return { properties: {}, folded: new Map(), malformed: false };
  if (typeof parsed !== "object" || Array.isArray(parsed)) return { properties: {}, folded: new Map(), malformed: true };
  const properties = parsed as Record<string, unknown>;
  const folded = new Map<string, string>();
  for (const key of Object.keys(properties)) {
    const lower = key.normalize("NFC").toLowerCase();
    if (!folded.has(lower)) folded.set(lower, key);
  }
  return { properties, folded, malformed: false };
}

async function readHead(file: string, size: number): Promise<string> {
  const handle = await open(file, "r");
  try {
    const read = async (length: number) => {
      const buffer = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return buffer.subarray(0, offset).toString("utf8");
    };
    const head = await read(Math.min(size, HEAD_BYTES));
    // Read the whole note only when an opened block is not closed in the head.
    if (size > HEAD_BYTES && opening.test(head) && !frontmatterBlock.test(head)) return read(size);
    return head;
  } finally {
    await handle.close();
  }
}

export type PropertyRead = IndexedProperties | { skipped: "too_large" | "unreadable" };

export type PropertyIndexStats = { reused: number; refreshed: number };

/**
 * A bounded in-memory index of note properties. An entry is reused only while
 * the file keeps the same size, mtime, ctime and inode; any change rereads it.
 */
export class DeclaredPropertyIndex {
  private readonly entries = new Map<string, Entry>();
  private readonly inFlight = new Map<string, Promise<PropertyRead>>();
  private weight = 0;
  reused = 0;
  refreshed = 0;

  constructor(
    private readonly maxEntries = 100_000,
    private readonly maxWeight = 96 * 1024 * 1024,
    private readonly loadHead = readHead,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  async read(file: string, stats?: PropertyIndexStats): Promise<PropertyRead> {
    while (true) {
      const pending = this.inFlight.get(file);
      if (pending) {
        // Wait for the active read to finish, then re-verify disk metadata before
        // reusing the cached entry so concurrent writes are never served stale.
        await pending;
        continue;
      }
      const work = this.readOnce(file, stats).finally(() => {
        if (this.inFlight.get(file) === work) this.inFlight.delete(file);
      });
      this.inFlight.set(file, work);
      return work;
    }
  }

  private async readOnce(file: string, stats?: PropertyIndexStats): Promise<PropertyRead> {
    let info;
    try {
      info = await stat(file, { bigint: false });
    } catch {
      this.drop(file);
      return { skipped: "unreadable" };
    }
    if (!info.isFile()) {
      this.drop(file);
      return { skipped: "unreadable" };
    }
    const cached = this.entries.get(file);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs &&
        cached.ctimeMs === info.ctimeMs && cached.ino === info.ino) {
      this.entries.delete(file);
      this.entries.set(file, cached);
      this.reused++;
      if (stats) stats.reused++;
      return cached;
    }
    this.drop(file);
    if (info.size > MAX_NOTE_BYTES) return { skipped: "too_large" };
    let text: string;
    try {
      text = await this.loadHead(file, info.size);
    } catch {
      return { skipped: "unreadable" };
    }
    const parsed = parseDeclaredFrontmatter(text);
    const match = frontmatterBlock.exec(text);
    const entry: Entry = {
      ...parsed, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino,
      weight: 256 + 2 * (match?.[0].length ?? 0),
    };
    this.refreshed++;
    if (stats) stats.refreshed++;
    if (this.maxEntries > 0 && entry.weight <= this.maxWeight) {
      this.drop(file);
      this.entries.set(file, entry);
      this.weight += entry.weight;
      while (this.entries.size > this.maxEntries || this.weight > this.maxWeight) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.drop(oldest);
      }
    }
    return entry;
  }

  private drop(file: string): void {
    const entry = this.entries.get(file);
    if (!entry) return;
    this.weight -= entry.weight;
    this.entries.delete(file);
  }
}

const indexes = new Map<string, DeclaredPropertyIndex>();

/** One shared index per canonical vault root, for the life of the process. */
export function declaredPropertyIndex(root: string): DeclaredPropertyIndex {
  let index = indexes.get(root);
  if (!index) {
    index = new DeclaredPropertyIndex();
    indexes.set(root, index);
  }
  return index;
}

/** Run `task` over `items` with at most `limit` in flight, keeping input order. */
export async function mapBounded<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
