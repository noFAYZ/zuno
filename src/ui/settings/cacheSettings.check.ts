/**
 * Self-check for cache settings normalization, Paper-PC effective bounds, and store wiring.
 */
export {};

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

const storageMap = new Map<string, string>();
const dispatchedEvents: string[] = [];

(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => storageMap.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storageMap.set(key, value);
  },
  removeItem: (key: string) => {
    storageMap.delete(key);
  },
};

let disabledCategoriesInvokeFail = false;
let syncCalls = 0;
let syncedTo: string[] = [];

(globalThis as Record<string, unknown>).window = {
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: (event: { type?: string }) => {
    if (event?.type) dispatchedEvents.push(event.type);
    return true;
  },
  setTimeout: () => 0,
  clearTimeout: () => {},
  __TAURI_INTERNALS__: {
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "cache_set_disabled_categories") {
        if (disabledCategoriesInvokeFail) {
          throw new Error("disk locked");
        }
        syncCalls += 1;
        syncedTo = Array.isArray(args?.categories) ? [...(args.categories as string[])] : [];
        return {
          usedBytes: 0,
          maxBytes: 512 * 1024 * 1024,
          entryCount: 0,
          writable: true,
          writeError: null,
        };
      }
      return null;
    },
  },
};

const {
  DEFAULT_CACHE_SETTINGS,
  applyCacheSettings,
  invalidateCacheSettingsCache,
  isCacheSettings,
  normalizeCacheSettings,
  readCacheSettings,
  readCacheSettingsStatus,
  resolveEffectiveCacheSettings,
  setCacheSearchAndBrowse,
  updateCacheSettings,
} = await import("./cacheSettings");
const { getArtworkMaxBlobBytes } = await import("../../internal/artworkCache");
const { cacheStore, youtubeRequestGuard } = await import("../../internal/cache");

// --- validation & normalization ---------------------------------------------------------

check(isCacheSettings(DEFAULT_CACHE_SETTINGS), "default cache settings pass guard");
check(!isCacheSettings(null), "null rejected");
check(!isCacheSettings({ ...DEFAULT_CACHE_SETTINGS, syncProfile: "ultra" }), "unknown sync profile rejected");
check(!isCacheSettings({ ...DEFAULT_CACHE_SETTINGS, artworkMaxBlobMb: 64 }), "out-of-range artwork cap rejected");

const normalized = normalizeCacheSettings({
  syncProfile: "eco",
  trimMemoryOnMinimize: false,
  artworkMaxBlobMb: 99,
  jsViewMemoEnabled: "yes",
  cacheSearchAndBrowse: false,
});
equal(normalized.syncProfile, "eco", "keeps valid sync profile");
equal(normalized.trimMemoryOnMinimize, false, "keeps valid boolean");
equal(normalized.artworkMaxBlobMb, null, "invalid artwork cap falls back to auto (null)");
equal(normalized.jsViewMemoEnabled, true, "invalid boolean falls back to default");
equal(normalized.cacheSearchAndBrowse, false, "keeps valid privacy toggle");

// --- Paper-PC effective resolution ------------------------------------------------------

const autoNormal = resolveEffectiveCacheSettings(DEFAULT_CACHE_SETTINGS, false);
equal(autoNormal.artworkMaxBlobMb, 16, "standard mode defaults artwork cap to 16 MB");
equal(autoNormal.jsViewMemoEnabled, true, "standard mode keeps JS view memo enabled");
equal(autoNormal.lowMemoryMode, false, "standard mode disables lowMemoryMode");

const autoPaperPc = resolveEffectiveCacheSettings(DEFAULT_CACHE_SETTINGS, true);
equal(autoPaperPc.artworkMaxBlobMb, 4, "Paper-PC mode defaults artwork cap to 4 MB");
equal(autoPaperPc.jsViewMemoEnabled, false, "Paper-PC mode disables JS view memo");
equal(autoPaperPc.lowMemoryMode, true, "Paper-PC mode enables lowMemoryMode");

const explicitCapPaperPc = resolveEffectiveCacheSettings(
  { ...DEFAULT_CACHE_SETTINGS, artworkMaxBlobMb: 8 },
  true,
);
equal(explicitCapPaperPc.artworkMaxBlobMb, 8, "explicit artwork cap is honored");

// --- store & requestGuard wiring --------------------------------------------------------

storageMap.clear();
invalidateCacheSettingsCache();
dispatchedEvents.length = 0;

const initial = readCacheSettings();
equal(initial.syncProfile, "balanced", "reads default profile when storage is empty");

const updated = updateCacheSettings({
  syncProfile: "eco",
  artworkMaxBlobMb: 32,
  jsViewMemoEnabled: false,
});
equal(updated.syncProfile, "eco", "updateCacheSettings persists syncProfile");
equal(cacheStore.getSyncProfile(), "eco", "updates cacheStore syncProfile");
equal(cacheStore.isMemoEnabled(), false, "updates cacheStore memoEnabled");
equal(getArtworkMaxBlobBytes(), 32 * 1024 * 1024, "updates artworkCache maxBlobBytes");

// eco profile lowers youtubeRequestGuard concurrency to 2/1; switching back restores 4/2.
let running = 0;
let peak = 0;
let releaseAll!: () => void;
const gate = new Promise<void>((resolve) => {
  releaseAll = resolve;
});
const tasks = Array.from({ length: 4 }, () =>
  youtubeRequestGuard.schedule(async () => {
    running += 1;
    peak = Math.max(peak, running);
    await gate;
    running -= 1;
  }),
);
await Promise.resolve();
equal(peak, 2, "eco profile caps requestGuard concurrency at 2");
releaseAll();
await Promise.all(tasks);

updateCacheSettings({ syncProfile: "balanced" });
applyCacheSettings();
equal(cacheStore.getSyncProfile(), "balanced", "restores balanced profile");
check(dispatchedEvents.includes("cache-settings-change"), "emits settings change event");

// --- partial disabled search/browse state reconciliation & rollback ---------------------

// Simulate partial state: only "search" disabled while setting says cacheSearchAndBrowse = false.
await cacheStore.setDisabledCategories(["search"]);
syncCalls = 0;
syncedTo = [];

applyCacheSettings({ ...DEFAULT_CACHE_SETTINGS, cacheSearchAndBrowse: false });
await Promise.resolve();
await Promise.resolve();
equal(syncCalls, 1, "partial disabled state triggers reconciliation");
equal(
  syncedTo.sort().join(","),
  "browse,search",
  "partial disabled state reconciles both search and browse",
);

// Failing setCacheSearchAndBrowse rolls back persisted toggle and surfaces error status.
disabledCategoriesInvokeFail = true;
updateCacheSettings({ cacheSearchAndBrowse: true });
let failed = false;
try {
  await setCacheSearchAndBrowse(false);
} catch {
  failed = true;
}
disabledCategoriesInvokeFail = false;
equal(failed, true, "setCacheSearchAndBrowse rejects when backend fails");
equal(readCacheSettings().cacheSearchAndBrowse, true, "rolls back toggle on failure");
equal(readCacheSettingsStatus().pending, false, "clears pending flag on failure");
check(readCacheSettingsStatus().error !== null, "surfaces user-readable error on failure");
await cacheStore.setDisabledCategories([]);

console.log("cacheSettings: ok");
