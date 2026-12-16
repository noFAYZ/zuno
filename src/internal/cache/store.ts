import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { logInternalError } from "../logging";
import { BoundedMemoryMap, clearAllRegisteredMemoryCaches, registerMemoryCache, setRegisteredMemoryCachesLowMemoryMode, trimAllRegisteredMemoryCaches } from "./boundedMemoryMap";
import { emitCacheInvalidation } from "./invalidationBus";
import { classifyFreshness, getCachePolicy, inferCacheCategory, isSensitivePrivacyCategory } from "./policy";
import { youtubeRequestGuard } from "./requestGuard";
import type {
  CacheCategory,
  CacheEntryMeta,
  CacheReadOptions,
  CacheReadResult,
  CacheStats,
  CacheSyncProfile,
  CacheWriteOptions,
  CacheWriteResult,
  CategoryCacheStats,
} from "./types";

export const DEFAULT_CACHE_SIZE_MB = 512;
export const DEFAULT_CACHE_SIZE_GB = 0.5;
const DEFAULT_MEMO_MAX_ENTRIES = 16;
const DEFAULT_MEMO_MAX_BYTES = 4 * 1024 * 1024;

export interface CacheBackend {
  getMeta(key: string, allowExpired: boolean): Promise<CacheEntryMeta | null>;
  set(key: string, value: string, category: string, ttlMs: number | null): Promise<CacheWriteResult>;
  remove(key: string): Promise<boolean>;
  invalidatePrefix(prefix: string): Promise<number>;
  stats(): Promise<CacheStats>;
  categoryStats(): Promise<CategoryCacheStats[]>;
  clearCategory(category: string): Promise<CacheStats>;
  setDisabledCategories(categories: string[]): Promise<CacheStats>;
  setMaxBytes(maxBytes: number): Promise<CacheStats>;
  trimMemory(): Promise<void>;
  clearAll(): Promise<CacheStats>;
}

function logCacheFailure(action: string, key: string, category: CacheCategory, error: unknown): void {
  if (isSensitivePrivacyCategory(category)) {
    logInternalError(action, error, { category, keyRedacted: true });
    return;
  }
  logInternalError(action, error, { category, key });
}

export function createTauriCacheBackend(): CacheBackend {
  return {
    getMeta(key, allowExpired) {
      return invoke<CacheEntryMeta | null>("cache_get_meta", { key, allowExpired });
    },
    set(key, value, category, ttlMs) {
      return invoke<CacheWriteResult>("cache_set", { key, value, category, ttlMs });
    },
    remove(key) {
      return invoke<boolean>("cache_remove", { key });
    },
    invalidatePrefix(prefix) {
      return invoke<number>("cache_invalidate_prefix", { prefix });
    },
    stats() {
      return invoke<CacheStats>("cache_stats");
    },
    categoryStats() {
      return invoke<CategoryCacheStats[]>("cache_category_stats");
    },
    clearCategory(category) {
      return invoke<CacheStats>("cache_clear_category", { category });
    },
    setDisabledCategories(categories) {
      return invoke<CacheStats>("cache_set_disabled_categories", { categories });
    },
    setMaxBytes(maxBytes) {
      return invoke<CacheStats>("cache_set_max_bytes", { maxBytes });
    },
    trimMemory() {
      return invoke<void>("cache_trim_memory");
    },
    clearAll() {
      return invoke<CacheStats>("cache_clear");
    },
  };
}

interface MemoEntry {
  value: unknown;
  category: CacheCategory;
  updatedAtMs: number;
  retentionExpired: boolean;
  byteWeight: number;
}

export class CacheStore {
  private readonly backend: CacheBackend;
  private readonly now: () => number;
  private readonly memo: BoundedMemoryMap<MemoEntry>;
  private readonly disabledCategories = new Set<CacheCategory>();
  private readonly categoryEpochs = new Map<CacheCategory, number>();
  private readonly keyEpochs = new Map<string, number>();
  private readonly prefixEpochs = new Map<string, number>();
  private readonly activeKeyMutations = new Map<string, number>();
  private readonly keyWriteQueues = new Map<string, Promise<void>>();
  private globalEpoch = 1;
  private epochSeq = 1;
  private profile: CacheSyncProfile = "balanced";
  private lowMemoryMode = false;
  private memoEnabled = true;
  private readonly syncRequestGuard: boolean;
  private writable = true;
  private writeError: string | null = null;

