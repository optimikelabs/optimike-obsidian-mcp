import path from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { load } from "js-yaml";
import { config } from "./../config/index.js";
import type { VaultCacheService } from "./obsidianRestAPI/vaultCache/index.js";
import type {
  BaseSummary,
  BasesListResponse,
} from "./obsidianRestAPI/types.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import {
  createVaultExclusionMatcher,
  isVaultPathExcluded,
  normalizeVaultRelativePath,
} from "./vaultExclusions.js";

type ParsedBase = {
  id: string;
  path: string;
  name: string;
  config: Record<string, unknown>;
};

async function ensureCacheReady(
  vaultCacheService: VaultCacheService,
): Promise<void> {
  if (!vaultCacheService.isReady()) {
    await vaultCacheService.buildVaultCache();
    await vaultCacheService.waitUntilReady();
  }
  if (!(await vaultCacheService.waitUntilReady()) || !vaultCacheService.isReady()) {
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Shared vault cache reconciliation is incomplete.");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class LocalBasesService {
  private readonly vaultExclusionMatcher = createVaultExclusionMatcher(
    config.obsidianVaultExcludePatterns,
  );

  constructor(private readonly vaultCacheService: VaultCacheService) {}

  private async listParsedBases(): Promise<ParsedBase[]> {
    await ensureCacheReady(this.vaultCacheService);
    const parsedBases: ParsedBase[] = [];
    const walk = async (directory: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        const absolutePath = path.join(directory, entry.name);
        const relativePathForPolicy = normalizeVaultRelativePath(
          path.relative(config.obsidianVaultPath!, absolutePath),
        );
        if (
          isVaultPathExcluded(relativePathForPolicy, this.vaultExclusionMatcher)
        ) {
          continue;
        }
        if (entry.isDirectory()) {
          await walk(absolutePath);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".base")) continue;
        const relativePath = path
          .relative(config.obsidianVaultPath!, absolutePath)
          .replace(/\\/gu, "/");
        const content = await readFile(absolutePath, "utf8");
        const parsed = load(content);
        parsedBases.push({
          id: relativePath,
          path: relativePath,
          name: path.basename(relativePath, ".base"),
          config: isRecord(parsed) ? parsed : {},
        });
      }
    };

    if (!config.obsidianVaultPath) {
      return [];
    }
    await walk(config.obsidianVaultPath);

    return parsedBases.sort((a, b) => a.path.localeCompare(b.path));
  }

  async listBases(): Promise<BasesListResponse & { source: "local-fallback" }> {
    const bases: BaseSummary[] = (await this.listParsedBases()).map((base) => ({
      id: base.id,
      name: base.name,
      path: base.path,
    }));
    return {
      source: "local-fallback",
      bases,
    };
  }
}
