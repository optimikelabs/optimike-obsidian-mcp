import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { DEFAULT_SCHEMA, Type, dump, load } from "js-yaml";
import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { RequestContext } from "../utils/index.js";
import { extractInlineTags } from "./markdownTags.js";
import { assertNewNotePath, assertNoFoldedSibling } from "./noteNameMcp.js";
import { assertNotReadOnlyFile } from "./readOnlyFiles.js";
import { assertVisibleVaultWritePath } from "./hiddenVaultPath.js";
import { assertNoTemplateCodeCopied, deniedFolders } from "./deniedFolders.js";

export type VaultFileReadResult = {
  path: string;
  content: string;
  ctime: number;
  mtime: number;
  size: number;
  hash: string;
};

export type VaultFileWritePreconditions = {
  expectedHash?: string;
  expectedMtime?: number;
};

export type VaultTagLocation = "frontmatter" | "inline" | "both";

function hashContent(content: string): string {
  return createHash("sha1").update(content).digest("hex");
}

/** A date as the note writes it. The default schema reads a local time as UTC and writes it back so. Only that type
 * is replaced: a quoted date stays quoted, and every other YAML tag is read as before. */
class WrittenDate {
  constructor(private readonly text: string) {}
  toString() { return this.text; }
  // js-yaml turns a mapping key into its text only when it is not a plain object.
  get [Symbol.toStringTag]() { return "WrittenDate"; }
}
const FRONTMATTER_SCHEMA = DEFAULT_SCHEMA.extend({ implicit: [new Type("tag:yaml.org,2002:timestamp", {
  kind: "scalar",
  resolve: (text: unknown) => typeof text === "string"
    && /^\d{4}-\d\d?-\d\d?(?:(?:[Tt]|[ \t]+)\d\d?:\d\d:\d\d(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d\d?(?::?\d\d)?))?)?$/u.test(text),
  construct: (text: string) => new WrittenDate(text),
  instanceOf: WrittenDate,
  represent: value => String(value),
})] });

function splitFrontmatter(content: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u);
  const body = match ? content.slice(match[0].length) : content;
  const parsed = match ? load(match[1], { schema: FRONTMATTER_SCHEMA }) : {};
  return {
    frontmatter:
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? { ...(parsed as Record<string, unknown>) }
        : {},
    body,
  };
}

function renderWithFrontmatter(
  frontmatter: Record<string, unknown>,
  body: string,
): string {
  const yaml = dump(frontmatter, { schema: FRONTMATTER_SCHEMA, lineWidth: -1, noRefs: true }).trim();
  return `---\n${yaml}\n---\n${body}`;
}

