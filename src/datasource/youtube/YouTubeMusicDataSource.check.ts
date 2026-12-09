/**
 * Self-check for `removeAccountOutcome`, `artistFromSubtitle`, and playlist pagination/recovery.
 */
export {};

import type { Innertube } from "youtubei.js";
import type { Playlist } from "../types";
import {
  type CacheBackend,
  type CacheEntryMeta,
  type CacheStats,
  CacheStore,
  type CacheWriteResult,
  type CategoryCacheStats,
} from "../../internal/cache";
import { setOnline } from "../../internal/connectivity";
import {
  YouTubeMusicDataSource,
  artistFromSubtitle,
  buildPlaylistPageKey,
  computeContinuationPaceDelayMs,
  parsePlaylistPageIndex,
  removeAccountOutcome,
} from "./YouTubeMusicDataSource";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

// Removing an account that was not active must not disturb the current session at all.
check(
  removeAccountOutcome("cookie-a", "cookie-a") === "unchanged",
  "same cookie before and after means the removed account was not the active one",
);

// Removing the active account with another stored one falls back to it.
check(
  removeAccountOutcome("cookie-a", "cookie-b") === "switched",
  "a different, non-null cookie afterward means another stored account took over",
);

// Removing the last account leaves nothing active.
check(
  removeAccountOutcome("cookie-a", null) === "signed-out",
  "no cookie afterward means that was the last stored account",
);

// Removing the only account while never having been signed in is still a no-op, not a crash.
check(
  removeAccountOutcome(null, null) === "unchanged",
  "null before and after must not be read as switching to 'no one'",
);

console.log("YouTubeMusicDataSource.removeAccountOutcome: ok");

// An album card on an artist's own page names no artist; its year is not one (#169).
check(artistFromSubtitle("Album • 2021") === undefined, "type and year alone name no artist");
check(artistFromSubtitle("2016") === undefined, "a bare year is not an artist");
check(artistFromSubtitle("Radiohead • 1995") === "Radiohead", "an artist beside a year survives");
check(artistFromSubtitle("Single • The 1975") === "The 1975", "a name containing digits is still a name");
check(artistFromSubtitle(undefined) === undefined, "no subtitle, no artist");

console.log("YouTubeMusicDataSource.artistFromSubtitle: ok");

// Playlist pagination cursors preserve page offsets for expired-session recovery and bounded pacing.
const pageKey3 = buildPlaylistPageKey("PLtest", 3);
check(parsePlaylistPageIndex(pageKey3) === 3, "parses encoded playlist page index");
check(parsePlaylistPageIndex("PLtest:legacy:abc") === 1, "defaults legacy pageKey offset to 1");
check(computeContinuationPaceDelayMs(0) === 150, "continuation pace lower bound is 150ms");
check(computeContinuationPaceDelayMs(0.9999) === 300, "continuation pace upper bound is 300ms");

// --- Functional playlist pagination & recovery tests --------------------------------------

const storage = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
};

function createMemoryBackend(now: () => number): {
  backend: CacheBackend;
  entries: Map<string, { value: string; category: string; updatedAtMs: number; ttlMs: number | null }>;
} {
  const entries = new Map<string, { value: string; category: string; updatedAtMs: number; ttlMs: number | null }>();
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
  return { backend, entries };
}

interface MockPage {
  items: Array<{ id: string; title: string; item_type: "song"; author: { name: string } }>;
  has_continuation: boolean;
  getContinuation: () => Promise<MockPage>;
}

const makeItem = (id: string) => ({
  id,
  title: `Title ${id}`,
  item_type: "song" as const,
  author: { name: "Artist" },
});

function buildMockPages(
  slices: string[][],
  options: { failAtContinuation?: (continuationIndex: number, callNumber: number) => Error | null } = {},
): () => MockPage {
  let getPlaylistCall = 0;
  return () => {
    const callNumber = ++getPlaylistCall;
    const makePage = (index: number): MockPage => ({
      items: slices[index].map(makeItem),
      has_continuation: index < slices.length - 1,
      getContinuation: async () => {
        const nextIndex = index + 1;
        const failure = options.failAtContinuation?.(nextIndex, callNumber);
        if (failure) throw failure;
        return makePage(nextIndex);
      },
    });
    return makePage(0);
  };
}

class TestableDataSource extends YouTubeMusicDataSource {
  private readonly getPlaylistImpl: (id: string) => Promise<MockPage>;

  constructor(
    store: CacheStore,
    getPlaylistImpl: (id: string) => Promise<MockPage>,
  ) {
    super({
      store,
      paceContinuation: async () => {},
    });
    this.getPlaylistImpl = getPlaylistImpl;
  }

  protected override async ensureAccountContext(): Promise<void> {}

  protected override async getMusicClient(): Promise<Innertube> {
    return {
      music: {
        getPlaylist: this.getPlaylistImpl,
      },
    } as unknown as Innertube;
  }

  setAccountState(slotId: string | null, epoch?: number): void {
    this.activeSlotId = slotId;
    if (epoch !== undefined) {
      this.accountEpoch = epoch;
    } else {
      this.accountEpoch += 1;
    }
    this.syncMembershipAndScope({ emitIfChanged: true });
  }