  constructor(
    backend: CacheBackend = createTauriCacheBackend(),
    now: () => number = () => Date.now(),
    options: { registerWithGlobalTrim?: boolean; syncRequestGuard?: boolean } = {},
  ) {
    this.backend = backend;
    this.now = now;
    this.syncRequestGuard = options.syncRequestGuard ?? false;
    this.memo = new BoundedMemoryMap<MemoEntry>({
      maxEntries: DEFAULT_MEMO_MAX_ENTRIES,
      maxWeight: DEFAULT_MEMO_MAX_BYTES,
      estimateWeight: (entry) => entry.byteWeight,
      lowMemoryMaxEntries: 0,
      lowMemoryMaxWeight: 0,
    });
    if (options.registerWithGlobalTrim !== false) {
      registerMemoryCache({
        clear: () => this.memo.clear(),
        deleteByPrefix: (prefix) => this.memo.deleteByPrefix(prefix),
        setLowMemoryMode: (enabled) => this.setLowMemoryMode(enabled),
        trim: (aggressive) => this.memo.trim(aggressive),
      });
    }
  }

  private syncMemoBudget(): void {
    this.memo.setLowMemoryMode(this.lowMemoryMode || !this.memoEnabled);
  }

  private syncRequestGuardLimits(): void {
    if (!this.syncRequestGuard) return;
    youtubeRequestGuard.setLowPowerMode(this.lowMemoryMode || this.profile === "eco");
  }

  getSyncProfile(): CacheSyncProfile {
    return this.profile;
  }

  setSyncProfile(profile: CacheSyncProfile): void {
    this.profile = profile;
    this.syncRequestGuardLimits();
  }

  isLowMemoryMode(): boolean {
    return this.lowMemoryMode;
  }

  setLowMemoryMode(enabled: boolean): void {
    this.lowMemoryMode = enabled;
    this.syncMemoBudget();
    this.syncRequestGuardLimits();
  }

  isMemoEnabled(): boolean {
    return this.memoEnabled;
  }

  setMemoEnabled(enabled: boolean): void {
    this.memoEnabled = enabled;
    this.syncMemoBudget();
  }

  getStorageStatus(): { writable: boolean; writeError: string | null } {
    return { writable: this.writable, writeError: this.writeError };
  }

  isCategoryDisabled(category: CacheCategory): boolean {
    return this.disabledCategories.has(category);
  }

  getDisabledCategories(): CacheCategory[] {
    return [...this.disabledCategories];
  }

  private getClearEpoch(key: string, category = inferCacheCategory(key)): number {
    let highest = Math.max(
      this.globalEpoch,
      this.categoryEpochs.get(category) ?? 0,
    );
    for (const [prefix, epoch] of this.prefixEpochs) {
      if (epoch > highest && key.startsWith(prefix)) {
        highest = epoch;
      }
    }
    return highest;
  }

  getKeyEpoch(key: string, category = inferCacheCategory(key)): number {
    return Math.max(
      this.getClearEpoch(key, category),
      this.keyEpochs.get(key) ?? 0,
    );
  }

  isKeyEpochCurrent(key: string, expectedEpoch: number, category = inferCacheCategory(key)): boolean {
    if ((this.activeKeyMutations.get(key) ?? 0) > 0) {
      return false;
    }
    return this.getKeyEpoch(key, category) === expectedEpoch;
  }

  bumpKeyEpoch(key: string): number {
    const next = ++this.epochSeq;
    this.keyEpochs.set(key, next);
    this.memo.delete(key);
    return next;
  }

