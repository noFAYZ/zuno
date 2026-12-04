export {};

import { CacheStore, type CacheBackend } from "./store";
import type { CacheEntryMeta, CacheStats, CacheWriteResult, CategoryCacheStats } from "./types";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

function createMemoryBackend(now: () => number): {
  backend: CacheBackend;
  entries: Map<string, { value: string; category: string; updatedAtMs: number; ttlMs: number | null }>;
  disabled: Set<string>;
} {
  const entries = new Map<string, { value: string; category: string; updatedAtMs: number; ttlMs: number | null }>();
  const disabled = new Set<string>();

  const stats = (): CacheStats => ({
    maxBytes: 512 * 1024 * 1024,
    usedBytes: [...entries.values()].reduce((acc, item) => acc + item.value.length, 0),
    entryCount: entries.size,
  });

  const backend: CacheBackend = {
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
      if (disabled.has(category)) return { changed: false };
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
    async setDisabledCategories(categories) {
      disabled.clear();
      for (const cat of categories) disabled.add(cat);
      for (const [key, item] of [...entries.entries()]) {
        if (disabled.has(item.category)) entries.delete(key);
      }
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

  return { backend, entries, disabled };
}

async function main() {
  let fakeNow = 1_000;
  const mem = createMemoryBackend(() => fakeNow);
  const store = new CacheStore(mem.backend, () => fakeNow, { registerWithGlobalTrim: false });

  // 1. Pre-mutation epoch blocks refreshes started BEFORE or DURING the mutation.
  const playlistKey = "acct:a:youtube-music:playlist-tracks:v7:PL1";
  const beforeMutationEpoch = store.getKeyEpoch(playlistKey);
  await store.setJson(playlistKey, [{ id: "initial-track" }]);

  const endMutation = store.beginKeyMutation(playlistKey);
  // Refresh starts *during* the in-flight mutation and captures the post-begin epoch.
  const duringMutationEpoch = store.getKeyEpoch(playlistKey);

  // While mutation is still in-flight, even a refresh with duringMutationEpoch cannot commit.
  const midFlightCommit = await store.setJson(
    playlistKey,
    [{ id: "mid-flight-stale" }],
    { expectedEpoch: duringMutationEpoch },
  );
  equal(midFlightCommit, false, "refresh resolving while mutation is active must be dropped");

  // Remote mutation succeeds -> finish mutation window and commit confirmed state.
  endMutation();
  const mutationCommitted = await store.setJson(playlistKey, [{ id: "new-track" }]);
  equal(mutationCommitted, true, "mutation commit succeeds after endMutation()");

  // Refresh started before OR during the mutation resolving afterward must still be dropped.
  const staleBeforeCommit = await store.setJson(
    playlistKey,
    [{ id: "old-before" }],
    { expectedEpoch: beforeMutationEpoch },
  );
  const staleDuringCommit = await store.setJson(
    playlistKey,
    [{ id: "old-during" }],
    { expectedEpoch: duringMutationEpoch },
  );
  equal(staleBeforeCommit, false, "pre-mutation refresh dropped after mutation");
  equal(staleDuringCommit, false, "mid-mutation refresh dropped after mutation");
  const current = await store.getJson<Array<{ id: string }>>(playlistKey);
  equal(JSON.stringify(current), JSON.stringify([{ id: "new-track" }]), "newer entry preserved");

  // 2. Non-destructive read keeps retention-expired entries usable for offline/stale-if-error fallback.
  fakeNow = 1_000 + 35 * 24 * 60 * 60 * 1000;
  const meta = await store.getEntryWithMeta<Array<{ id: string }>>(playlistKey);
  equal(meta.status, "retention-expired", "classifies retention-expired");
  equal(JSON.stringify(meta.value), JSON.stringify([{ id: "new-track" }]), "payload returned for fallback");
  equal(mem.entries.has(playlistKey), true, "read must not delete retained fallback payload");
  equal(await store.getJson(playlistKey), null, "normal getJson must not serve retention-expired without fallback flag");
  equal(
    JSON.stringify(await store.getJson(playlistKey, { allowRetentionExpiredFallback: true })),
    JSON.stringify([{ id: "new-track" }]),
    "fallback flag returns retained payload",
  );

  // 3. Privacy gate blocks search/browse writes and clears existing entries.
  const searchKey = "acct:a:youtube-music:search:v1:ambient";
  await store.setJson(searchKey, ["track-1"]);
  equal(mem.entries.has(searchKey), true, "search entry written when enabled");

  await store.setSearchBrowseCachingEnabled(false);
  equal(mem.entries.has(searchKey), false, "search entry cleared when disabled");
  const blockedWrite = await store.setJson(searchKey, ["track-2"]);
  equal(blockedWrite, false, "write blocked when disabled");
  equal(await store.getJson(searchKey), null, "disabled category always misses");

  // 4. Prefix epoch bump invalidates matching account keys.
  const acctKey = "acct:a:youtube-music:library:v11";
  const acctEpoch = store.getKeyEpoch(acctKey);
  store.bumpPrefixEpoch("acct:a:");
  equal(store.isKeyEpochCurrent(acctKey, acctEpoch), false, "prefix bump invalidates matching key epoch");
}

await main();
