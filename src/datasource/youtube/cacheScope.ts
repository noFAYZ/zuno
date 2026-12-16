import { getAppSetting, setAppSetting } from "../../internal/appSettings";
import { logInternalError } from "../../internal/logging";
import {
  type CacheCategory,
  CacheStore,
  cacheStore,
  classifyFreshness,
  getCachePolicy,
  inferCacheCategory,
  invalidateCachePrefix,
  RateLimitCooldownError,
  youtubeRequestGuard,
} from "../../internal/cache";
import { isOnline } from "../../internal/connectivity";
import type { DataSourceFreshnessInfo } from "../DataSource";

const CACHE_MIGRATION_SETTING_KEY = "cache-schema-migrated-v2";

export const LEGACY_UNSCOPED_PREFIXES = [
  "youtube-music:library:",
  "youtube-music:playlist-tracks:",
  "youtube-music:playlist-description:",
  "youtube-music:album-tracks:",
  "youtube-music:artist:",
  "youtube-music:search:",
  "youtube-music:mixed-search:",
  "youtube-music:search-suggestions:",
  "youtube-music:browse:",
  "youtube-music:recommendations:",
  "youtube-music:related:",
] as const;

/**
 * Deterministic 64-bit FNV-1a hex digest used to fold long delegation tokens into a short,
 * index-safe channel fingerprint.
 */
