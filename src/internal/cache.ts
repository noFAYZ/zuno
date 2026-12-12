import { invoke } from "@tauri-apps/api/core";
import { clearArtworkCache } from "./artworkCache";
import { cacheStore } from "./cache/store";
import type {
  CacheReadOptions,
  CacheStats,
  CacheWriteOptions,
  LegacyCacheMigrateResult,
  LegacyCacheStatus,
} from "./cache/types";

export * from "./cache/types";
export * from "./cache/policy";
export * from "./cache/boundedMemoryMap";
export * from "./cache/invalidationBus";
export * from "./cache/requestGuard";
export {
  CacheStore,
  cacheStore,
  createTauriCacheBackend,
  DEFAULT_CACHE_SIZE_GB,
  DEFAULT_CACHE_SIZE_MB,
  getActiveCacheScope,
  setActiveCacheScope,
  setCacheLowMemoryMode,
  subscribeActiveCacheScope,
  useActiveCacheScope,
} from "./cache/store";
export type { CacheBackend } from "./cache/store";

export function getCachedJson<T>(key: string, options?: CacheReadOptions): Promise<T | null> {
  return cacheStore.getJson<T>(key, options);
}

export function getCacheEntryWithMeta<T>(key: string, options?: CacheReadOptions) {
  return cacheStore.getEntryWithMeta<T>(key, options);
}

export function setCachedJson<T>(
  key: string,
  value: T,
  options?: CacheWriteOptions,
): Promise<boolean> {
  return cacheStore.setJson<T>(key, value, options);
}

export function removeCachedKey(key: string): Promise<boolean> {
  return cacheStore.removeKey(key);
}

export function invalidateCachePrefix(prefix: string): Promise<number> {
  return cacheStore.invalidatePrefix(prefix);
}

export function clearCacheCategory(
  category: Parameters<typeof cacheStore.clearCategory>[0],
): Promise<CacheStats> {
  return cacheStore.clearCategory(category);
}

export function getCacheStats(): Promise<CacheStats> {
  return cacheStore.getStats();
}

export function getCacheStorageStatus() {
  return cacheStore.getStorageStatus();
}

export function getCacheCategoryStats() {
  return cacheStore.getCategoryStats();
}

export function setCacheMaxBytes(maxBytes: number): Promise<CacheStats> {
  return cacheStore.setMaxBytes(maxBytes);
}

export function setCacheSyncProfile(profile: Parameters<typeof cacheStore.setSyncProfile>[0]): void {
  cacheStore.setSyncProfile(profile);
}

export function setCacheMemoEnabled(enabled: boolean): void {
  cacheStore.setMemoEnabled(enabled);
}

export function setSearchBrowseCachingEnabled(enabled: boolean): Promise<CacheStats> {
  return cacheStore.setSearchBrowseCachingEnabled(enabled);
}

export function trimCacheMemory(options?: { aggressive?: boolean }): Promise<void> {
  return cacheStore.trimMemory(options);
}

export function clearCache(): Promise<CacheStats> {
  // The in-memory artwork map holds object URLs; clearing the on-disk cache without it
  // would leave the UI serving blobs the user just asked to delete.
  clearArtworkCache();
  return cacheStore.clearAll();
}

export function getLegacyCacheStatus(): Promise<LegacyCacheStatus> {
  return invoke<LegacyCacheStatus>("cache_legacy_status");
}

export function migrateLegacyCache(): Promise<LegacyCacheMigrateResult> {
  return invoke<LegacyCacheMigrateResult>("cache_migrate_legacy");
}

export function deleteLegacyCache(): Promise<boolean> {
  return invoke<boolean>("cache_delete_legacy");
}
