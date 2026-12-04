export {};

import {
  ALL_CACHE_CATEGORIES,
  ALL_SYNC_PROFILES,
  classifyFreshness,
  getCachePolicy,
  inferCacheCategory,
} from "./policy";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

for (const category of ALL_CACHE_CATEGORIES) {
  for (const profile of ALL_SYNC_PROFILES) {
    const policy = getCachePolicy(category, profile);
    check(policy.freshMs > 0, `${category}/${profile} freshMs must be positive`);
    check(
      policy.freshMs < policy.staleMs,
      `${category}/${profile} freshMs (${policy.freshMs}) must be < staleMs (${policy.staleMs})`,
    );
    check(
      policy.retentionTtlMs === null || policy.staleMs <= policy.retentionTtlMs,
      `${category}/${profile} staleMs must be <= retentionTtlMs (or null for unbounded retention)`,
    );
  }
}

equal(getCachePolicy("lyrics", "balanced").retentionTtlMs, null, "lyrics balanced retention is null");
equal(getCachePolicy("lyrics", "eco").retentionTtlMs, null, "lyrics eco retention is null");

equal(inferCacheCategory("acct:slot1:youtube-music:library:v11"), "library", "infer library");
equal(inferCacheCategory("acct:slot1:youtube-music:playlist-tracks:v7:LM"), "liked-songs", "infer liked-songs");
equal(inferCacheCategory("acct:slot1:youtube-music:playlist-tracks:v7:PL123"), "playlist", "infer playlist");
equal(inferCacheCategory("youtube-music:search:v1:lofi"), "search", "infer search");
equal(inferCacheCategory("acct:slot1:youtube-music:browse:v1:home"), "browse", "infer browse");
equal(inferCacheCategory("lyrics:synced:v3:vid1"), "lyrics", "infer lyrics");

const playlistPolicy = getCachePolicy("playlist", "balanced");
equal(classifyFreshness(1_000, false, playlistPolicy, 1_000 + playlistPolicy.freshMs - 1), "fresh", "fresh window");
equal(classifyFreshness(1_000, false, playlistPolicy, 1_000 + playlistPolicy.freshMs), "stale", "stale window");
equal(
  classifyFreshness(1_000, false, playlistPolicy, 1_000 + (playlistPolicy.retentionTtlMs ?? 0)),
  "retention-expired",
  "retention deadline",
);
equal(classifyFreshness(1_000, true, playlistPolicy, 1_005), "retention-expired", "retentionExpired flag");

const lyricsPolicy = getCachePolicy("lyrics", "balanced");
equal(
  classifyFreshness(1_000, false, lyricsPolicy, 1_000 + lyricsPolicy.staleMs + 1_000),
  "retention-expired",
  "past staleMs classifies retention-expired even with null retentionTtlMs",
);