export function hashChannelKey16(channelKey: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const bytes = new TextEncoder().encode(channelKey);
  for (const byte of bytes) {
    hash = ((hash ^ BigInt(byte)) * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Builds the cache namespace for the current user state:
 * - Signed-out guest: `"guest"`
 * - Signed-in account/channel: `"<slotId>--<channelHash16>"`
 */
export function buildAccountScope(slotId: string | null, channelKey: string): string {
  if (!slotId) return "guest";
  return `${slotId}--${hashChannelKey16(channelKey)}`;
}

export function scopedCacheKey(scope: string, unnamespacedKey: string): string {
  return `acct:${scope}:${unnamespacedKey}`;
}

let migrationPromise: Promise<void> | null = null;

/**
 * Runs the one-time legacy cache cleanup (`Migrating -> Cleanup Old Cache -> Use New Ones`):
 * keeps public `lyrics:*`, `translate:*`, and `youtube-music:track:*` entries while removing
 * legacy unscoped account/playlist/search/browse entries inside the isolated `data-cache-v2`
 * directory (leaving `data-cache-v1` and `ytc-playlist-membership-v1` intact for stable builds).
 */
export function ensureLegacyCacheMigrated(): Promise<void> {
  if (migrationPromise) return migrationPromise;

  migrationPromise = (async () => {
    try {
      const migrated = await getAppSetting<boolean>(CACHE_MIGRATION_SETTING_KEY);
      if (migrated === true) return;

      await Promise.all(
        LEGACY_UNSCOPED_PREFIXES.map((prefix) => invalidateCachePrefix(prefix)),
      );
      await setAppSetting(CACHE_MIGRATION_SETTING_KEY, true);
    } catch (error) {
      logInternalError("cache.legacyMigration failed", error);
      // Allow a subsequent call to retry if IPC/settings was temporarily unavailable.
      migrationPromise = null;
    }
  })();

  return migrationPromise;
}

export interface PolicyCachedFetchOptions<T> {
  cacheKey: string;
  category?: CacheCategory;
  forceRefresh?: boolean;
  isValid?: (value: T) => boolean;
  shouldPersist?: (value: T) => boolean;
  fetchFresh: () => Promise<T>;
  onUpdate?: (value: T) => void;
  onBackgroundError?: (error: unknown) => void;
  onFreshness?: (info: DataSourceFreshnessInfo) => void;
  allowFallbackOnFailure?: boolean | (() => boolean);
  store?: CacheStore;
}

/**
 * Shared policy-driven read + deduplicated SWR refresh helper for `YouTubeMusicDataSource`.
 * - Respects `freshMs` (0 network calls), `staleMs` (optimistic serve + bounded SWR refresh),
 *   `retentionTtlMs`, mutation epochs, and best-effort offline/rate-limit fallback.
 */
export async function fetchWithCachePolicy<T>(
  options: PolicyCachedFetchOptions<T>,
): Promise<T> {
  const category = options.category ?? inferCacheCategory(options.cacheKey);
  const isValid = options.isValid ?? (() => true);
  const shouldPersist = options.shouldPersist ?? isValid;
  const forceRefresh = options.forceRefresh ?? false;
  const resolveAllowFallback = () =>
    typeof options.allowFallbackOnFailure === "function"
      ? options.allowFallbackOnFailure()
      : (options.allowFallbackOnFailure ?? true);
  const store = options.store ?? cacheStore;

  const entry = await store.getEntryWithMeta<T>(options.cacheKey, {
    category,
    forceRefresh,
    allowRetentionExpiredFallback: true,
  });

  const cachedValue = entry.value !== null && isValid(entry.value) ? entry.value : null;

  if (!forceRefresh && cachedValue !== null) {
    if (entry.status === "fresh") {
      options.onFreshness?.({
        state: "fresh",
        updatedAtMs: entry.updatedAtMs,
        fromCache: true,
      });
      return cachedValue;
    }

    if (entry.status === "stale") {
      const policy = getCachePolicy(category, store.getSyncProfile());
      const canRevalidate = policy.backgroundRevalidate
        && isOnline()
        && !youtubeRequestGuard.isRateLimited();

      if (canRevalidate) {
        const startEpoch = store.getKeyEpoch(options.cacheKey, category);
        let started = false;
        options.onFreshness?.({
          state: "refreshing",
          updatedAtMs: entry.updatedAtMs,
          fromCache: true,
        });
        void youtubeRequestGuard
          .runBackgroundRefresh(`swr:${options.cacheKey}`, async () => {
            started = true;
            const fresh = await options.fetchFresh();
            if (!store.isKeyEpochCurrent(options.cacheKey, startEpoch, category)) {
              return fresh;
            }
            if (shouldPersist(fresh)) {
              await store.setJson(options.cacheKey, fresh, {
                category,
                expectedEpoch: startEpoch,
              });
            }
            if (store.isKeyEpochCurrent(options.cacheKey, startEpoch, category)) {
              options.onFreshness?.({
                state: "fresh",
                updatedAtMs: Date.now(),
                fromCache: false,
              });
              options.onUpdate?.(fresh);
            }
            return fresh;
          })
          .then(() => {
            if (!started) {
              options.onFreshness?.({
                state: isOnline() ? "stale" : "offline-fallback",
                updatedAtMs: entry.updatedAtMs,
                fromCache: true,
              });
            }
          })
          .catch((error) => {
            options.onFreshness?.({
              state: isOnline() ? "stale" : "offline-fallback",
              updatedAtMs: entry.updatedAtMs,
              fromCache: true,
            });
            options.onBackgroundError?.(error);
          });
      } else {
        options.onFreshness?.({
          state: isOnline() ? "stale" : "offline-fallback",
          updatedAtMs: entry.updatedAtMs,
          fromCache: true,
        });
      }

      return cachedValue;
    }
  }

  // `forceRefresh` never bypasses the 429/503 circuit breaker for YouTube endpoints.
  if (
    forceRefresh
    && category !== "lyrics"
    && category !== "translation"
    && youtubeRequestGuard.isRateLimited()
  ) {
    throw new RateLimitCooldownError(youtubeRequestGuard.getRateLimitRemainingMs());
  }

  // Retention-expired, miss, or explicit forceRefresh -> run foreground deduplicated fetch.
  const startEpoch = store.getKeyEpoch(options.cacheKey, category);
  try {
    const fresh = await youtubeRequestGuard.dedupe(`fg:${options.cacheKey}`, options.fetchFresh);
    if (
      shouldPersist(fresh)
      && store.isKeyEpochCurrent(options.cacheKey, startEpoch, category)
    ) {
      await store.setJson(options.cacheKey, fresh, {
        category,
        expectedEpoch: startEpoch,
      });
    }
    options.onFreshness?.({
      state: "fresh",
      updatedAtMs: Date.now(),
      fromCache: false,
    });
    return fresh;
  } catch (error) {
    // Best-effort offline / error fallback if a retained payload is still usable.
    if (
      !forceRefresh
      && resolveAllowFallback()
      && cachedValue !== null
      && entry.updatedAtMs !== null
    ) {
      const policy = getCachePolicy(category, store.getSyncProfile());
      const status = classifyFreshness(
        entry.updatedAtMs,
        entry.retentionExpired,
        policy,
      );
      if (status !== "miss") {
        options.onFreshness?.({
          state: !isOnline()
            ? "offline-fallback"
            : entry.retentionExpired
              ? "expired-fallback"
              : "stale",
          updatedAtMs: entry.updatedAtMs,
          fromCache: true,
        });
        return cachedValue;
      }
    }
    throw error;
  }
}