  getActiveSessionCount(): number {
    return this.playlistPageSessions.size;
  }

  getSessionKeys(): string[] {
    return [...this.playlistPageSessions.keys()];
  }
}

const playlist: Playlist = {
  id: "PL_TEST_PAGINATION",
  title: "Pagination Test",
  owner: "Zuno",
  kind: "playlist",
};

const ids = (tracks: Array<{ id: string }>) => tracks.map((t) => t.id).join(",");

// 1. Expired/trimmed session recovery returns ONLY the requested slice and never skips a page.
{
  const fakeNow = 1_000_000;
  const mem = createMemoryBackend(() => fakeNow);
  const store = new CacheStore(mem.backend, () => fakeNow, { registerWithGlobalTrim: false });
  const factory = buildMockPages([
    ["vid00000001", "vid00000002"],
    ["vid00000003"],
    ["vid00000004", "vid00000005"],
    ["vid00000006"],
  ]);
  const ds = new TestableDataSource(store, async () => factory());
  ds.setAccountState("slotA", 0);

  const p0 = await ds.getPlaylistTrackPage(playlist);
  equal(ids(p0.tracks), "vid00000001,vid00000002", "page 0 returns initial slice");
  equal(p0.hasMore, true, "page 0 has more");
  equal(parsePlaylistPageIndex(p0.nextPageKey!), 1, "page 0 cursor points to continuation 1");
  equal(mem.entries.size, 0, "partial page 0 is not persisted to disk");

  const p1 = await ds.getPlaylistTrackPage(playlist, p0.nextPageKey);
  equal(ids(p1.tracks), "vid00000003", "page 1 returns slice 1");
  equal(p1.hasMore, true, "page 1 has more");
  equal(parsePlaylistPageIndex(p1.nextPageKey!), 2, "page 1 cursor points to continuation 2");

  // Simulate minimize trim clearing `playlistPageSessions`.
  ds.trimMemory();
  equal(ds.getActiveSessionCount(), 0, "trimMemory clears active continuation sessions");

  const p2Recovered = await ds.getPlaylistTrackPage(playlist, p1.nextPageKey);
  equal(
    ids(p2Recovered.tracks),
    "vid00000004,vid00000005",
    "recovery returns ONLY requested page 2 slice (not accumulated P0+P1+P2)",
  );
  equal(p2Recovered.hasMore, true, "recovered page 2 preserves hasMore");
  equal(parsePlaylistPageIndex(p2Recovered.nextPageKey!), 3, "recovered cursor points to continuation 3");

  const p3 = await ds.getPlaylistTrackPage(playlist, p2Recovered.nextPageKey);
  equal(ids(p3.tracks), "vid00000006", "page 3 after recovery returns final slice without skipping");
  equal(p3.hasMore, false, "page 3 finishes playlist");

  const cached = await store.getJson<Array<{ id: string }>>(
    "acct:slotA--1d70745d9b5835f8:youtube-music:playlist-tracks:v7:PL_TEST_PAGINATION",
  );
  // Check via mem.entries directly so channel hash does not have to be hardcoded.
  equal(mem.entries.size, 1, "complete snapshot is persisted once pagination finishes");
  const savedTracks = JSON.parse([...mem.entries.values()][0].value) as Array<{ id: string }>;
  equal(
    ids(savedTracks),
    "vid00000001,vid00000002,vid00000003,vid00000004,vid00000005,vid00000006",
    "persisted snapshot contains all pages in full",
  );
  void cached;
}

// 2. Empty intermediate continuation page advances cursor accurately across normal + recovery paths.
{
  const fakeNow = 2_000_000;
  const mem = createMemoryBackend(() => fakeNow);
  const store = new CacheStore(mem.backend, () => fakeNow, { registerWithGlobalTrim: false });
  const factory = buildMockPages([
    ["vid00000010"],
    [], // Empty continuation page 1
    ["vid00000012"],
    ["vid00000013"],
    ["vid00000014"],
  ]);
  const ds = new TestableDataSource(store, async () => factory());
  ds.setAccountState("slotA", 0);

  const p0 = await ds.getPlaylistTrackPage(playlist);
  const p1 = await ds.getPlaylistTrackPage(playlist, p0.nextPageKey);
  equal(ids(p1.tracks), "vid00000012", "normal walk skips empty page 1 and returns page 2");
  equal(parsePlaylistPageIndex(p1.nextPageKey!), 3, "cursor increments by 2 continuations consumed");

  ds.trimMemory();
  const p3Recovered = await ds.getPlaylistTrackPage(playlist, p1.nextPageKey);
  equal(ids(p3Recovered.tracks), "vid00000013", "recovery lands on page 3 without skipping or duplicating");
  equal(parsePlaylistPageIndex(p3Recovered.nextPageKey!), 4, "recovered cursor points to page 4");

  const p4 = await ds.getPlaylistTrackPage(playlist, p3Recovered.nextPageKey);
  equal(ids(p4.tracks), "vid00000014", "final page 4 loads cleanly");
  equal(p4.hasMore, false, "ends cleanly at page 4");
}

