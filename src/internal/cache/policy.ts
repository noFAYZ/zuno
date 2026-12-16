import type {
  CacheCategory,
  CachePolicyWindow,
  CacheSyncProfile,
  FreshnessStatus,
} from "./types";

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

type PolicyTable = Record<CacheCategory, Record<CacheSyncProfile, CachePolicyWindow>>;

const POLICY_TABLE: PolicyTable = {
  library: {
    balanced: { freshMs: 5 * MINUTE_MS, staleMs: 7 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: true },
    eco: { freshMs: 30 * MINUTE_MS, staleMs: 14 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: false },
    fresh: { freshMs: 1 * MINUTE_MS, staleMs: 3 * DAY_MS, retentionTtlMs: 14 * DAY_MS, backgroundRevalidate: true },
  },
  "liked-songs": {
    balanced: { freshMs: 3 * MINUTE_MS, staleMs: 7 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: true },
    eco: { freshMs: 20 * MINUTE_MS, staleMs: 14 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: false },
    fresh: { freshMs: 45 * SECOND_MS, staleMs: 3 * DAY_MS, retentionTtlMs: 14 * DAY_MS, backgroundRevalidate: true },
  },
  playlist: {
    balanced: { freshMs: 5 * MINUTE_MS, staleMs: 7 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: true },
    eco: { freshMs: 30 * MINUTE_MS, staleMs: 14 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: false },
    fresh: { freshMs: 1 * MINUTE_MS, staleMs: 3 * DAY_MS, retentionTtlMs: 14 * DAY_MS, backgroundRevalidate: true },
  },
  album: {
    balanced: { freshMs: 6 * HOUR_MS, staleMs: 14 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: true },
    eco: { freshMs: 24 * HOUR_MS, staleMs: 30 * DAY_MS, retentionTtlMs: 60 * DAY_MS, backgroundRevalidate: false },
    fresh: { freshMs: 1 * HOUR_MS, staleMs: 7 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: true },
  },
  artist: {
    balanced: { freshMs: 6 * HOUR_MS, staleMs: 14 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: true },
    eco: { freshMs: 24 * HOUR_MS, staleMs: 30 * DAY_MS, retentionTtlMs: 60 * DAY_MS, backgroundRevalidate: false },
    fresh: { freshMs: 1 * HOUR_MS, staleMs: 7 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: true },
  },
  track: {
    balanced: { freshMs: 24 * HOUR_MS, staleMs: 30 * DAY_MS, retentionTtlMs: 60 * DAY_MS, backgroundRevalidate: true },
    eco: { freshMs: 7 * DAY_MS, staleMs: 30 * DAY_MS, retentionTtlMs: 90 * DAY_MS, backgroundRevalidate: false },
    fresh: { freshMs: 6 * HOUR_MS, staleMs: 14 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: true },
  },
  lyrics: {
    balanced: { freshMs: 14 * DAY_MS, staleMs: 90 * DAY_MS, retentionTtlMs: null, backgroundRevalidate: false },
    eco: { freshMs: 30 * DAY_MS, staleMs: 180 * DAY_MS, retentionTtlMs: null, backgroundRevalidate: false },
    fresh: { freshMs: 7 * DAY_MS, staleMs: 30 * DAY_MS, retentionTtlMs: 90 * DAY_MS, backgroundRevalidate: true },
  },
  search: {
    balanced: { freshMs: 10 * MINUTE_MS, staleMs: 1 * DAY_MS, retentionTtlMs: 3 * DAY_MS, backgroundRevalidate: true },
    eco: { freshMs: 1 * HOUR_MS, staleMs: 3 * DAY_MS, retentionTtlMs: 7 * DAY_MS, backgroundRevalidate: false },
    fresh: { freshMs: 2 * MINUTE_MS, staleMs: 6 * HOUR_MS, retentionTtlMs: 24 * HOUR_MS, backgroundRevalidate: true },
  },
  browse: {
    balanced: { freshMs: 15 * MINUTE_MS, staleMs: 2 * DAY_MS, retentionTtlMs: 7 * DAY_MS, backgroundRevalidate: true },
    eco: { freshMs: 2 * HOUR_MS, staleMs: 7 * DAY_MS, retentionTtlMs: 14 * DAY_MS, backgroundRevalidate: false },
    fresh: { freshMs: 5 * MINUTE_MS, staleMs: 12 * HOUR_MS, retentionTtlMs: 3 * DAY_MS, backgroundRevalidate: true },
  },
  recommendations: {
    balanced: { freshMs: 15 * MINUTE_MS, staleMs: 1 * DAY_MS, retentionTtlMs: 3 * DAY_MS, backgroundRevalidate: true },
    eco: { freshMs: 1 * HOUR_MS, staleMs: 3 * DAY_MS, retentionTtlMs: 7 * DAY_MS, backgroundRevalidate: false },
    fresh: { freshMs: 5 * MINUTE_MS, staleMs: 6 * HOUR_MS, retentionTtlMs: 24 * HOUR_MS, backgroundRevalidate: true },
  },
  translation: {
    balanced: { freshMs: 14 * DAY_MS, staleMs: 90 * DAY_MS, retentionTtlMs: null, backgroundRevalidate: false },
    eco: { freshMs: 30 * DAY_MS, staleMs: 180 * DAY_MS, retentionTtlMs: null, backgroundRevalidate: false },
    fresh: { freshMs: 7 * DAY_MS, staleMs: 30 * DAY_MS, retentionTtlMs: 90 * DAY_MS, backgroundRevalidate: false },
  },
  other: {
    balanced: { freshMs: 15 * MINUTE_MS, staleMs: 7 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: true },
    eco: { freshMs: 1 * HOUR_MS, staleMs: 14 * DAY_MS, retentionTtlMs: 30 * DAY_MS, backgroundRevalidate: false },
    fresh: { freshMs: 5 * MINUTE_MS, staleMs: 3 * DAY_MS, retentionTtlMs: 14 * DAY_MS, backgroundRevalidate: true },
  },
};

