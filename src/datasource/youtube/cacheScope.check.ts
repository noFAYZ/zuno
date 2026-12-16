export {};

import {
  buildAccountScope,
  fetchWithCachePolicy,
  hashChannelKey16,
  LEGACY_UNSCOPED_PREFIXES,
  scopedCacheKey,
} from "./cacheScope";
import {
  type CacheBackend,
  type CacheEntryMeta,
  type CacheStats,
  CacheStore,
  type CacheWriteResult,
  type CategoryCacheStats,
  inferCacheCategory,
} from "../../internal/cache";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message = ""): void {
  check(actual === expected, `${message} expected ${String(expected)}, got ${String(actual)}`);
}

function createMemoryBackend(now: () => number): CacheBackend {
  const entries = new Map<string, { value: string; category: string; updatedAtMs: number; ttlMs: number | null }>();
  const stats = (): CacheStats => ({
    maxBytes: 512 * 1024 * 1024,
    usedBytes: [...entries.values()].reduce((acc, item) => acc + item.value.length, 0),
    entryCount: entries.size,
    writable: true,
    writeError: null,
  });
  return {
    async getMeta(key, allowExpired): Promise<CacheEntryMeta | null> {
      const item = entries.get(key);
      if (!item) return null;
      const retentionExpired = item.ttlMs !== null && item.ttlMs > 0 && now() - item.updatedAtMs >= item.ttlMs;
      if (retentionExpired && !allowExpired) {
        entries.delete(key);
        return null;
      }
      return {
        value: item.value,
        category: item.category,
        updatedAtMs: item.updatedAtMs,
        ttlMs: item.ttlMs,
        retentionExpired,
      };
    },
    async set(key, value, category, ttlMs): Promise<CacheWriteResult> {
      entries.set(key, { value, category, updatedAtMs: now(), ttlMs });
      return { changed: true };
    },
    async remove(key) {
      return entries.delete(key);
    },
    async invalidatePrefix(prefix) {
      let count = 0;
      for (const key of [...entries.keys()]) {
        if (key.startsWith(prefix)) {
          entries.delete(key);
          count += 1;
        }
      }
      return count;
    },
    async stats() {
      return stats();
    },
    async categoryStats(): Promise<CategoryCacheStats[]> {
      return [];
    },
    async clearCategory(category) {
      for (const [key, item] of [...entries.entries()]) {
        if (item.category === category) entries.delete(key);
      }
      return stats();
    },
    async setDisabledCategories() {
      return stats();
    },
    async setMaxBytes() {
      return stats();
    },
    async trimMemory() {},
    async clearAll() {
      entries.clear();
      return stats();
    },
  };
}

equal(buildAccountScope(null, "0::"), "guest", "signed-out users map to guest scope");
const hashA = hashChannelKey16("0::");
const hashB = hashChannelKey16("0:UCbrand:token");
equal(hashA.length, 16, "channel hash is 16 hex chars");
check(hashA !== hashB, "distinct channels produce distinct hashes");

const scopeA = buildAccountScope("slot123", "0::");
const keyA = scopedCacheKey(scopeA, "youtube-music:library:v11");
equal(keyA.startsWith("acct:slot123--"), true, "slot prefix present");
equal(inferCacheCategory(keyA), "library", "category inference strips slot--channel prefix");

const playlistV7Key = scopedCacheKey(scopeA, "youtube-music:playlist-tracks:v7:PLabc");
equal(inferCacheCategory(playlistV7Key), "playlist", "v7 playlist key infers playlist category");
const likedV7Key = scopedCacheKey(scopeA, "youtube-music:playlist-tracks:v7:LM");
equal(inferCacheCategory(likedV7Key), "liked-songs", "v7 LM key infers liked-songs category");

const guestKey = scopedCacheKey(buildAccountScope(null, "0::"), "youtube-music:browse:v2:home");
equal(guestKey, "acct:guest:youtube-music:browse:v2:home", "guest key format");
equal(inferCacheCategory(guestKey), "browse", "guest key infers browse category");

// Public caches stay un-scoped and out of legacy cleanup prefixes.
for (const publicPrefix of ["lyrics:", "translate:", "youtube-music:track:"]) {
  check(
    !LEGACY_UNSCOPED_PREFIXES.some((legacy) => publicPrefix.startsWith(legacy) || legacy.startsWith(publicPrefix)),
    `${publicPrefix} must not be deleted by legacy cleanup`,
  );
}