  /**
   * Marks a mutation in progress for `key` and bumps its epoch immediately. Any refresh started
   * before OR during the mutation fails `isKeyEpochCurrent` while the mutation is active and
   * again once `endKeyMutation` bumps the epoch upon completion.
   */
  beginKeyMutation(key: string): () => void {
    const currentCount = this.activeKeyMutations.get(key) ?? 0;
    this.activeKeyMutations.set(key, currentCount + 1);
    this.bumpKeyEpoch(key);

    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      const remaining = (this.activeKeyMutations.get(key) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeKeyMutations.delete(key);
      } else {
        this.activeKeyMutations.set(key, remaining);
      }
      this.bumpKeyEpoch(key);
    };
  }

  bumpPrefixEpoch(prefix: string): number {
    const next = ++this.epochSeq;
    this.prefixEpochs.set(prefix, next);
    this.memo.deleteByPrefix(prefix);
    return next;
  }

  bumpCategoryEpoch(category: CacheCategory): number {
    const next = ++this.epochSeq;
    this.categoryEpochs.set(category, next);
    this.memo.deleteWhere((_key, entry) => entry.category === category);
    return next;
  }

  bumpAllEpochs(): number {
    const next = ++this.epochSeq;
    this.globalEpoch = next;
    this.memo.clear();
    return next;
  }

  async setDisabledCategories(categories: CacheCategory[]): Promise<CacheStats> {
    const previousDisabled = new Set(this.disabledCategories);
    const nextSet = new Set(categories);
    this.disabledCategories.clear();
    for (const category of nextSet) {
      this.disabledCategories.add(category);
      this.bumpCategoryEpoch(category);
    }
    try {
      const stats = await this.backend.setDisabledCategories([...nextSet]);
      for (const category of nextSet) {
        emitCacheInvalidation({ type: "category", category }, "privacy", this.now());
      }
      return stats;
    } catch (error) {
      logInternalError("cache.setDisabledCategories failed", error, {
        categories: [...nextSet],
      });
      // Restore previous disabled categories if backend persistence failed so UI/store stay aligned.
      this.disabledCategories.clear();
      for (const category of previousDisabled) {
        this.disabledCategories.add(category);
      }
      for (const category of nextSet) {
        this.bumpCategoryEpoch(category);
      }
      throw error;
    }
  }

  async setSearchBrowseCachingEnabled(enabled: boolean): Promise<CacheStats> {
    const remaining: CacheCategory[] = [...this.disabledCategories].filter(
      (cat) => cat !== "search" && cat !== "browse",
    );
    if (!enabled) {
      remaining.push("search", "browse");
    }
    return this.setDisabledCategories(remaining);
  }

  async getEntryWithMeta<T>(
    key: string,
    options: CacheReadOptions = {},
  ): Promise<CacheReadResult<T>> {
    const category = options.category ?? inferCacheCategory(key);
    if (this.disabledCategories.has(category)) {
      return {
        value: null,
        status: "miss",
        updatedAtMs: null,
        category,
        retentionExpired: false,
      };
    }

    const policy = getCachePolicy(category, options.profile ?? this.profile);
    const nowMs = this.now();

    if (!options.forceRefresh) {
      const memoHit = this.memo.get(key);
      if (memoHit) {
        const status = classifyFreshness(memoHit.updatedAtMs, memoHit.retentionExpired, policy, nowMs);
        if (status !== "retention-expired" || options.allowRetentionExpiredFallback) {
          return {
            value: memoHit.value as T,
            status,
            updatedAtMs: memoHit.updatedAtMs,
            category,
            retentionExpired: status === "retention-expired",
          };
        }
      }
    }

    const readEpoch = this.getKeyEpoch(key, category);

    try {
      // Non-destructive read keeps expired payloads intact for offline / stale-if-error fallback.
      const meta = await this.backend.getMeta(key, true);
      if (
        !meta
        || this.disabledCategories.has(category)
        || (options.allowDuringActiveMutation
          ? this.getKeyEpoch(key, category) !== readEpoch
          : !this.isKeyEpochCurrent(key, readEpoch, category))
      ) {
        return {
          value: null,
          status: "miss",
          updatedAtMs: null,
          category,
          retentionExpired: false,
        };
      }

      const parsed = JSON.parse(meta.value) as T;
      const status = classifyFreshness(meta.updatedAtMs, meta.retentionExpired, policy, this.now());
      const retentionExpired = status === "retention-expired";

      if (!retentionExpired) {
        this.memo.set(key, {
          value: parsed,
          category,
          updatedAtMs: meta.updatedAtMs,
          retentionExpired: false,
          byteWeight: meta.value.length * 2,
        });
      }

      return {
        value: parsed,
        status,
        updatedAtMs: meta.updatedAtMs,
        category,
        retentionExpired,
      };
    } catch (error) {
      logCacheFailure("cache.get failed", key, category, error);
      if (error instanceof SyntaxError) {
        void this.removeKey(key);
      }
      return {
        value: null,
        status: "miss",
        updatedAtMs: null,
        category,
        retentionExpired: false,
      };
    }
  }

  async getJson<T>(key: string, options: CacheReadOptions = {}): Promise<T | null> {
    const result = await this.getEntryWithMeta<T>(key, options);
    if (result.value === null) return null;
    if (result.status === "fresh") return result.value;
    if (result.status === "stale" && options.allowStale !== false) return result.value;
    if (result.status === "retention-expired" && options.allowRetentionExpiredFallback) {
      return result.value;
    }
    return null;
  }

  async setJson<T>(key: string, value: T, options: CacheWriteOptions = {}): Promise<boolean> {
    const category = options.category ?? inferCacheCategory(key);
    if (this.disabledCategories.has(category)) {
      return false;
    }

    if (options.expectedEpoch !== undefined && !this.isKeyEpochCurrent(key, options.expectedEpoch, category)) {
      return false;
    }

    const allowDuringActiveMutation = Boolean(
      options.allowDuringActiveMutation && options.expectedEpoch === undefined,
    );
    const writeEpoch = options.expectedEpoch ?? this.getKeyEpoch(key, category);
    const clearEpoch = this.getClearEpoch(key, category);
    const isWriteStillValid = () => (
      allowDuringActiveMutation
        ? this.getClearEpoch(key, category) === clearEpoch
        : this.isKeyEpochCurrent(key, writeEpoch, category)
    );
    const policy = getCachePolicy(category, options.profile ?? this.profile);
    const ttlMs = options.retentionTtlMs !== undefined ? options.retentionTtlMs : policy.retentionTtlMs;

    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch (error) {
      logCacheFailure("cache.serialize failed", key, category, error);
      return false;
    }

    return this.enqueueKeyWrite(key, async () => {
      // Re-check inside the per-key serial queue in case state changed while queued or serializing.
      if (this.disabledCategories.has(category) || !isWriteStillValid()) {
        return false;
      }

      if (!this.writable) {
        // Keep session RAM cache updated without hammering an unwritable disk path.
        this.memo.set(key, {
          value,
          category,
          updatedAtMs: this.now(),
          retentionExpired: false,
          byteWeight: serialized.length * 2,
        });
        return false;
      }

      try {
        const result = await this.backend.set(key, serialized, category, ttlMs);
        if (result.writable === false) {
          const firstNotice = this.writable;
          this.writable = false;
          this.writeError = result.writeError ?? this.writeError;
          if (firstNotice) {
            logCacheFailure(
              "cache.disk fallback to memory-only",
              key,
              category,
              new Error(this.writeError ?? "Cache backend became unwritable"),
            );
          }
          // Re-check privacy/epoch before memoizing so an in-flight toggle cannot leak back in.
          if (this.disabledCategories.has(category) || !isWriteStillValid()) {
            this.memo.delete(key);
            return false;
          }
          this.memo.set(key, {
            value,
            category,
            updatedAtMs: this.now(),
            retentionExpired: false,
            byteWeight: serialized.length * 2,
          });
          return false;
        }
        // If a mutation or privacy toggle invalidated this key while `backend.set` was in flight,
        // roll back the stale disk write inside the serial queue before any later write runs.
        if (this.disabledCategories.has(category) || !isWriteStillValid()) {
          await this.backend.remove(key).catch(() => false);
          this.memo.delete(key);
          return false;
        }
        this.memo.set(key, {
          value,
          category,
          updatedAtMs: this.now(),
          retentionExpired: false,
          byteWeight: serialized.length * 2,
        });
        return result.changed;
      } catch (error) {
        logCacheFailure("cache.set failed", key, category, error);
        return false;
      }
    });
  }

  async removeKey(key: string): Promise<boolean> {
    const category = inferCacheCategory(key);
    this.bumpKeyEpoch(key);
    return this.enqueueKeyWrite(key, async () => {
      try {
        return await this.backend.remove(key);
      } catch (error) {
        logCacheFailure("cache.remove failed", key, category, error);
        return false;
      }
    });
  }

  private enqueueKeyWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.keyWriteQueues.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.keyWriteQueues.set(key, tail);
    void tail.finally(() => {
      if (this.keyWriteQueues.get(key) === tail) {
        this.keyWriteQueues.delete(key);
      }
    });
    return run;
  }

  async invalidatePrefix(prefix: string): Promise<number> {
    this.bumpPrefixEpoch(prefix);
    try {
      return await this.backend.invalidatePrefix(prefix);
    } catch (error) {
      logInternalError("cache.invalidatePrefix failed", error, {
        prefixRedacted: prefix.includes("search"),
        prefix: prefix.includes("search") ? undefined : prefix,
      });
      throw error;
    }
  }

  async clearCategory(category: CacheCategory): Promise<CacheStats> {
    this.bumpCategoryEpoch(category);
    let stats: CacheStats;
    try {
      stats = await this.backend.clearCategory(category);
    } catch (error) {
      logInternalError("cache.clearCategory failed", error, { category });
      throw error;
    }
    emitCacheInvalidation({ type: "category", category }, "clear", this.now());
    return stats;
  }

  async getStats(): Promise<CacheStats> {
    let stats: CacheStats;
    try {
      stats = await this.backend.stats();
    } catch (error) {
      logInternalError("cache.stats failed", error);
      throw error;
    }
    this.writable = stats.writable;
    this.writeError = stats.writeError;
    return stats;
  }

  async getCategoryStats(): Promise<CategoryCacheStats[]> {
    try {
      return await this.backend.categoryStats();
    } catch (error) {
      logInternalError("cache.categoryStats failed", error);
      throw error;
    }
  }

  async setMaxBytes(maxBytes: number): Promise<CacheStats> {
    let stats: CacheStats;
    try {
      stats = await this.backend.setMaxBytes(maxBytes);
    } catch (error) {
      logInternalError("cache.setMaxBytes failed", error, { maxBytes });
      throw error;
    }
    this.writable = stats.writable;
    this.writeError = stats.writeError;
    return stats;
  }

  async clearAll(): Promise<CacheStats> {
    this.bumpAllEpochs();
    clearAllRegisteredMemoryCaches();
    let stats: CacheStats;
    try {
      stats = await this.backend.clearAll();
    } catch (error) {
      logInternalError("cache.clearAll failed", error);
      throw error;
    }
    this.writable = stats.writable;
    this.writeError = stats.writeError;
    emitCacheInvalidation({ type: "all" }, "clear", this.now());
    return stats;
  }

  async trimMemory(options: { aggressive?: boolean } = {}): Promise<void> {
    const aggressive = options.aggressive ?? false;
    this.memo.trim(aggressive);
    trimAllRegisteredMemoryCaches(aggressive);
    try {
      await this.backend.trimMemory();
    } catch (error) {
      logInternalError("cache.trimMemory failed", error);
    }
  }
}

export const cacheStore = new CacheStore(undefined, undefined, { syncRequestGuard: true });

let activeCacheScope = "guest";
const activeCacheScopeListeners = new Set<() => void>();

export function getActiveCacheScope(): string {
  return activeCacheScope;
}

export function setActiveCacheScope(scope: string | null | undefined): void {
  const normalized = scope?.trim() || "guest";
  if (normalized === activeCacheScope) return;
  activeCacheScope = normalized;
  for (const listener of [...activeCacheScopeListeners]) {
    listener();
  }
}

export function subscribeActiveCacheScope(listener: () => void): () => void {
  activeCacheScopeListeners.add(listener);
  return () => {
    activeCacheScopeListeners.delete(listener);
  };
}

export function useActiveCacheScope(): string {
  return useSyncExternalStore(
    subscribeActiveCacheScope,
    getActiveCacheScope,
    getActiveCacheScope,
  );
}

export function setCacheLowMemoryMode(enabled: boolean): void {
  setRegisteredMemoryCachesLowMemoryMode(enabled);
  cacheStore.setLowMemoryMode(enabled);
}