export const ALL_CACHE_CATEGORIES = Object.keys(POLICY_TABLE) as CacheCategory[];
export const ALL_SYNC_PROFILES: readonly CacheSyncProfile[] = ["eco", "balanced", "fresh"];

/** Strips an optional `acct:<fingerprint>:` namespace prefix before category matching. */
export function stripAccountKeyPrefix(key: string): string {
  if (!key.startsWith("acct:")) return key;
  const separator = key.indexOf(":", 5);
  if (separator === -1) return key;
  return key.slice(separator + 1);
}

export function inferCacheCategory(key: string): CacheCategory {
  const unnamespaced = stripAccountKeyPrefix(key);
  if (unnamespaced.startsWith("youtube-music:library:")) return "library";
  if (unnamespaced.startsWith("youtube-music:playlist-tracks:")) {
    return unnamespaced.endsWith(":LM") ? "liked-songs" : "playlist";
  }
  if (unnamespaced.startsWith("youtube-music:playlist-description:")) return "playlist";
  if (unnamespaced.startsWith("youtube-music:album-tracks:")) return "album";
  if (unnamespaced.startsWith("youtube-music:artist:")) return "artist";
  if (unnamespaced.startsWith("youtube-music:track:")) return "track";
  if (unnamespaced.startsWith("lyrics:")) return "lyrics";
  if (
    unnamespaced.startsWith("youtube-music:mixed-search:")
    || unnamespaced.startsWith("youtube-music:search:")
    || unnamespaced.startsWith("youtube-music:search-suggestions:")
  ) {
    return "search";
  }
  if (unnamespaced.startsWith("youtube-music:browse:")) return "browse";
  if (unnamespaced.startsWith("youtube-music:recommendations:")) return "recommendations";
  if (unnamespaced.startsWith("translate:")) return "translation";
  return "other";
}

export function getCachePolicy(
  category: CacheCategory,
  profile: CacheSyncProfile = "balanced",
): CachePolicyWindow {
  return POLICY_TABLE[category]?.[profile] ?? POLICY_TABLE.other[profile];
}

export function classifyFreshness(
  updatedAtMs: number,
  retentionExpired: boolean,
  policy: CachePolicyWindow,
  nowMs = Date.now(),
): FreshnessStatus {
  if (retentionExpired) return "retention-expired";
  const ageMs = Math.max(0, nowMs - updatedAtMs);
  if (policy.retentionTtlMs !== null && ageMs >= policy.retentionTtlMs) {
    return "retention-expired";
  }
  if (ageMs < policy.freshMs) return "fresh";
  if (ageMs < policy.staleMs) return "stale";
  return "retention-expired";
}

export function isSensitivePrivacyCategory(category: CacheCategory): boolean {
  return category === "search" || category === "browse";
}