function normalizeTag(tag: string): string {
  return tag.replace(/^#+/u, "").trim();
}

function uniqueTags(tags: string[]): string[] {
  return [...new Set(tags.map(normalizeTag).filter(Boolean))].sort();
}

export function extractMarkdownTags(content: string): {
  frontmatterTags: string[];
  inlineTags: string[];
  allTags: string[];
} {
  const { frontmatter, body } = splitFrontmatter(content);
  const frontmatterTags = Array.isArray(frontmatter.tags)
    ? uniqueTags(frontmatter.tags.map(String))
    : [];
  const inlineTags = uniqueTags(extractInlineTags(body));
  return {
    frontmatterTags,
    inlineTags,
    allTags: uniqueTags([...frontmatterTags, ...inlineTags]),
  };
}

function removeInlineTag(body: string, tag: string): string {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return body
    .replace(
      new RegExp(`(^|[\\s([{])#${escaped}(?=$|[\\s\\])}.,;:!?])`, "gu"),
      "$1",
    )
    .replace(/[ \t]{2,}/g, " ");
}

function replaceInlineTag(
  body: string,
  fromTag: string,
  toTag: string,
): string {
  const escaped = fromTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return body.replace(
    new RegExp(`(^|[\\s([{])#${escaped}(?=$|[\\s\\])}.,;:!?])`, "gu"),
    `$1#${toTag}`,
  );
}

/**
 * Creation time as direct note reads report it: the reported birthtime, else
 * the inode change time. A zero birthtime means the filesystem keeps none. On
 * Linux a negative birthtime is a valid pre-epoch birth, and Windows always
 * reports one, the epoch included.
 */
export function fileCreationTimeMs(
  { birthtimeNs, ctimeNs }: Pick<BigIntStats, "birthtimeNs" | "ctimeNs">,
  platform: NodeJS.Platform = process.platform,
): number {
  const reported = birthtimeNs > 0n || platform === "win32" || (platform === "linux" && birthtimeNs !== 0n);
  const ns = reported ? birthtimeNs : ctimeNs;
  // Match Stats' millisecond conversion without casting epoch nanoseconds to a float.
  return Math.round(Number(ns / 1_000_000_000n) * 1_000 + Number(ns % 1_000_000_000n) / 1_000_000);
}

export class VaultFileService {
  private readonly vaultRoot: string;

  constructor(vaultRoot = config.obsidianVaultPath) {
    if (!vaultRoot) {
      throw new McpError(
        BaseErrorCode.CONFIGURATION_ERROR,
        "OBSIDIAN_VAULT is required for VaultFileService.",
        {},
      );
    }
    this.vaultRoot = path.resolve(vaultRoot);
  }

  resolveVaultPath(filePath: string, context: RequestContext): string {
    if (!filePath || path.isAbsolute(filePath)) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        "Vault file path must be a non-empty vault-relative path.",
        context,
      );
    }
    const normalized = path.normalize(filePath.replace(/^[/\\]+/u, ""));
    if (normalized === "." || normalized.startsWith("..")) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        "Vault file path cannot escape the vault root.",
        context,
      );
    }
    const absolutePath = path.resolve(this.vaultRoot, normalized);
    const relative = path.relative(this.vaultRoot, absolutePath);
    if (
      relative === "" ||
      relative.startsWith("..") ||
      path.isAbsolute(relative)
    ) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        "Resolved path escapes the vault root.",
        context,
      );
    }
    deniedFolders().assertAllowed(normalized);
    return absolutePath;
  }

  /**
   * A file that does not exist yet gets a NEW name: apply the shared
   * cross-platform rule and refuse a case/Unicode-folded sibling. Existing
   * files keep whatever legacy name they have.
   */
  async assertNewFileName(filePath: string, absolutePath: string): Promise<void> {
    if (await stat(absolutePath).then(() => true, () => false)) return;
    assertNewNotePath(filePath.replace(/^\/+/u, ""), { extensions: null });
    let siblings: string[];
    try { siblings = await readdir(path.dirname(absolutePath)); }
    catch { return; } // parent not created yet: nothing can collide
    assertNoFoldedSibling(path.basename(absolutePath), siblings);
  }

  /**
   * Every write of this service serves an agent-facing direct tool: none may
   * reach a hidden folder (`.obsidian/`, `.trash/`…), even through a link or a
   * short name. Reads stay open (Operon configuration, date policy).
   */
  private async assertVisibleWriteTarget(absolutePath: string): Promise<void> {
    assertVisibleVaultWritePath(path.relative(this.vaultRoot, absolutePath));
    let real: string | undefined;
    for (let current = absolutePath; ; ) {
      real = await realpath(current).catch(() => undefined);
      if (real) break;
      const parent = path.dirname(current);
      if (parent === current) return;
      current = parent;
    }
    const relative = path.relative(await realpath(this.vaultRoot), real);
    // An escape keeps its own refusal from the real-path checks below.
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return;
    assertVisibleVaultWritePath(relative);
  }

  /**
   * Refuse a file the owner protects (`OBSIDIAN_READ_ONLY_FILES`), under the
   * name asked for and under the one on disk (a link, a short name). Every
   * write asks it; a dry run asks it too, so it never promises a refused write.
   */
  async assertNotReadOnly(filePath: string, context: RequestContext): Promise<void> {
    if (!config.readOnlyFiles.length) return;
    const absolutePath = this.resolveVaultPath(filePath, context);
    assertNotReadOnlyFile(absolutePath);
    const real = await realpath(absolutePath).catch(() => undefined);
    if (real) assertNotReadOnlyFile(real);
  }

  private async assertRealPathInsideVault(
    absolutePath: string,
    context: RequestContext,
  ): Promise<void> {
    const [realVaultRoot, realTarget] = await Promise.all([
      realpath(this.vaultRoot),
      realpath(absolutePath),
    ]);
    const relative = path.relative(realVaultRoot, realTarget);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new McpError(
        BaseErrorCode.VALIDATION_ERROR,
        "Resolved real path escapes the vault root.",
        { ...context, realVaultRoot, realTarget },
      );
    }
  }

  private async assertParentRealPathInsideVault(
    absolutePath: string,
    context: RequestContext,
  ): Promise<void> {
    let current = path.dirname(absolutePath);
    while (true) {
      try {
        await this.assertRealPathInsideVault(current, context);
        return;
      } catch (error) {
        if (
          error instanceof McpError &&
          error.code === BaseErrorCode.VALIDATION_ERROR
        ) {
          throw error;
        }
        const parent = path.dirname(current);
        if (parent === current) {
          throw new McpError(
            BaseErrorCode.VALIDATION_ERROR,
            "Unable to verify parent real path inside the vault root.",
            { ...context, absolutePath },
          );
        }
        current = parent;
      }
    }
  }

  private assertWritePreconditions(
    current: VaultFileReadResult,
    preconditions: VaultFileWritePreconditions | undefined,
    context: RequestContext,
  ): void {
    if (
      preconditions?.expectedHash &&
      current.hash !== preconditions.expectedHash
    ) {
      throw new McpError(
        BaseErrorCode.CONFLICT,
        "File changed since the caller-provided expectedHash.",
        {
          ...context,
          expectedHash: preconditions.expectedHash,
          actualHash: current.hash,
          path: current.path,
        },
      );
    }

    if (
      typeof preconditions?.expectedMtime === "number" &&
      current.mtime !== Math.round(preconditions.expectedMtime)
    ) {
      throw new McpError(
        BaseErrorCode.CONFLICT,
        "File changed since the caller-provided expectedMtime.",
        {
          ...context,
          expectedMtime: Math.round(preconditions.expectedMtime),
          actualMtime: current.mtime,
          path: current.path,
        },
      );
    }
  }

  async readBirthtime(filePath: string, context: RequestContext): Promise<number | undefined> {
    const absolutePath = this.resolveVaultPath(filePath, context);
    await this.assertRealPathInsideVault(absolutePath, context);
    return fileCreationTimeMs(await stat(absolutePath, { bigint: true }));
  }

  async read(
    filePath: string,
    context: RequestContext,
  ): Promise<VaultFileReadResult> {
    const absolutePath = this.resolveVaultPath(filePath, context);
    await this.assertRealPathInsideVault(absolutePath, context);
    const [content, fileStat] = await Promise.all([
      readFile(absolutePath, "utf8"),
      stat(absolutePath),
    ]);
    return {
      path: filePath.replace(/\\/g, "/").replace(/^\/+/u, ""),
      content,
      ctime: Math.round(fileStat.ctimeMs),
      mtime: Math.round(fileStat.mtimeMs),
      size: fileStat.size,
      hash: hashContent(content),
    };
  }

  async writeAtomic(
    filePath: string,
    content: string,
    context: RequestContext,
  ): Promise<VaultFileReadResult> {
    const absolutePath = this.resolveVaultPath(filePath, context);
    await this.assertVisibleWriteTarget(absolutePath);
    await this.assertNotReadOnly(filePath, context);
    await this.assertNewFileName(filePath, absolutePath);
    await this.assertParentRealPathInsideVault(absolutePath, context);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await this.assertRealPathInsideVault(path.dirname(absolutePath), context);
    await this.assertVisibleWriteTarget(path.dirname(absolutePath));
    const tempPath = `${absolutePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(tempPath, content, "utf8");
      await rename(tempPath, absolutePath);
    } catch (error) {
      await rm(tempPath, { force: true });
      throw error;
    }
    return this.read(filePath, context);
  }

  async updateWholeFile(
    filePath: string,
    mode: "append" | "prepend" | "overwrite",
    content: string,
    context: RequestContext,
    preconditions?: VaultFileWritePreconditions,
  ): Promise<VaultFileReadResult> {
    let existing = "";
    try {
      const current = await this.read(filePath, context);
      this.assertWritePreconditions(current, preconditions, context);
      existing = current.content;
    } catch (error) {
      if (error instanceof McpError) {
        throw error;
      }
      if (
        preconditions?.expectedHash ||
        typeof preconditions?.expectedMtime === "number"
      ) {
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Cannot satisfy write preconditions because the target file does not exist.",
          { ...context, filePath, preconditions },
        );
      }
      existing = "";
    }
    const next =
      mode === "append"
        ? `${existing}${content}`
        : mode === "prepend"
          ? `${content}${existing}`
          : content;
    return this.writeAtomic(filePath, next, context);
  }

  async searchReplace(
    filePath: string,
    replacements: Array<{ search: string; replace: string }>,
    context: RequestContext,
    preconditions?: VaultFileWritePreconditions,
  ): Promise<{ result: VaultFileReadResult; replacementsApplied: number }> {
    const current = await this.read(filePath, context);
    this.assertWritePreconditions(current, preconditions, context);
    let next = current.content;
    let replacementsApplied = 0;
    for (const replacement of replacements) {
      const before = next;
      next = next.split(replacement.search).join(replacement.replace);
      if (next !== before) {
        replacementsApplied++;
      }
    }
    return {
      result: await this.writeAtomic(filePath, next, context),
      replacementsApplied,
    };
  }

  async setFrontmatterKey(
    filePath: string,
    key: string,
    value: unknown,
    context: RequestContext,
    preconditions?: VaultFileWritePreconditions,
  ): Promise<{ result: VaultFileReadResult; value: unknown }> {
    const current = await this.read(filePath, context);
    this.assertWritePreconditions(current, preconditions, context);
    const { frontmatter, body } = splitFrontmatter(current.content);
    frontmatter[key] = value;
    return {
      result: await this.writeAtomic(
        filePath,
        renderWithFrontmatter(frontmatter, body),
        context,
      ),
      value,
    };
  }

  async setFrontmatterKeys(
    filePath: string,
    values: Record<string, unknown>,
    context: RequestContext,
    preconditions?: VaultFileWritePreconditions,
  ): Promise<{ result: VaultFileReadResult; values: Record<string, unknown> }> {
    const current = await this.read(filePath, context);
    this.assertWritePreconditions(current, preconditions, context);
    const { frontmatter, body } = splitFrontmatter(current.content);
    for (const [key, value] of Object.entries(values)) {
      frontmatter[key] = value;
    }
    return {
      result: await this.writeAtomic(
        filePath,
        renderWithFrontmatter(frontmatter, body),
        context,
      ),
      values,
    };
  }

  async manageFrontmatterTags(
    filePath: string,
    operation: "add" | "remove" | "list",
    tags: string[],
    context: RequestContext,
    preconditions?: VaultFileWritePreconditions,
  ): Promise<{ result?: VaultFileReadResult; currentTags: string[] }> {
    const current = await this.read(filePath, context);
    const { frontmatter, body } = splitFrontmatter(current.content);
    const currentTags = Array.isArray(frontmatter.tags)
      ? frontmatter.tags.map(String)
      : [];
    if (operation === "list") {
      return { currentTags };
    }

    this.assertWritePreconditions(current, preconditions, context);
    const normalized = tags
      .map((tag) => tag.replace(/^#+/u, "").trim())
      .filter(Boolean);
    const nextTags =
      operation === "add"
        ? [...new Set([...currentTags, ...normalized])]
        : currentTags.filter((tag) => !normalized.includes(tag));

    if (nextTags.length > 0) {
      frontmatter.tags = nextTags;
    } else {
      delete frontmatter.tags;
    }

    return {
      result: await this.writeAtomic(
        filePath,
        renderWithFrontmatter(frontmatter, body),
        context,
      ),
      currentTags: nextTags,
    };
  }

  async manageTags(
    filePath: string,
    operation: "add" | "remove" | "list",
    tags: string[],
    location: VaultTagLocation,
    context: RequestContext,
    preconditions?: VaultFileWritePreconditions,
  ): Promise<{
    result?: VaultFileReadResult;
    frontmatterTags: string[];
    inlineTags: string[];
    currentTags: string[];
  }> {
    const current = await this.read(filePath, context);
    const { frontmatter, body } = splitFrontmatter(current.content);
    const currentFrontmatterTags = Array.isArray(frontmatter.tags)
      ? uniqueTags(frontmatter.tags.map(String))
      : [];
    const currentInlineTags = extractMarkdownTags(current.content).inlineTags;

    if (operation === "list") {
      return {
        frontmatterTags: currentFrontmatterTags,
        inlineTags: currentInlineTags,
        currentTags: uniqueTags([
          ...currentFrontmatterTags,
          ...currentInlineTags,
        ]),
      };
    }

    this.assertWritePreconditions(current, preconditions, context);
    const normalized = uniqueTags(tags);
    let nextFrontmatterTags = currentFrontmatterTags;
    let nextBody = body;

    if (location === "frontmatter" || location === "both") {
      nextFrontmatterTags =
        operation === "add"
          ? uniqueTags([...currentFrontmatterTags, ...normalized])
          : currentFrontmatterTags.filter((tag) => !normalized.includes(tag));
      if (nextFrontmatterTags.length > 0) {
        frontmatter.tags = nextFrontmatterTags;
      } else {
        delete frontmatter.tags;
      }
    }

    if (location === "inline" || location === "both") {
      const currentInlineSet = new Set(currentInlineTags);
      if (operation === "add") {
        const missing = normalized.filter((tag) => !currentInlineSet.has(tag));
        if (missing.length > 0) {
          nextBody = `${nextBody.trimEnd()}\n\n${missing
            .map((tag) => `#${tag}`)
            .join(" ")}\n`;
        }
      } else {
        for (const tag of normalized) {
          nextBody = removeInlineTag(nextBody, tag);
        }
      }
    }

    const result = await this.writeAtomic(
      filePath,
      renderWithFrontmatter(frontmatter, nextBody),
      context,
    );
    const nextTags = extractMarkdownTags(result.content);
    return {
      result,
      frontmatterTags: nextTags.frontmatterTags,
      inlineTags: nextTags.inlineTags,
      currentTags: nextTags.allTags,
    };
  }

  async renameTag(
    filePath: string,
    fromTag: string,
    toTag: string,
    context: RequestContext,
    preconditions?: VaultFileWritePreconditions,
  ): Promise<{
    result: VaultFileReadResult;
    before: ReturnType<typeof extractMarkdownTags>;
    after: ReturnType<typeof extractMarkdownTags>;
  }> {
    const current = await this.read(filePath, context);
    this.assertWritePreconditions(current, preconditions, context);
    const before = extractMarkdownTags(current.content);
    const normalizedFrom = normalizeTag(fromTag);
    const normalizedTo = normalizeTag(toTag);
    const { frontmatter, body } = splitFrontmatter(current.content);
    if (Array.isArray(frontmatter.tags)) {
      frontmatter.tags = uniqueTags(
        frontmatter.tags
          .map(String)
          .map((tag) =>
            normalizeTag(tag) === normalizedFrom ? normalizedTo : tag,
          ),
      );
    }
    const nextBody = replaceInlineTag(body, normalizedFrom, normalizedTo);
    const result = await this.writeAtomic(
      filePath,
      renderWithFrontmatter(frontmatter, nextBody),
      context,
    );
    return { result, before, after: extractMarkdownTags(result.content) };
  }

  async moveFile(
    sourcePath: string,
    targetPath: string,
    context: RequestContext,
    preconditions: VaultFileWritePreconditions,
    overwrite = false,
  ): Promise<{ previous: VaultFileReadResult; result: VaultFileReadResult }> {
    const previous = await this.read(sourcePath, context);
    this.assertWritePreconditions(previous, preconditions, context);
    // Obsidian sees a file moved from outside as a new one.
    assertNoTemplateCodeCopied(previous.content);
    const sourceAbsolutePath = this.resolveVaultPath(sourcePath, context);
    const targetAbsolutePath = this.resolveVaultPath(targetPath, context);
    await this.assertVisibleWriteTarget(sourceAbsolutePath);
    await this.assertVisibleWriteTarget(targetAbsolutePath);
    await this.assertNotReadOnly(sourcePath, context);
    await this.assertNotReadOnly(targetPath, context);
    await this.assertRealPathInsideVault(sourceAbsolutePath, context);
    await this.assertNewFileName(targetPath, targetAbsolutePath);
    await this.assertParentRealPathInsideVault(targetAbsolutePath, context);
    await mkdir(path.dirname(targetAbsolutePath), { recursive: true });
    await this.assertRealPathInsideVault(
      path.dirname(targetAbsolutePath),
      context,
    );
    await this.assertVisibleWriteTarget(path.dirname(targetAbsolutePath));

    if (!overwrite) {
      try {
        await stat(targetAbsolutePath);
        throw new McpError(
          BaseErrorCode.CONFLICT,
          "Target file already exists. Pass overwrite=true with a source precondition to replace it.",
          { ...context, sourcePath, targetPath },
        );
      } catch (error) {
        if (error instanceof McpError) {
          throw error;
        }
      }
    }

    await rename(sourceAbsolutePath, targetAbsolutePath);
    return {
      previous,
      result: await this.read(targetPath, context),
    };
  }

  async deleteFile(
    filePath: string,
    context: RequestContext,
    preconditions: VaultFileWritePreconditions,
  ): Promise<VaultFileReadResult> {
    const current = await this.read(filePath, context);
    this.assertWritePreconditions(current, preconditions, context);
    const absolutePath = this.resolveVaultPath(filePath, context);
    await this.assertVisibleWriteTarget(absolutePath);
    await this.assertNotReadOnly(filePath, context);
    await this.assertRealPathInsideVault(absolutePath, context);
    await rm(absolutePath, { force: false });
    return current;
  }
}
