export type CacheCategory =
  | "library"
  | "liked-songs"
  | "playlist"
  | "album"
  | "artist"
  | "track"
  | "lyrics"
  | "search"
  | "browse"
  | "recommendations"
  | "translation"
  | "other";

export type CacheSyncProfile = "eco" | "balanced" | "fresh";

export type FreshnessStatus = "fresh" | "stale" | "retention-expired" | "miss";

export interface CachePolicyWindow {
  /** Inside `freshMs`, cached entries are served with zero network requests. */
  freshMs: number;
  /** Between `freshMs` and `staleMs`, cached entries can render optimistically while revalidating. */
  staleMs: number;
  /**
   * Disk-cleanup eligibility window sent to Rust as `ttlMs`. `null` means no age-based cleanup
   * (evicted only by LRU disk budget or explicit invalidation). Expired entries are not served on
   * normal reads, though callers may request best-effort fallback before eviction deletes them.
   */
  retentionTtlMs: number | null;
  /** Whether cache hits past `freshMs` should trigger automatic background SWR refreshes. */
  backgroundRevalidate: boolean;
}

export interface CacheStats {
  maxBytes: number;
  usedBytes: number;
  entryCount: number;
  writable: boolean;
  writeError: string | null;
}

export interface CategoryCacheStats {
  category: CacheCategory | string;
  usedBytes: number;
  entryCount: number;
}

export interface CacheEntryMeta {
  value: string;
  category: string;
  updatedAtMs: number;
  ttlMs: number | null;
  retentionExpired: boolean;
}

export interface CacheWriteResult {
  changed: boolean;
  writable?: boolean;
  writeError?: string | null;
}

export interface CacheReadOptions {
  category?: CacheCategory;
  profile?: CacheSyncProfile;
  forceRefresh?: boolean;
  allowStale?: boolean;
  allowRetentionExpiredFallback?: boolean;
  allowDuringActiveMutation?: boolean;
}

export interface CacheWriteOptions {
  category?: CacheCategory;
  profile?: CacheSyncProfile;
  retentionTtlMs?: number | null;
  /** Epoch captured before an async refresh started; stale writes are dropped when mismatched. */
  expectedEpoch?: number;
  /**
   * Allows a serialized confirmed-mutation write (without `expectedEpoch`) to commit while a
   * sibling mutation on the same key is still in flight; clear/prefix/privacy epochs still fence it.
   */
  allowDuringActiveMutation?: boolean;
}

export interface CacheReadResult<T> {
  value: T | null;
  status: FreshnessStatus;
  updatedAtMs: number | null;
  category: CacheCategory;
  retentionExpired: boolean;
}

export type CacheInvalidationScope =
  | { type: "all" }
  | { type: "account"; accountId?: string }
  | { type: "library" }
  | { type: "liked-songs" }
  | { type: "playlist"; playlistId: string }
  | { type: "album"; albumId: string }
  | { type: "artist"; artistId: string }
  | { type: "track"; trackId: string }
  | { type: "lyrics"; trackId: string }
  | { type: "category"; category: CacheCategory };

export interface CacheInvalidationEvent {
  scope: CacheInvalidationScope;
  reason: "mutation" | "refresh" | "clear" | "account-switch" | "privacy";
  timestampMs: number;
}

export interface LegacyCacheStatus {
  exists: boolean;
  usedBytes: number;
  entryCount: number;
}

export interface LegacyCacheMigrateResult {
  importedCount: number;
  skippedCount: number;
}