// fetchWithCachePolicy: miss -> fresh hit (0 network) -> forceRefresh -> mutation epoch guard.
let nowMs = 1_000_000;
const testStore = new CacheStore(createMemoryBackend(() => nowMs), () => nowMs);
const testKey = scopedCacheKey(scopeA, "youtube-music:playlist-tracks:v7:PLcheck");
let fetchCount = 0;
const first = await fetchWithCachePolicy<string[]>({
  cacheKey: testKey,
  category: "playlist",
  store: testStore,
  fetchFresh: async () => {
    fetchCount += 1;
    return ["t1", "t2"];
  },
});
equal(fetchCount, 1, "miss triggers fetchFresh");
equal(first.length, 2, "first result returned");

const second = await fetchWithCachePolicy<string[]>({
  cacheKey: testKey,
  category: "playlist",
  store: testStore,
  fetchFresh: async () => {
    fetchCount += 1;
    return ["t3"];
  },
});
equal(fetchCount, 1, "fresh cache hit skips fetchFresh");
equal(second.join(","), "t1,t2", "cached value returned on fresh hit");

const forced = await fetchWithCachePolicy<string[]>({
  cacheKey: testKey,
  category: "playlist",
  forceRefresh: true,
  store: testStore,
  fetchFresh: async () => {
    fetchCount += 1;
    return ["t1", "t2", "t3"];
  },
});
equal(fetchCount, 2, "forceRefresh bypasses fresh cache");
equal(forced.length, 3, "forceRefresh updates result");

// In-flight fetch started before a mutation must not overwrite the mutated state.
let releaseInflight!: () => void;
let markStarted!: () => void;
const fetchStarted = new Promise<void>((resolve) => {
  markStarted = resolve;
});
const inflightPromise = fetchWithCachePolicy<string[]>({
  cacheKey: testKey,
  category: "playlist",
  forceRefresh: true,
  store: testStore,
  fetchFresh: () =>
    new Promise<string[]>((resolve) => {
      releaseInflight = () => resolve(["stale-fetch"]);
      markStarted();
    }),
});
await fetchStarted;
const endMutation = testStore.beginKeyMutation(testKey);
releaseInflight();
await inflightPromise;
endMutation();
const afterMutation = await testStore.getJson<string[]>(testKey);
equal(afterMutation?.join(","), "t1,t2,t3", "mutated key rejects stale in-flight cache write");

// allowFallbackOnFailure callback suppresses fallback when an active account switches mid-flight.
let activeAccountSlot = "slotA";
const slotAKey = scopedCacheKey(buildAccountScope("slotA", "0::"), "youtube-music:library:v11");
await testStore.setJson(slotAKey, ["slotA-lib"], { category: "library" });
// Move past retention window so fetchWithCachePolicy hits network and tests the error fallback branch.
nowMs += 35 * 24 * 60 * 60 * 1000;
let threwOnAccountSwitch = false;
try {
  await fetchWithCachePolicy<string[]>({
    cacheKey: slotAKey,
    category: "library",
    store: testStore,
    allowFallbackOnFailure: () => activeAccountSlot === "slotA",
    fetchFresh: async () => {
      activeAccountSlot = "slotB";
      throw new Error("Account changed while syncing library.");
    },
  });
} catch {
  threwOnAccountSwitch = true;
}
equal(threwOnAccountSwitch, true, "dynamic allowFallbackOnFailure prevents returning old slot snapshot after switch");

// Transient empty failure keeps stale cache, whereas verified-empty explicitly clears it.
await testStore.setJson(playlistV7Key, ["track-1"], { category: "playlist" });
let transientFailed = false;
try {
  await fetchWithCachePolicy<string[]>({
    cacheKey: playlistV7Key,
    category: "playlist",
    forceRefresh: true,
    store: testStore,
    isValid: (items) => items.length > 0,
    shouldPersist: (items) => items.length > 0,
    fetchFresh: async () => {
      throw new Error("transient network error");
    },
  });
} catch {
  transientFailed = true;
}
equal(transientFailed, true, "transient failure throws");
equal(
  (await testStore.getJson<string[]>(playlistV7Key))?.join(","),
  "track-1",
  "transient failure preserves existing playlist snapshot",
);

const confirmedEmpty = await fetchWithCachePolicy<string[]>({
  cacheKey: playlistV7Key,
  category: "playlist",
  forceRefresh: true,
  store: testStore,
  isValid: (items) => items.length > 0,
  shouldPersist: (items) => items.length > 0,
  fetchFresh: async () => {
    await testStore.removeKey(playlistV7Key);
    return [];
  },
});
equal(confirmedEmpty.length, 0, "verified empty returns empty list");
equal(await testStore.getJson<string[]>(playlistV7Key), null, "verified empty clears stale playlist cache");

console.log("cacheScope: ok");
