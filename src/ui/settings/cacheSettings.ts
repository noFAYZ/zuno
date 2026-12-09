import { useSyncExternalStore } from "react";
import {
  ALL_SYNC_PROFILES,
  setCacheLowMemoryMode,
  setCacheMemoEnabled,
  setCacheSyncProfile,
  setSearchBrowseCachingEnabled,
  cacheStore,
  type CacheSyncProfile,
} from "../../internal/cache";
import { logInternalWarn } from "../../internal/logging";
import { setArtworkMaxBlobBytes } from "../../internal/artworkCache";
import {
  hydrateLocalJsonSetting,
  readLocalJsonSetting,
  writeLocalJsonSetting,
} from "../../internal/durableLocalSetting";
import { invalidatePaperPcModeCache, readPaperPcMode, usePaperPcMode } from "./paperPcMode";

export const ARTWORK_BLOB_MB_OPTIONS = [4, 8, 16, 32] as const;
export type ArtworkBlobMbOption = (typeof ARTWORK_BLOB_MB_OPTIONS)[number];

export interface CacheSettings {
  syncProfile: CacheSyncProfile;
  trimMemoryOnMinimize: boolean;
  /** `null` selects the automatic budget (`4 MB` in Paper-PC mode, `16 MB` otherwise). */
  artworkMaxBlobMb: ArtworkBlobMbOption | null;
  jsViewMemoEnabled: boolean;
  cacheSearchAndBrowse: boolean;
}

export interface EffectiveCacheSettings {
  syncProfile: CacheSyncProfile;
  trimMemoryOnMinimize: boolean;
  artworkMaxBlobMb: ArtworkBlobMbOption;
  jsViewMemoEnabled: boolean;
  cacheSearchAndBrowse: boolean;
  lowMemoryMode: boolean;
}

const STORAGE_KEY = "cache-settings-v1";
const CHANGE_EVENT = "cache-settings-change";

export const DEFAULT_CACHE_SETTINGS: CacheSettings = Object.freeze({
  syncProfile: "balanced",
  trimMemoryOnMinimize: true,
  artworkMaxBlobMb: null,
  jsViewMemoEnabled: true,
  cacheSearchAndBrowse: true,
});

function isArtworkBlobMbOption(value: unknown): value is ArtworkBlobMbOption {
  return (
    typeof value === "number"
    && (ARTWORK_BLOB_MB_OPTIONS as readonly number[]).includes(value)
  );
}

function isCacheSyncProfile(value: unknown): value is CacheSyncProfile {
  return typeof value === "string" && (ALL_SYNC_PROFILES as readonly string[]).includes(value);
}

export function isCacheSettings(value: unknown): value is CacheSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isCacheSyncProfile(candidate.syncProfile)
    && typeof candidate.trimMemoryOnMinimize === "boolean"
    && (candidate.artworkMaxBlobMb === null || isArtworkBlobMbOption(candidate.artworkMaxBlobMb))
    && typeof candidate.jsViewMemoEnabled === "boolean"
    && typeof candidate.cacheSearchAndBrowse === "boolean"
  );
}

export function normalizeCacheSettings(value: unknown): CacheSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return DEFAULT_CACHE_SETTINGS;
  }
  const candidate = value as Record<string, unknown>;
  return {
    syncProfile: isCacheSyncProfile(candidate.syncProfile)
      ? candidate.syncProfile
      : DEFAULT_CACHE_SETTINGS.syncProfile,
    trimMemoryOnMinimize:
      typeof candidate.trimMemoryOnMinimize === "boolean"
        ? candidate.trimMemoryOnMinimize
        : DEFAULT_CACHE_SETTINGS.trimMemoryOnMinimize,
    artworkMaxBlobMb:
      candidate.artworkMaxBlobMb === null || isArtworkBlobMbOption(candidate.artworkMaxBlobMb)
        ? candidate.artworkMaxBlobMb
        : DEFAULT_CACHE_SETTINGS.artworkMaxBlobMb,
    jsViewMemoEnabled:
      typeof candidate.jsViewMemoEnabled === "boolean"
        ? candidate.jsViewMemoEnabled
        : DEFAULT_CACHE_SETTINGS.jsViewMemoEnabled,
    cacheSearchAndBrowse:
      typeof candidate.cacheSearchAndBrowse === "boolean"
        ? candidate.cacheSearchAndBrowse
        : DEFAULT_CACHE_SETTINGS.cacheSearchAndBrowse,
  };
}

export function resolveEffectiveCacheSettings(
  settings: CacheSettings,
  paperPcMode: boolean,
): EffectiveCacheSettings {
  return {
    syncProfile: settings.syncProfile,
    trimMemoryOnMinimize: settings.trimMemoryOnMinimize,
    artworkMaxBlobMb: settings.artworkMaxBlobMb ?? (paperPcMode ? 4 : 16),
    jsViewMemoEnabled: !paperPcMode && settings.jsViewMemoEnabled,
    cacheSearchAndBrowse: settings.cacheSearchAndBrowse,
    lowMemoryMode: paperPcMode,
  };
}

export interface CacheSettingsStatus {
  pending: boolean;
  error: string | null;
}

