/**
 * Barrel file for the VaultCacheService.
 */
export * from "./service.js";


import { config } from "../../../config/index.js";
import type { ObsidianRestApiService } from "../index.js";
import { VaultCacheService } from "./service.js";

export function createReadCache(rest?: ObsidianRestApiService, isolated = false) {
  return config.obsidianEnableCache ? new VaultCacheService(rest, isolated) : undefined;
}

export async function startReadCache(cache: VaultCacheService) {
  await cache.buildVaultCache();
  cache.startPeriodicRefresh();
}
