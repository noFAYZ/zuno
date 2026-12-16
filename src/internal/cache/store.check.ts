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
    writable: true,
    writeError: null,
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

  const failingInvalidateBackend: CacheBackend = {
    ...mem.backend,
    async invalidatePrefix() {
      throw new Error("simulated prefix invalidation failure");
    },
  };
  const failingInvalidateStore = new CacheStore(failingInvalidateBackend, () => fakeNow, {
    registerWithGlobalTrim: false,
  });
  let invalidationRejected = false;
  try {
    await failingInvalidateStore.invalidatePrefix("legacy:");
  } catch {
    invalidationRejected = true;
  }
  equal(invalidationRejected, true, "failed prefix invalidation rejects for caller retry");

  // 5. In-flight backend.set outliving a mutation epoch & deferred getMeta privacy race.
  const gatedBackend: CacheBackend = { ...mem.backend };
  const raceStore = new CacheStore(gatedBackend, () => fakeNow, { registerWithGlobalTrim: false });
  const raceKey = "acct:a:youtube-music:playlist-tracks:v7:PLrace";
  const staleEpoch = raceStore.getKeyEpoch(raceKey);

  // Hold the first backend.set in flight while a mutation starts, completes, and queues new data.
  let releaseStaleSet!: () => void;
  const setWait = new Promise<void>((r) => {
    releaseStaleSet = r;
  });
  gatedBackend.set = async (key, value, category, ttlMs) => {
    await setWait;
    gatedBackend.set = mem.backend.set.bind(mem.backend);
    return mem.backend.set(key, value, category, ttlMs);
  };
  const staleWritePromise = raceStore.setJson(
    raceKey,
    [{ id: "stale-in-flight" }],
    { expectedEpoch: staleEpoch },
  );
  await Promise.resolve();

  const finishRaceMutation = raceStore.beginKeyMutation(raceKey);
  finishRaceMutation();
  const mutationWritePromise = raceStore.setJson(raceKey, [{ id: "confirmed-mutation" }]);

  releaseStaleSet();
  const [staleAccepted, mutationAccepted] = await Promise.all([
    staleWritePromise,
    mutationWritePromise,
  ]);
  equal(staleAccepted, false, "in-flight stale write outliving mutation epoch must report false");
  equal(mutationAccepted, true, "queued mutation write succeeds");
  equal(
    JSON.stringify(await raceStore.getJson(raceKey)),
    JSON.stringify([{ id: "confirmed-mutation" }]),
    "confirmed mutation data survives stale in-flight write",
  );

  // Deferred getMeta race: disabling search caching while read is pending must return miss.
  const deferredSearchKey = "acct:a:youtube-music:search:v1:shoegaze";
  await raceStore.setSearchBrowseCachingEnabled(true);
  await raceStore.setJson(deferredSearchKey, ["song-1"]);
  // Clear memo so next read hits backend.getMeta.
  await raceStore.trimMemory({ aggressive: true });

  let getMetaEntered = false;
  let releaseGetMeta!: () => void;
  const getMetaWait = new Promise<void>((r) => {
    releaseGetMeta = r;
  });
  gatedBackend.getMeta = async (key, allowExpired) => {
    getMetaEntered = true;
    const snapshot = await mem.backend.getMeta(key, allowExpired);
    await getMetaWait;
    return snapshot;
  };

  const pendingRead = raceStore.getEntryWithMeta<string[]>(deferredSearchKey);
  await Promise.resolve();
  equal(getMetaEntered, true, "deferred read entered backend.getMeta");
  await raceStore.setSearchBrowseCachingEnabled(false);
  releaseGetMeta();

  const raceReadResult = await pendingRead;
  equal(raceReadResult.status, "miss", "deferred read after privacy disable must miss");
  equal(raceReadResult.value, null, "deferred read after privacy disable must not return payload");

  // A key invalidation while getMeta is pending must fence the late result too.
  const deferredKey = "youtube-music:track:v1:deferred-key-invalidation";
  await raceStore.setJson(deferredKey, { id: "before-clear" });
  await raceStore.trimMemory({ aggressive: true });
  let releaseKeyRead!: () => void;
  const keyReadWait = new Promise<void>((r) => {
    releaseKeyRead = r;
  });
  const originalGetMeta = gatedBackend.getMeta.bind(gatedBackend);
  gatedBackend.getMeta = async (key, allowExpired) => {
    const snapshot = await originalGetMeta(key, allowExpired);
    if (key === deferredKey) await keyReadWait;
    return snapshot;
  };
  const pendingKeyRead = raceStore.getEntryWithMeta(deferredKey);
  await Promise.resolve();
  await raceStore.removeKey(deferredKey);
  releaseKeyRead();
  const keyReadResult = await pendingKeyRead;
  equal(keyReadResult.status, "miss", "deferred read after key invalidation must miss");
  equal(keyReadResult.value, null, "deferred read after key invalidation must not return payload");
  gatedBackend.getMeta = originalGetMeta;

  // 6. Unwritable disk fallback keeps entries in session RAM and stops spamming backend.set.
  let diskWriteCalls = 0;
  const unwritableMessage = "Zuno cannot write to cache folder \"/tmp/zuno-readonly\".";
  const roBackend: CacheBackend = {
    ...mem.backend,
    async set() {
      diskWriteCalls += 1;
      return { changed: false, writable: false, writeError: unwritableMessage };
    },
    async clearAll() {
      return { ...(await mem.backend.clearAll()), writable: true, writeError: null };
    },
  };
  const roStore = new CacheStore(roBackend, () => fakeNow, { registerWithGlobalTrim: false });
  const roKey1 = "youtube-music:track:v1:ro1";
  const roKey2 = "youtube-music:track:v1:ro2";

  equal(await roStore.setJson(roKey1, { id: "ro1" }), false, "first unwritable write reports false");
  equal(diskWriteCalls, 1, "first write hit backend.set once");
  equal(roStore.getStorageStatus().writable, false, "store switched to read-only fallback");
  equal(roStore.getStorageStatus().writeError, unwritableMessage, "readable error surfaced");

  // Second write skips backend.set completely and stores in session memo.
  equal(await roStore.setJson(roKey2, { id: "ro2" }), false, "second write skips disk cleanly");
  equal(diskWriteCalls, 1, "subsequent writes must not spam backend.set");
  equal(
    JSON.stringify(await roStore.getJson(roKey2)),
    JSON.stringify({ id: "ro2" }),
    "in-memory session cache still serves writes",
  );

  // Recovery via clearAll restores writable state.
  await roStore.clearAll();
  equal(roStore.getStorageStatus().writable, true, "clearAll restores writable status");
  equal(roStore.getStorageStatus().writeError, null, "clearAll clears writeError");

  // 7. Unwritable fallback must NOT bypass privacy disable that ran while backend.set was pending.
  let releaseRoPrivacySet!: () => void;
  const roPrivacyWait = new Promise<void>((r) => {
    releaseRoPrivacySet = r;
  });
  const roPrivacyBackend: CacheBackend = {
    ...mem.backend,
    async set() {
      await roPrivacyWait;
      return { changed: false, writable: false, writeError: unwritableMessage };
    },
  };
  const roPrivacyStore = new CacheStore(roPrivacyBackend, () => fakeNow, { registerWithGlobalTrim: false });
  const roPrivacyKey = "acct:a:youtube-music:search:v1:privacy-ro";
  const pendingRoPrivacyWrite = roPrivacyStore.setJson(roPrivacyKey, ["secret-query"]);
  await Promise.resolve();
  await roPrivacyStore.setSearchBrowseCachingEnabled(false);
  releaseRoPrivacySet();
  equal(await pendingRoPrivacyWrite, false, "unwritable write after privacy disable returns false");
  // Re-enable search caching: stale search value must NOT appear from memo.
  await roPrivacyStore.setSearchBrowseCachingEnabled(true);
  equal(
    await roPrivacyStore.getJson(roPrivacyKey),
    null,
    "re-enabling category after unwritable race must not expose invalidated entry",
  );

  // 8. Disabling JS memo stays enforced even when low-memory mode is toggled off.
  let backendGets = 0;
  const memoBackend = createMemoryBackend(() => fakeNow);
  const countingBackend: CacheBackend = {
    ...memoBackend.backend,
    async getMeta(key, allowExpired) {
      backendGets += 1;
      return memoBackend.backend.getMeta(key, allowExpired);
    },
  };
  const memoStore = new CacheStore(countingBackend, () => fakeNow, { registerWithGlobalTrim: false });
  const memoKey = "youtube-music:track:v1:memo-toggle";
  await memoStore.setJson(memoKey, { id: "memo-toggle" });
  await memoStore.getJson(memoKey);
  equal(backendGets, 0, "enabled memo serves cached write without backend hit");

  memoStore.setMemoEnabled(false);
  await memoStore.getJson(memoKey);
  equal(backendGets, 1, "disabled memo reads from backend");

  memoStore.setLowMemoryMode(true);
  memoStore.setLowMemoryMode(false);
  await memoStore.getJson(memoKey);
  equal(backendGets, 2, "toggling low-memory mode off does not re-enable disabled JS memo");

  // 9. Concurrent confirmed mutations commit with allowDuringActiveMutation while SWR stays fenced.
  const concKey = "acct:a:youtube-music:playlist-tracks:v7:LM";
  const swrEpoch = store.getKeyEpoch(concKey, "liked-songs");
  const endMut1 = store.beginKeyMutation(concKey);
  const endMut2 = store.beginKeyMutation(concKey);
  endMut1();
  const swrBlocked = await store.setJson(concKey, [{ id: "stale-swr" }], {
    category: "liked-songs",
    expectedEpoch: swrEpoch,
  });
  equal(swrBlocked, false, "SWR refresh stays blocked while sibling mutation is active");
  const mut1Committed = await store.setJson(concKey, [{ id: "mut1" }], {
    category: "liked-songs",
    allowDuringActiveMutation: true,
  });
  equal(mut1Committed, true, "confirmed mutation commits while sibling mutation is still active");
  endMut2();
  const afterClear = store.clearCategory("liked-songs");
  await afterClear;
  equal(await store.getJson(concKey, { category: "liked-songs" }), null, "clearCategory removes entry");
}

await main();