const DEFAULT_CACHE_SETTINGS_STATUS: CacheSettingsStatus = Object.freeze({
  pending: false,
  error: null,
});

// Cached snapshot: `useSyncExternalStore` calls getSnapshot multiple times per render and compares by identity.
let cachedSnapshot: CacheSettings | null = null;
let statusSnapshot: CacheSettingsStatus = DEFAULT_CACHE_SETTINGS_STATUS;

function invalidateSnapshot(): void {
  cachedSnapshot = null;
}

function setStatusSnapshot(next: CacheSettingsStatus): void {
  statusSnapshot = next;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}

export function readCacheSettingsStatus(): CacheSettingsStatus {
  return statusSnapshot;
}

export function invalidateCacheSettingsCache(): void {
  invalidateSnapshot();
  statusSnapshot = DEFAULT_CACHE_SETTINGS_STATUS;
}

export function readCacheSettings(): CacheSettings {
  if (cachedSnapshot !== null) return cachedSnapshot;
  const stored = readLocalJsonSetting(STORAGE_KEY, isCacheSettings);
  cachedSnapshot = stored ? { ...stored } : DEFAULT_CACHE_SETTINGS;
  return cachedSnapshot;
}

if (typeof window !== "undefined") {
  window.addEventListener(CHANGE_EVENT, invalidateSnapshot);
  window.addEventListener("storage", invalidateSnapshot);
  window.addEventListener("paper-pc-mode-change", () => {
    invalidatePaperPcModeCache();
    applyCacheSettings();
    window.dispatchEvent(new Event(CHANGE_EVENT));
  });
}

function subscribe(callback: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

function syncSearchBrowseDisabledState(enabled: boolean): Promise<void> {
  const desiredDisabled = !enabled;
  const searchDisabled = cacheStore.isCategoryDisabled("search");
  const browseDisabled = cacheStore.isCategoryDisabled("browse");
  if (searchDisabled === desiredDisabled && browseDisabled === desiredDisabled) {
    return Promise.resolve();
  }
  return setSearchBrowseCachingEnabled(enabled).then(() => undefined);
}

export function applyCacheSettings(settings = readCacheSettings()): EffectiveCacheSettings {
  const effective = resolveEffectiveCacheSettings(settings, readPaperPcMode());
  setCacheSyncProfile(effective.syncProfile);
  setCacheLowMemoryMode(effective.lowMemoryMode);
  setCacheMemoEnabled(effective.jsViewMemoEnabled);
  setArtworkMaxBlobBytes(effective.artworkMaxBlobMb * 1024 * 1024);

  void syncSearchBrowseDisabledState(effective.cacheSearchAndBrowse).catch((error) => {
    logInternalWarn("cacheSettings.syncSearchBrowse failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    setStatusSnapshot({
      pending: false,
      error: "Unable to update search and browse caching state.",
    });
  });
  return effective;
}

export async function hydrateCacheSettings(): Promise<void> {
  await hydrateLocalJsonSetting(STORAGE_KEY, isCacheSettings);
  invalidateSnapshot();
  applyCacheSettings();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
}

export function updateCacheSettings(patch: Partial<CacheSettings>): CacheSettings {
  const next = normalizeCacheSettings({
    ...readCacheSettings(),
    ...patch,
  });
  cachedSnapshot = next;
  writeLocalJsonSetting(STORAGE_KEY, next);
  applyCacheSettings(next);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }
  return next;
}

export async function setCacheSearchAndBrowse(enabled: boolean): Promise<void> {
  const previous = readCacheSettings().cacheSearchAndBrowse;
  const next = normalizeCacheSettings({
    ...readCacheSettings(),
    cacheSearchAndBrowse: enabled,
  });
  cachedSnapshot = next;
  writeLocalJsonSetting(STORAGE_KEY, next);
  setStatusSnapshot({ pending: true, error: null });

  try {
    await setSearchBrowseCachingEnabled(enabled);
    setStatusSnapshot({ pending: false, error: null });
  } catch (error) {
    // Roll back persisted toggle so UI state stays truthful if Rust rejects category update.
    const reverted = normalizeCacheSettings({
      ...readCacheSettings(),
      cacheSearchAndBrowse: previous,
    });
    cachedSnapshot = reverted;
    writeLocalJsonSetting(STORAGE_KEY, reverted);
    setStatusSnapshot({
      pending: false,
      error: "Unable to update search and browse caching.",
    });
    throw error;
  }
}

export function useCacheSettings(): CacheSettings {
  return useSyncExternalStore(subscribe, readCacheSettings, () => DEFAULT_CACHE_SETTINGS);
}

export function useCacheSettingsStatus(): CacheSettingsStatus {
  return useSyncExternalStore(
    subscribe,
    readCacheSettingsStatus,
    () => DEFAULT_CACHE_SETTINGS_STATUS,
  );
}

export function useEffectiveCacheSettings(): EffectiveCacheSettings {
  const settings = useCacheSettings();
  const paperPcMode = usePaperPcMode();
  return resolveEffectiveCacheSettings(settings, paperPcMode);
}