// 3. Continuation failure recovery online vs throwing when offline.
{
  const fakeNow = 3_000_000;
  const mem = createMemoryBackend(() => fakeNow);
  const store = new CacheStore(mem.backend, () => fakeNow, { registerWithGlobalTrim: false });
  const factory = buildMockPages(
    [
      ["vid00000020"],
      ["vid00000021"],
      ["vid00000022"],
      ["vid00000023"],
    ],
    {
      // Fail continuation #2 on the initial getPlaylist call, succeed on recovery call #2.
      failAtContinuation: (nextIndex, callNumber) =>
        callNumber === 1 && nextIndex === 2 ? new Error("stale continuation token") : null,
    },
  );
  const ds = new TestableDataSource(store, async () => factory());
  ds.setAccountState("slotA", 0);
  setOnline(true);

  const p0 = await ds.getPlaylistTrackPage(playlist);
  const p1 = await ds.getPlaylistTrackPage(playlist, p0.nextPageKey);
  const p2Recovered = await ds.getPlaylistTrackPage(playlist, p1.nextPageKey);
  equal(ids(p2Recovered.tracks), "vid00000022", "online continuation error recovers page 2 slice");
  equal(p2Recovered.hasMore, true, "recovery preserves remaining pages");

  const p3 = await ds.getPlaylistTrackPage(playlist, p2Recovered.nextPageKey);
  equal(ids(p3.tracks), "vid00000023", "finishes page 3 after continuation failure recovery");
  equal(p3.hasMore, false, "completes playlist");

  // Offline failure must throw so UI preserves hasMore and shows retry rather than truncating.
  const offlineFactory = buildMockPages(
    [["vid00000030"], ["vid00000031"]],
    {
      failAtContinuation: () => new Error("network down"),
    },
  );
  const offlineDs = new TestableDataSource(
    new CacheStore(createMemoryBackend(() => fakeNow).backend, () => fakeNow, { registerWithGlobalTrim: false }),
    async () => offlineFactory(),
  );
  offlineDs.setAccountState("slotA", 0);
  const offP0 = await offlineDs.getPlaylistTrackPage(playlist);
  setOnline(false);
  let threwOffline = false;
  try {
    await offlineDs.getPlaylistTrackPage(playlist, offP0.nextPageKey);
  } catch {
    threwOffline = true;
  } finally {
    setOnline(true);
  }
  equal(threwOffline, true, "offline continuation failure throws instead of truncating playlist");
}

// 4. Account-epoch invalidation prevents stale session reuse and cross-account writes.
{
  const fakeNow = 4_000_000;
  const mem = createMemoryBackend(() => fakeNow);
  const store = new CacheStore(mem.backend, () => fakeNow, { registerWithGlobalTrim: false });
  const slicesA = [["vid00000040"], ["vid00000041"]];
  const slicesB = [["vid00000050"], ["vid00000051"]];
  let activeAccount = "A";
  let dsRef: TestableDataSource | null = null;
  let switchMidContinuation = false;

  const ds = new TestableDataSource(store, async () => {
    const pages = activeAccount === "A" ? slicesA : slicesB;
    return {
      items: pages[0].map(makeItem),
      has_continuation: true,
      getContinuation: async () => {
        if (switchMidContinuation && dsRef) {
          activeAccount = "B";
          dsRef.setAccountState("slotB", 1);
        }
        return {
          items: pages[1].map(makeItem),
          has_continuation: false,
          getContinuation: async () => {
            throw new Error("unexpected");
          },
        };
      },
    };
  });
  dsRef = ds;
  ds.setAccountState("slotA", 0);

  // 4a. Switching accounts clears active sessions and isolates subsequent recovery to slotB.
  const p0A = await ds.getPlaylistTrackPage(playlist);
  equal(ds.getActiveSessionCount(), 1, "account A session stored");
  activeAccount = "B";
  ds.setAccountState("slotB", 1);
  equal(ds.getActiveSessionCount(), 0, "account switch drops old account sessions");

  const p1B = await ds.getPlaylistTrackPage(playlist, p0A.nextPageKey);
  equal(ids(p1B.tracks), "vid00000051", "stale cursor recovers under active account B, not account A");
  equal(
    [...mem.entries.keys()].every((key) => key.startsWith("acct:slotB--")),
    true,
    "account A cache key is never written after switching to account B",
  );

  // 4b. Mid-flight account switch during getContinuation() must not persist into slotA or slotB.
  await store.clearAll();
  activeAccount = "A";
  ds.setAccountState("slotA", 2);
  const p0Mid = await ds.getPlaylistTrackPage(playlist);
  switchMidContinuation = true;
  await ds.getPlaylistTrackPage(playlist, p0Mid.nextPageKey);
  switchMidContinuation = false;
  equal(mem.entries.size, 0, "mid-flight account switch aborts persisting old account's snapshot");
}

console.log("YouTubeMusicDataSource.playlistPagination: ok");
