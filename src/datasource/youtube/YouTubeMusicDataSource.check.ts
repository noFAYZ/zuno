/**
 * Self-check for `removeAccountOutcome`, `artistFromSubtitle`, and playlist pagination/recovery.
 */
export {};

import type { Innertube } from "youtubei.js";
import type {
  Album,
  ArtistPage,
  BrowsePage,
  BrowseTarget,
  LibrarySnapshot,
  Lyrics,
  Playlist,
  Track,
} from "../types";
import type { DataSourceFreshnessInfo } from "../DataSource";
import { AuthExpiredError } from "../DataSource";
import {
  type CacheBackend,
  type CacheEntryMeta,
  type CacheStats,
  CacheStore,
  type CacheWriteResult,
  type CategoryCacheStats,
  type CacheInvalidationEvent,
  clearCacheInvalidationListeners,
  RateLimitCooldownError,
  subscribeCacheInvalidation,
  youtubeRequestGuard,
} from "../../internal/cache";
import { setOnline } from "../../internal/connectivity";
import {
  isTrackKnownInPlaylist,
  rememberTrackInPlaylist,
} from "../../player/playlistMembership";
import { setLiveCookie } from "./tauriFetch";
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
Object.assign(globalThis, {
  window: {},
  localStorage: {
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  },
});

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
  private readonly actionsExecuteImpl?: (
    path: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown>;
  private readonly fetchLibraryFreshImpl?: () => Promise<{
    snapshot: LibrarySnapshot;
    playlistsComplete?: boolean;
  }>;
  private readonly fetchAlbumTracksFreshImpl?: (album: Album) => Promise<Track[]>;
  private readonly fetchArtistFreshImpl?: (artistId: string) => Promise<ArtistPage>;
  private readonly fetchBrowsePageFreshImpl?: (target: BrowseTarget) => Promise<BrowsePage>;
  private readonly fetchSyncedLyricsImpl?: (track: Track) => Promise<Lyrics>;
  private readonly fetchTrackFreshImpl?: (trackId: string) => Promise<Track>;
  private readonly isSignedInSessionRejectedImpl?: () => Promise<boolean>;

  constructor(
    store: CacheStore,
    getPlaylistImpl: (id: string) => Promise<MockPage>,
    options: {
      actionsExecute?: (path: string, args?: Record<string, unknown>) => Promise<unknown>;
      fetchLibraryFresh?: () => Promise<{
        snapshot: LibrarySnapshot;
        playlistsComplete?: boolean;
      }>;
      fetchAlbumTracksFresh?: (album: Album) => Promise<Track[]>;
      fetchArtistFresh?: (artistId: string) => Promise<ArtistPage>;
      fetchBrowsePageFresh?: (target: BrowseTarget) => Promise<BrowsePage>;
      fetchSyncedLyrics?: (track: Track) => Promise<Lyrics>;
      fetchTrackFresh?: (trackId: string) => Promise<Track>;
      isSignedInSessionRejected?: () => Promise<boolean>;
    } = {},
  ) {
    super({
      store,
      paceContinuation: async () => {},
    });
    this.getPlaylistImpl = getPlaylistImpl;
    this.actionsExecuteImpl = options.actionsExecute;
    this.fetchLibraryFreshImpl = options.fetchLibraryFresh;
    this.fetchAlbumTracksFreshImpl = options.fetchAlbumTracksFresh;
    this.fetchArtistFreshImpl = options.fetchArtistFresh;
    this.fetchBrowsePageFreshImpl = options.fetchBrowsePageFresh;
    this.fetchSyncedLyricsImpl = options.fetchSyncedLyrics;
    this.fetchTrackFreshImpl = options.fetchTrackFresh;
    this.isSignedInSessionRejectedImpl = options.isSignedInSessionRejected;
  }

  protected override async ensureAccountContext(): Promise<void> {}

  protected override async getMusicClient(): Promise<Innertube> {
    return {
      music: {
        getPlaylist: this.getPlaylistImpl,
      },
      actions: {
        execute: async (path: string, args?: Record<string, unknown>) => {
          if (this.actionsExecuteImpl) {
            return this.actionsExecuteImpl(path, args);
          }
          return { success: true, status_code: 200, data: {} };
        },
      },
    } as unknown as Innertube;
  }

  protected override async fetchLibraryFresh(
    expectedAccountEpoch: number,
    expectedSlotId: string | null,
  ): Promise<LibrarySnapshot> {
    if (this.fetchLibraryFreshImpl) {
      this.assertAccountEpoch(expectedAccountEpoch, expectedSlotId);
      const { snapshot, playlistsComplete = true } = await this.fetchLibraryFreshImpl();
      this.assertAccountEpoch(expectedAccountEpoch, expectedSlotId);
      const targetScope = this.getActiveCacheScope();
      await this.pruneDeletedPlaylistCaches(snapshot, {
        expectedAccountEpoch,
        expectedSlotId,
        targetScope,
        playlistsComplete,
      });
      return snapshot;
    }
    return super.fetchLibraryFresh(expectedAccountEpoch, expectedSlotId);
  }

  protected override async fetchAlbumTracksFresh(album: Album): Promise<Track[]> {
    if (this.fetchAlbumTracksFreshImpl) return this.fetchAlbumTracksFreshImpl(album);
    return super.fetchAlbumTracksFresh(album);
  }

  protected override async fetchArtistFresh(artistId: string): Promise<ArtistPage> {
    if (this.fetchArtistFreshImpl) return this.fetchArtistFreshImpl(artistId);
    return super.fetchArtistFresh(artistId);
  }

  protected override async fetchBrowsePageFresh(surface: BrowseTarget): Promise<BrowsePage> {
    if (this.fetchBrowsePageFreshImpl) return this.fetchBrowsePageFreshImpl(surface);
    return super.fetchBrowsePageFresh(surface);
  }

  protected override async fetchSyncedLyrics(track: Track): Promise<Lyrics> {
    if (this.fetchSyncedLyricsImpl) return this.fetchSyncedLyricsImpl(track);
    return super.fetchSyncedLyrics(track);
  }

  protected override async fetchTrackFresh(trackId: string): Promise<Track> {
    if (this.fetchTrackFreshImpl) return this.fetchTrackFreshImpl(trackId);
    return super.fetchTrackFresh(trackId);
  }

  protected override async isSignedInSessionRejected(): Promise<boolean> {
    if (this.isSignedInSessionRejectedImpl) return this.isSignedInSessionRejectedImpl();
    return false;
  }

  async callLoadLibrarySectionResult(
    browseId: string,
    libraryLanding: unknown,
    filterName: string,
    itemTypes: string[],
  ): Promise<{ items: unknown[]; complete: boolean }> {
    const client = await this.getMusicClient();
    return this.loadLibrarySectionResult(client, browseId, libraryLanding, filterName, itemTypes);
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

  getScopePrefix(): string {
    return `acct:${this.getActiveCacheScope()}:`;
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

// --- Liked-songs & playlist cache matrix checks --------------------------------------------

const makeTrack = (id: string, playlistItemId?: string): Track => ({
  id,
  source: "youtube",
  title: `Track ${id}`,
  artist: "Artist",
  playlistItemId,
});

// 5. Empty playlist & 1-track playlist snapshots + verified-empty cleanup.
{
  let fakeNow = 5_000_000;
  const mem = createMemoryBackend(() => fakeNow);
  const store = new CacheStore(mem.backend, () => fakeNow, { registerWithGlobalTrim: false });
  const emptyPl: Playlist = { id: "PL_EMPTY", title: "Empty", owner: "Zuno", kind: "playlist" };
  const singlePl: Playlist = { id: "PL_ONE", title: "One", owner: "Zuno", kind: "playlist" };

  let emptyFactory = buildMockPages([[]]);
  const ds = new TestableDataSource(
    store,
    async (id) => (id === emptyPl.id ? emptyFactory() : buildMockPages([["vid00000101"]])()),
    {
      actionsExecute: async () => ({ header: { type: "MusicDetailHeader" } }),
    },
  );
  ds.setAccountState("slotA", 0);

  // Seed a stale snapshot + membership for PL_EMPTY, then advance past retention TTL so
  // getPlaylistTrackPage fetches live empty state and prunes both disk cache & membership.
  const staleKey = `${ds.getScopePrefix()}youtube-music:playlist-tracks:v7:${emptyPl.id}`;
  await store.setJson(staleKey, [makeTrack("vid00000999")], { category: "playlist" });
  rememberTrackInPlaylist(makeTrack("vid00000999"), emptyPl);
  equal(isTrackKnownInPlaylist(makeTrack("vid00000999"), emptyPl), true, "membership seeded");

  const emptyEvents: CacheInvalidationEvent[] = [];
  const unsubEmpty = subscribeCacheInvalidation((event) => emptyEvents.push(event));
  fakeNow += 31 * 24 * 60 * 60 * 1000;
  emptyFactory = buildMockPages([[]]);
  const emptyRes = await ds.getPlaylistTrackPage(emptyPl);
  unsubEmpty();

  equal(emptyRes.tracks.length, 0, "empty playlist returns []");
  equal(emptyRes.hasMore, false, "empty playlist hasMore=false");
  equal(mem.entries.has(staleKey), false, "verified-empty playlist removes stale disk snapshot");
  equal(
    isTrackKnownInPlaylist(makeTrack("vid00000999"), emptyPl),
    false,
    "verified-empty playlist clears membership",
  );
  equal(
    emptyEvents.some((e) => e.scope.type === "playlist" && e.scope.playlistId === emptyPl.id),
    true,
    "verified-empty playlist emits playlist invalidation",
  );

  // 1-track playlist persists complete v7 snapshot.
  const oneRes = await ds.getPlaylistTrackPage(singlePl);
  equal(oneRes.tracks.length, 1, "1-track playlist returns 1 track");
  equal(oneRes.hasMore, false, "1-track playlist completes on page 0");
  const singleKey = `${ds.getScopePrefix()}youtube-music:playlist-tracks:v7:${singlePl.id}`;
  const persistedSingle = await store.getJson<Track[]>(singleKey, { category: "playlist" });
  equal(persistedSingle?.length, 1, "1-track playlist persisted to disk");
}

// 6. Duplicate-safe playlistItemId removal (including removing last track) & deletePlaylist.
{
  const fakeNow = 6_000_000;
  const mem = createMemoryBackend(() => fakeNow);
  const store = new CacheStore(mem.backend, () => fakeNow, { registerWithGlobalTrim: false });
  const pl: Playlist = {
    id: "PL_EDIT",
    title: "Editable",
    owner: "Zuno",
    kind: "playlist",
    isEditable: true,
    isSaved: true,
  };
  const executedCalls: Array<{ path: string; args?: Record<string, unknown> }> = [];
  const ds = new TestableDataSource(
    store,
    async () => buildMockPages([[]])(),
    {
      actionsExecute: async (path, args) => {
        executedCalls.push({ path, args });
        return { success: true, status_code: 200 };
      },
    },
  );
  setLiveCookie("cookie-matrix");
  ds.setAccountState("slotA", 0);

  const trackKey = `${ds.getScopePrefix()}youtube-music:playlist-tracks:v7:${pl.id}`;
  const descKey = `${ds.getScopePrefix()}youtube-music:playlist-description:v1:${pl.id}`;
  const libKey = `${ds.getScopePrefix()}youtube-music:library:v11`;

  const row1 = makeTrack("vid_dup_1", "SET_ITEM_1");
  const row2 = makeTrack("vid_dup_1", "SET_ITEM_2");
  await store.setJson(trackKey, [row1, row2], { category: "playlist" });
  await store.setJson(descKey, { description: "My notes" }, { category: "playlist" });
  await store.setJson<LibrarySnapshot>(
    libKey,
    {
      account: { name: "User A" },
      albums: [],
      artists: [],
      playlists: [pl],
      likedSongsPlaylist: { id: "LM", title: "Liked Songs", owner: "YouTube Music", kind: "liked-songs" },
      likedSongs: [],
      librarySongs: [],
      recentlyPlayed: [],
    },
    { category: "library" },
  );

  // Remove only row1 by playlistItemId, preserving row2.
  await ds.removeTrackFromPlaylist(row1, pl);
  const afterFirstRemove = await store.getJson<Track[]>(trackKey, { category: "playlist" });
  equal(afterFirstRemove?.length, 1, "removes only targeted playlistItemId");
  equal(afterFirstRemove?.[0].playlistItemId, "SET_ITEM_2", "retains sibling duplicate row");

  // Remove final track -> removes cache key cleanly (never persists []).
  await ds.removeTrackFromPlaylist(row2, pl);
  equal(mem.entries.has(trackKey), false, "removing last track deletes playlist cache key");

  // Re-seed and test deletePlaylist clearing tracks, description, library, membership, and emitting "clear".
  await store.setJson(trackKey, [row1], { category: "playlist" });
  rememberTrackInPlaylist(row1, pl);
  const deleteEvents: CacheInvalidationEvent[] = [];
  const unsubDelete = subscribeCacheInvalidation((e) => deleteEvents.push(e));
  await ds.deletePlaylist(pl);
  unsubDelete();

  equal(mem.entries.has(trackKey), false, "deletePlaylist removes tracks key");
  equal(mem.entries.has(descKey), false, "deletePlaylist removes description key");
  equal(isTrackKnownInPlaylist(row1, pl), false, "deletePlaylist clears membership");
  const libAfterDelete = await store.getJson<LibrarySnapshot>(libKey, { category: "library" });
  equal(libAfterDelete?.playlists.length, 0, "deletePlaylist removes playlist from cached library");
  equal(
    deleteEvents.some(
      (e) => e.scope.type === "playlist" && e.scope.playlistId === pl.id && e.reason === "clear",
    ),
    true,
    "deletePlaylist emits playlist clear invalidation",
  );
}

// 7. Liked Songs (LM) concurrent like/unlike across multiple subscribed listeners + last-track removal.
{
  const fakeNow = 7_000_000;
  const mem = createMemoryBackend(() => fakeNow);
  const store = new CacheStore(mem.backend, () => fakeNow, { registerWithGlobalTrim: false });
  const ds = new TestableDataSource(
    store,
    async () => buildMockPages([[]])(),
    {
      actionsExecute: async (path) => {
        if (path === "/next") {
          return {
            success: true,
            status_code: 200,
            data: {
              likeEndpoint: {
                status: "LIKE",
                target: { videoId: "vid_like_1" },
                likeParams: "lp",
                dislikeParams: "dp",
                removeLikeParams: "rp",
              },
              endpoints: [
                {
                  likeEndpoint: {
                    status: "INDIFFERENT",
                    target: { videoId: "vid_like_1" },
                    removeLikeParams: "rp",
                  },
                },
              ],
            },
          };
        }
        return { success: true, status_code: 200 };
      },
    },
  );
  setLiveCookie("cookie-liked");
  ds.setAccountState("slotA", 0);

  const libKey = `${ds.getScopePrefix()}youtube-music:library:v11`;
  const lmKey = `${ds.getScopePrefix()}youtube-music:playlist-tracks:v7:LM`;
  const t1 = makeTrack("vid_like_1");
  const t2 = makeTrack("vid_like_2");

  await store.setJson(lmKey, [t1], { category: "liked-songs" });
  await store.setJson<LibrarySnapshot>(
    libKey,
    {
      account: { name: "User A" },
      albums: [],
      artists: [],
      playlists: [],
      likedSongsPlaylist: { id: "LM", title: "Liked Songs", owner: "YouTube Music", kind: "liked-songs" },
      likedSongs: [t1],
      librarySongs: [],
      recentlyPlayed: [],
    },
    { category: "library" },
  );

  const tabAListener: CacheInvalidationEvent[] = [];
  const tabBListener: CacheInvalidationEvent[] = [];
  const unsubTabA = subscribeCacheInvalidation((e) => tabAListener.push(e));
  const unsubTabB = subscribeCacheInvalidation((e) => tabBListener.push(e));

  // Concurrent like (t2) and unlike (t1) while multiple tab listeners are subscribed.
  await Promise.all([
    ds.setTrackRating(t2, "like"),
    ds.setTrackRating(t1, "none"),
  ]);

  let lmSnapshot = await store.getJson<Track[]>(lmKey, { category: "liked-songs" });
  equal(lmSnapshot?.map((t) => t.id).join(","), "vid_like_2", "concurrent like+unlike leaves only t2 in LM");

  // Unliking the LAST liked track removes the LM cache key completely.
  await ds.setTrackRating(t2, "none");
  unsubTabA();
  unsubTabB();

  lmSnapshot = await store.getJson<Track[]>(lmKey, { category: "liked-songs" });
  equal(lmSnapshot, null, "unliking last liked song removes LM cache key");
  const libAfterUnlikeAll = await store.getJson<LibrarySnapshot>(libKey, { category: "library" });
  equal(libAfterUnlikeAll?.likedSongs.length, 0, "cached library likedSongs becomes empty");
  equal(
    tabAListener.filter((e) => e.scope.type === "liked-songs").length,
    3,
    "tab A receives all 3 liked-songs invalidations",
  );
  equal(
    tabBListener.filter((e) => e.scope.type === "liked-songs").length,
    3,
    "tab B receives all 3 liked-songs invalidations",
  );
}

// 8. Zero-API-call deleted-playlist cache pruning on getLibrary + account-switch isolation.
{
  const fakeNow = 8_000_000;
  const mem = createMemoryBackend(() => fakeNow);
  const store = new CacheStore(mem.backend, () => fakeNow, { registerWithGlobalTrim: false });
  const keepPl: Playlist = { id: "PL_KEEP", title: "Keep", owner: "Zuno", kind: "playlist", isSaved: true };
  const gonePl: Playlist = { id: "VLPL_GONE", title: "Gone", owner: "Zuno", kind: "playlist", isSaved: true };
  let playlistEndpointCalls = 0;

  const freshSnapshot: LibrarySnapshot = {
    account: { name: "User A" },
    albums: [],
    artists: [],
    playlists: [keepPl],
    likedSongsPlaylist: { id: "LM", title: "Liked Songs", owner: "YouTube Music", kind: "liked-songs" },
    likedSongs: [makeTrack("vid_liked_keep")],
    librarySongs: [],
    recentlyPlayed: [],
  };

  const ds = new TestableDataSource(
    store,
    async () => {
      playlistEndpointCalls += 1;
      return buildMockPages([[]])();
    },
    {
      fetchLibraryFresh: async () => ({ snapshot: freshSnapshot, playlistsComplete: true }),
    },
  );
  ds.setAccountState("slotA", 0);

  const libKeyA = `${ds.getScopePrefix()}youtube-music:library:v11`;
  const keepTrackKey = `${ds.getScopePrefix()}youtube-music:playlist-tracks:v7:${keepPl.id}`;
  const goneTrackKey = `${ds.getScopePrefix()}youtube-music:playlist-tracks:v7:PL_GONE`;
  const goneDescKey = `${ds.getScopePrefix()}youtube-music:playlist-description:v1:${gonePl.id}`;
  const lmKeyA = `${ds.getScopePrefix()}youtube-music:playlist-tracks:v7:LM`;

  // Seed previous expired library containing both PL_KEEP and VLPL_GONE, plus tracks/descriptions/membership.
  await store.setJson<LibrarySnapshot>(
    libKeyA,
    { ...freshSnapshot, playlists: [keepPl, gonePl] },
    { category: "library" },
  );
  mem.entries.set(libKeyA, {
    ...mem.entries.get(libKeyA)!,
    updatedAtMs: fakeNow - 31 * 24 * 60 * 60 * 1000,
    ttlMs: 30 * 24 * 60 * 60 * 1000,
  });
  await store.setJson(keepTrackKey, [makeTrack("vid_keep_1")], { category: "playlist" });
  await store.setJson(goneTrackKey, [makeTrack("vid_gone_1")], { category: "playlist" });
  await store.setJson(goneDescKey, { description: "Gone desc" }, { category: "playlist" });
  await store.setJson(lmKeyA, [makeTrack("vid_liked_keep")], { category: "liked-songs" });
  rememberTrackInPlaylist(makeTrack("vid_gone_1"), gonePl);

  const pruneEvents: CacheInvalidationEvent[] = [];
  const unsubPrune = subscribeCacheInvalidation((e) => pruneEvents.push(e));
  await ds.getLibrary(undefined, undefined, { forceRefresh: true });
  unsubPrune();

  equal(playlistEndpointCalls, 0, "deleted-playlist pruning on getLibrary makes 0 playlist API calls");
  equal(mem.entries.has(goneTrackKey), false, "prunes deleted playlist tracks cache");
  equal(mem.entries.has(goneDescKey), false, "prunes deleted playlist description cache");
  equal(mem.entries.has(keepTrackKey), true, "keeps surviving playlist tracks cache");
  equal(mem.entries.has(lmKeyA), true, "never prunes LM Liked Songs cache");
  equal(isTrackKnownInPlaylist(makeTrack("vid_gone_1"), gonePl), false, "clears deleted playlist membership");
  equal(
    pruneEvents.some(
      (e) => e.scope.type === "playlist" && e.scope.playlistId === gonePl.id && e.reason === "clear",
    ),
    true,
    "emits playlist clear invalidation for remotely deleted playlist",
  );

  // Switch to account B and verify account A caches & membership remain isolated.
  ds.setAccountState("slotB", 1);
  equal(
    await store.getJson<Track[]>(keepTrackKey, { category: "playlist" }) !== null,
    true,
    "account A cache stays intact on disk",
  );
  equal(
    await store.getJson<Track[]>(
      `${ds.getScopePrefix()}youtube-music:playlist-tracks:v7:${keepPl.id}`,
      { category: "playlist" },
    ),
    null,
    "account B sees empty cache for same playlist ID",
  );
}

// 9. Account-switch race fence during pruneDeletedPlaylistCaches protects new account's cache & membership.
{
  const fakeNow = 9_000_000;
  const mem = createMemoryBackend(() => fakeNow);
  let releaseDelayedGet!: () => void;
  let delayNextGet = false;
  const racingBackend: CacheBackend = {
    ...mem.backend,
    async getMeta(key, allowExpired) {
      if (delayNextGet) {
        delayNextGet = false;
        await new Promise<void>((resolve) => {
          releaseDelayedGet = resolve;
        });
      }
      return mem.backend.getMeta(key, allowExpired);
    },
  };
  const store = new CacheStore(racingBackend, () => fakeNow, { registerWithGlobalTrim: false });
  const keepPl: Playlist = { id: "PL_KEEP", title: "Keep", owner: "Zuno", kind: "playlist", isSaved: true };
  const sharedIdPl: Playlist = { id: "PL_SHARED_ID", title: "Shared", owner: "Zuno", kind: "playlist", isSaved: true };

  const snapshotA: LibrarySnapshot = {
    account: { name: "User A" },
    albums: [],
    artists: [],
    playlists: [keepPl],
    likedSongsPlaylist: { id: "LM", title: "Liked Songs", owner: "YouTube Music", kind: "liked-songs" },
    likedSongs: [makeTrack("vid_a")],
    librarySongs: [],
    recentlyPlayed: [],
  };

  const ds = new TestableDataSource(
    store,
    async () => buildMockPages([[]])(),
    {
      fetchLibraryFresh: async () => ({ snapshot: snapshotA, playlistsComplete: true }),
    },
  );

  // Seed account B with PL_SHARED_ID cache and membership first.
  ds.setAccountState("slotB", 1);
  const trackKeyB = `${ds.getScopePrefix()}youtube-music:playlist-tracks:v7:${sharedIdPl.id}`;
  await store.setJson(trackKeyB, [makeTrack("vid_b_keep")], { category: "playlist" });
  rememberTrackInPlaylist(makeTrack("vid_b_keep"), sharedIdPl);

  // Switch to account A where previous library had PL_SHARED_ID (now deleted on A).
  ds.setAccountState("slotA", 2);
  const libKeyA = `${ds.getScopePrefix()}youtube-music:library:v11`;
  await store.setJson<LibrarySnapshot>(
    libKeyA,
    { ...snapshotA, playlists: [keepPl, sharedIdPl] },
    { category: "library" },
  );

  // Pause inside pruneDeletedPlaylistCaches's `store.getEntryWithMeta` await, then switch to slotB.
  delayNextGet = true;
  const syncPromise = ds.getLibrary(undefined, undefined, { forceRefresh: true });
  // Wait a microtask turn so getLibrary reaches the delayed getMeta await inside pruneDeletedPlaylistCaches.
  await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 10));
  ds.setAccountState("slotB", 3);
  releaseDelayedGet();

  let abortedOnAccountSwitch = false;
  try {
    await syncPromise;
  } catch {
    abortedOnAccountSwitch = true;
  }
  equal(abortedOnAccountSwitch, true, "getLibrary aborts pruning when account switches mid-await");
  equal(
    mem.entries.has(trackKeyB),
    true,
    "account B's playlist cache survives mid-prune account switch",
  );
  equal(
    isTrackKnownInPlaylist(makeTrack("vid_b_keep"), sharedIdPl),
    true,
    "account B's membership survives mid-prune account switch",
  );
}

// 10. Incomplete playlist section responses never trigger deleted-playlist cache pruning.
{
  const fakeNow = 10_000_000;
  const mem = createMemoryBackend(() => fakeNow);
  const store = new CacheStore(mem.backend, () => fakeNow, { registerWithGlobalTrim: false });
  const keepPl: Playlist = { id: "PL_KEEP", title: "Keep", owner: "Zuno", kind: "playlist", isSaved: true };
  const missingPl: Playlist = { id: "PL_MISSING", title: "Missing", owner: "Zuno", kind: "playlist", isSaved: true };

  // 10a. Verify loadLibrarySectionResult completeness provenance across failure/fallback cases.
  let browseMode: "partial-continuation" | "dedicated-error-fallback" | "empty-fallback-mismatch" | "complete" =
    "partial-continuation";
  const sectionDs = new TestableDataSource(
    store,
    async () => buildMockPages([[]])(),
    {
      actionsExecute: async (_path, args) => {
        if (browseMode === "partial-continuation") {
          if (args?.continuation) {
            throw new Error("continuation 503");
          }
          return {
            items: [{ item_type: "playlist", title: "Keep", id: "PL_KEEP" }],
            continuation: "CONT_PAGE_2",
            contents: [{}],
          };
        }
        if (browseMode === "dedicated-error-fallback") {
          throw new Error("browse failed");
        }
        if (browseMode === "empty-fallback-mismatch") {
          return { items: [] };
        }
        return {
          items: [{ item_type: "playlist", title: "Keep", id: "PL_KEEP" }],
        };
      },
    },
  );

  const partialResult = await sectionDs.callLoadLibrarySectionResult(
    "FEmusic_liked_playlists",
    {},
    "Playlists",
    ["playlist"],
  );
  equal(partialResult.complete, false, "continuation failure marks playlist listing incomplete");
  equal(partialResult.items.length, 1, "keeps partial items already fetched");

  browseMode = "dedicated-error-fallback";
  const fallbackLanding = {
    contents_memo: {
      getType: () => [
        {
          chips: [
            {
              text: "Playlists",
              endpoint: {
                call: async () => ({
                  items: [{ item_type: "playlist", title: "Keep", id: "PL_KEEP" }],
                }),
              },
            },
          ],
        },
      ],
    },
  };
  const fallbackResult = await sectionDs.callLoadLibrarySectionResult(
    "FEmusic_liked_playlists",
    fallbackLanding,
    "Playlists",
    ["playlist"],
  );
  equal(fallbackResult.complete, false, "dedicated browse error fallback marks listing incomplete");

  browseMode = "empty-fallback-mismatch";
  const mismatchResult = await sectionDs.callLoadLibrarySectionResult(
    "FEmusic_liked_playlists",
    fallbackLanding,
    "Playlists",
    ["playlist"],
  );
  equal(mismatchResult.complete, false, "empty dedicated + non-empty fallback marks listing incomplete");

  browseMode = "complete";
  const completeResult = await sectionDs.callLoadLibrarySectionResult(
    "FEmusic_liked_playlists",
    {},
    "Playlists",
    ["playlist"],
  );
  equal(completeResult.complete, true, "clean dedicated browse marks listing complete");

  // 10b. getLibrary with playlistsComplete=false must preserve PL_MISSING cache & membership.
  let nextPlaylistsComplete = false;
  const incompleteSnapshot: LibrarySnapshot = {
    account: { name: "User A" },
    albums: [],
    artists: [],
    playlists: [keepPl],
    likedSongsPlaylist: { id: "LM", title: "Liked Songs", owner: "YouTube Music", kind: "liked-songs" },
    likedSongs: [makeTrack("vid_liked_1")],
    librarySongs: [],
    recentlyPlayed: [],
  };
  const libDs = new TestableDataSource(
    store,
    async () => buildMockPages([[]])(),
    {
      fetchLibraryFresh: async () => ({
        snapshot: incompleteSnapshot,
        playlistsComplete: nextPlaylistsComplete,
      }),
    },
  );
  libDs.setAccountState("slotA", 0);

  const libKey = `${libDs.getScopePrefix()}youtube-music:library:v11`;
  const missingTrackKey = `${libDs.getScopePrefix()}youtube-music:playlist-tracks:v7:${missingPl.id}`;
  await store.setJson<LibrarySnapshot>(
    libKey,
    { ...incompleteSnapshot, playlists: [keepPl, missingPl] },
    { category: "library" },
  );
  await store.setJson(missingTrackKey, [makeTrack("vid_missing_1")], { category: "playlist" });
  rememberTrackInPlaylist(makeTrack("vid_missing_1"), missingPl);

  await libDs.getLibrary(undefined, undefined, { forceRefresh: true });
  equal(mem.entries.has(missingTrackKey), true, "incomplete playlist listing does NOT prune cache");
  equal(
    isTrackKnownInPlaylist(makeTrack("vid_missing_1"), missingPl),
    true,
    "incomplete playlist listing does NOT clear membership",
  );

  // Once a subsequent sync confirms playlistsComplete=true, PL_MISSING is pruned.
  await store.setJson<LibrarySnapshot>(
    libKey,
    { ...incompleteSnapshot, playlists: [keepPl, missingPl] },
    { category: "library" },
  );
  nextPlaylistsComplete = true;
  await libDs.getLibrary(undefined, undefined, { forceRefresh: true });
  equal(mem.entries.has(missingTrackKey), false, "complete playlist listing prunes confirmed deletion");
  equal(
    isTrackKnownInPlaylist(makeTrack("vid_missing_1"), missingPl),
    false,
    "complete playlist listing clears membership for confirmed deletion",
  );
}

// 11. Per-view forceRefresh plumbing, freshness metadata & 429 circuit-breaker enforcement.
{
  let now = 1_700_000_000_000;
  const mem = createMemoryBackend(() => now);
  const store = new CacheStore(mem.backend, () => now, { registerWithGlobalTrim: false });
  store.setSyncProfile("balanced");

  let playlistVersion = 1;
  let albumVersion = 1;
  let artistVersion = 1;
  let browseVersion = 1;
  let lyricsVersion = 1;

  const album: Album = { id: "ALB_FORCE_1", title: "Album", artist: "Artist" };
  const track: Track = { id: "TRK_FORCE_1", source: "youtube", title: "Song", artist: "Artist" };
  const pl: Playlist = { id: "PL_FORCE_1", title: "Playlist", owner: "User" };

  const viewDs = new TestableDataSource(
    store,
    async () =>
      buildMockPages([[`vidForce${playlistVersion}01`, `vidForce${playlistVersion}02`]])(),
    {
      fetchAlbumTracksFresh: async () => [makeTrack(`albForce${albumVersion}01`)],
      fetchArtistFresh: async (id) => ({
        artist: { id, name: `Artist v${artistVersion}` },
        popularSongs: [makeTrack(`artForce${artistVersion}01`)],
        allSongs: [makeTrack(`artForce${artistVersion}01`)],
        releases: [],
        playlists: [],
      }),
      fetchBrowsePageFresh: async () => ({
        title: `Browse v${browseVersion}`,
        shelves: [{ title: `Shelf v${browseVersion}`, tracks: [makeTrack("brForce0001")], albums: [], playlists: [], artists: [], links: [] }],
      }),
      fetchSyncedLyrics: async () => ({
        timing: "synced",
        lines: [{ timeSec: 1, startTimeSec: 1, text: `Line v${lyricsVersion}` }],
        sourceId: "lrclib-exact",
        sourceLabel: "LRCLIB",
      }),
    },
  );
  viewDs.setAccountState("slotA", 0);

  const playlistFreshness: DataSourceFreshnessInfo[] = [];
  const p1 = await viewDs.getPlaylistTrackPage(pl, undefined, undefined, {
    onFreshness: (info) => playlistFreshness.push(info),
  });
  equal(p1.tracks[0].id, "vidForce101", "initial playlist page loads v1");
  equal(
    playlistFreshness[playlistFreshness.length - 1]?.fromCache,
    false,
    "initial playlist load reports network origin",
  );

  // Inside freshMs, normal call reads cache without calling fetch; forceRefresh fetches v2.
  playlistVersion = 2;
  const pCached = await viewDs.getPlaylistTrackPage(pl, undefined, undefined, {
    onFreshness: (info) => playlistFreshness.push(info),
  });
  equal(pCached.tracks[0].id, "vidForce101", "cached playlist stays v1 inside freshMs");
  equal(
    playlistFreshness[playlistFreshness.length - 1]?.fromCache,
    true,
    "cached playlist reports fromCache=true",
  );

  const pForced = await viewDs.getPlaylistTrackPage(pl, undefined, undefined, {
    forceRefresh: true,
    onFreshness: (info) => playlistFreshness.push(info),
  });
  equal(pForced.tracks[0].id, "vidForce201", "forceRefresh playlist bypasses fresh cache for v2");
  equal(
    playlistFreshness[playlistFreshness.length - 1]?.fromCache,
    false,
    "forceRefresh reports fresh network origin",
  );

  // Album, Artist, Browse, Lyrics forceRefresh plumbing.
  const alb1 = await viewDs.getAlbumTracks(album);
  equal(alb1[0].id, "albForce101", "initial album loads v1");
  albumVersion = 2;
  equal((await viewDs.getAlbumTracks(album))[0].id, "albForce101", "album serves v1 from cache");
  const albumFreshness: DataSourceFreshnessInfo[] = [];
  const alb2 = await viewDs.getAlbumTracks(album, undefined, {
    forceRefresh: true,
    onFreshness: (info) => albumFreshness.push(info),
  });
  equal(alb2[0].id, "albForce201", "forceRefresh album fetches v2");
  equal(
    albumFreshness[albumFreshness.length - 1]?.fromCache,
    false,
    "forceRefresh album reports network origin",
  );

  const art1 = await viewDs.getArtist("UC_FORCE");
  equal(art1.artist.name, "Artist v1", "initial artist loads v1");
  artistVersion = 2;
  equal((await viewDs.getArtist("UC_FORCE")).artist.name, "Artist v1", "artist serves v1 from cache");
  const art2 = await viewDs.getArtist("UC_FORCE", undefined, { forceRefresh: true });
  equal(art2.artist.name, "Artist v2", "forceRefresh artist fetches v2");

  const br1 = await viewDs.getBrowsePage("explore");
  equal(br1.title, "Browse v1", "initial browse loads v1");
  browseVersion = 2;
  equal((await viewDs.getBrowsePage("explore")).title, "Browse v1", "browse serves v1 from cache");
  const br2 = await viewDs.getBrowsePage("explore", { forceRefresh: true });
  equal(br2.title, "Browse v2", "forceRefresh browse fetches v2");

  const lyr1 = await viewDs.getLyrics(track);
  equal(lyr1.lines[0].text, "Line v1", "initial lyrics loads v1");
  lyricsVersion = 2;
  equal((await viewDs.getLyrics(track)).lines[0].text, "Line v1", "lyrics serves v1 from cache");
  const lyr2 = await viewDs.getLyrics(track, undefined, { forceRefresh: true });
  equal(lyr2.lines[0].text, "Line v2", "forceRefresh lyrics fetches v2");

  // Active 429 cooldown blocks YouTube forceRefresh while still allowing external lyrics refresh.
  youtubeRequestGuard.reset();
  youtubeRequestGuard.recordRateLimit(15_000);
  let playlistCooldownThrown = false;
  try {
    await viewDs.getPlaylistTrackPage(pl, undefined, undefined, { forceRefresh: true });
  } catch (error) {
    playlistCooldownThrown = error instanceof RateLimitCooldownError && error.remainingMs > 0;
  }
  equal(playlistCooldownThrown, true, "forceRefresh playlist respects 429 cooldown without bypassing");

  let albumCooldownThrown = false;
  try {
    await viewDs.getAlbumTracks(album, undefined, { forceRefresh: true });
  } catch (error) {
    albumCooldownThrown = error instanceof RateLimitCooldownError && error.remainingMs > 0;
  }
  equal(albumCooldownThrown, true, "forceRefresh album respects 429 cooldown without bypassing");

  lyricsVersion = 3;
  const lyr3 = await viewDs.getLyrics(track, undefined, { forceRefresh: true });
  equal(lyr3.lines[0].text, "Line v3", "lyrics forceRefresh still succeeds during YouTube cooldown");
  youtubeRequestGuard.reset();
  now += 1;
}

// 12. Concurrent page-1 deduplication & transient 806-byte empty-stub cache protection.
{
  let now = 1_800_000_000_000;
  const mem = createMemoryBackend(() => now);
  const store = new CacheStore(mem.backend, () => now, { registerWithGlobalTrim: false });
  const pl: Playlist = { id: "PL_STUB_SAFE", title: "Stub Safe", owner: "Zuno", kind: "playlist" };

  let getPlaylistCalls = 0;
  let browseCalls = 0;
  let stubOnly = true;

  const stubDs = new TestableDataSource(
    store,
    async () => {
      getPlaylistCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (stubOnly) {
        return buildMockPages([[]])();
      }
      return {
        ...buildMockPages([["vidStubOK01", "vidStubOK02"]])(),
        description: "Synced description",
      } as never;
    },
    {
      actionsExecute: async () => {
        browseCalls += 1;
        // Simulated 806-byte empty browse stub (no header/contents/shelf structure).
        return { responseContext: { visitorData: "transient-stub" } };
      },
    },
  );
  stubDs.setAccountState("slotA", 0);

  // Seed a retained disk snapshot, advance past retention TTL, then hit transient empty stubs.
  const cacheKey = `${stubDs.getScopePrefix()}youtube-music:playlist-tracks:v7:${pl.id}`;
  await store.setJson(cacheKey, [makeTrack("vidCached01")], { category: "playlist" });
  rememberTrackInPlaylist(makeTrack("vidCached01"), pl);
  now += 31 * 24 * 60 * 60 * 1000;

  const stubFreshness: DataSourceFreshnessInfo[] = [];
  const stubResult = await stubDs.getPlaylistTrackPage(pl, undefined, undefined, {
    onFreshness: (info) => stubFreshness.push(info),
  });
  equal(browseCalls, 3, "empty retries perform 1 browse per attempt (3 total, not 6)");
  equal(stubResult.tracks[0]?.id, "vidCached01", "transient empty stub falls back to retained cache");
  equal(mem.entries.has(cacheKey), true, "transient empty stub NEVER clears cached snapshot");
  equal(isTrackKnownInPlaylist(makeTrack("vidCached01"), pl), true, "transient empty stub preserves membership");
  equal(
    stubFreshness[stubFreshness.length - 1]?.state,
    "expired-fallback",
    "transient empty stub reports expired-fallback freshness",
  );

  // Concurrent getPlaylistTrackPage + getPlaylistDescription share a single network call.
  stubOnly = false;
  getPlaylistCalls = 0;
  const freshPl: Playlist = { id: "PL_DEDUPE_1", title: "Dedupe", owner: "Zuno", kind: "playlist" };
  const [pageA, pageB, desc] = await Promise.all([
    stubDs.getPlaylistTrackPage(freshPl),
    stubDs.getPlaylistTrackPage(freshPl),
    stubDs.getPlaylistDescription(freshPl),
  ]);
  equal(getPlaylistCalls, 1, "concurrent page-1 playlist & description loads dedupe to 1 call");
  equal(pageA.tracks.length, 2, "concurrent caller A receives full tracks");
  equal(pageB.tracks.length, 2, "concurrent caller B receives full tracks");
  equal(desc, "Synced description", "concurrent description reuses the same raw playlist response");
}

// 13. Cache-boundary media safety: stub/unavailable responses never overwrite healthy cache,
// and non-ASCII localized titles round-trip cleanly.
{
  let now = 1_900_000_000_000;
  const mem = createMemoryBackend(() => now);
  const store = new CacheStore(mem.backend, () => now, { registerWithGlobalTrim: false });

  let returnStub = false;
  const boundaryDs = new TestableDataSource(
    store,
    async () => buildMockPages([[]])(),
    {
      fetchTrackFresh: async (trackId) => {
        if (returnStub) {
          return {
            id: trackId,
            source: "youtube",
            title: `Track (${trackId})`,
            artist: "Unknown artist",
          };
        }
        return {
          id: trackId,
          source: "youtube",
          title: "夜に駆ける (Racing into the Night) ♪",
          artist: "YOASOBI",
          artworkUrl: "https://cdn/yoasobi.jpg",
        };
      },
      fetchArtistFresh: async (artistId) => {
        if (returnStub) {
          return {
            artist: { id: artistId, name: "" },
            popularSongs: [],
            allSongs: [],
            releases: [],
            playlists: [],
          };
        }
        return {
          artist: { id: artistId, name: "米津玄師", artworkUrl: "https://cdn/kenshi.jpg" },
          popularSongs: [makeTrack("vidKenshi01")],
          allSongs: [makeTrack("vidKenshi01")],
          releases: [],
          playlists: [],
        };
      },
    },
  );
  boundaryDs.setAccountState("slotA", 0);

  const healthyTrack = await boundaryDs.getTrack("vidYoasobi1");
  equal(healthyTrack.title, "夜に駆ける (Racing into the Night) ♪", "non-ASCII track round-trips");
  const healthyArtist = await boundaryDs.getArtist("UC_KENSHI");
  equal(healthyArtist.artist.name, "米津玄師", "non-ASCII artist round-trips");

  // Advance past retention TTL so foreground fetch runs and returns stub metadata.
  returnStub = true;
  now += 91 * 24 * 60 * 60 * 1000;

  await boundaryDs.getTrack("vidYoasobi1");
  const persistedTrack = await store.getJson<Track>("youtube-music:track:v1:vidYoasobi1", {
    category: "track",
    allowRetentionExpiredFallback: true,
  });
  equal(
    persistedTrack?.title,
    "夜に駆ける (Racing into the Night) ♪",
    "stub track metadata does NOT overwrite healthy cached track",
  );

  await boundaryDs.getArtist("UC_KENSHI");
  const persistedArtist = await store.getJson<ArtistPage>(
    `${boundaryDs.getScopePrefix()}youtube-music:artist:v10:UC_KENSHI`,
    { category: "artist", allowRetentionExpiredFallback: true },
  );
  equal(
    persistedArtist?.artist.name,
    "米津玄師",
    "empty stub artist page does NOT overwrite healthy cached artist",
  );
}

// 14. Refreshing Liked Songs (`LM`) directly syncs cached `library.likedSongs` on disk.
{
  const mem = createMemoryBackend(() => 9_000_000);
  const store = new CacheStore(mem.backend, () => 9_000_000, { registerWithGlobalTrim: false });
  const oldLiked = makeTrack("vid_old_lk1");

  const mockPage = buildMockPages([["vid_rem_lk2", "vid_old_lk1"]]);
  const ds = new TestableDataSource(store, async () => mockPage());
  setLiveCookie("cookie-lm-sync");
  ds.setAccountState("slotA", 0);

  const libKey = `${ds.getScopePrefix()}youtube-music:library:v11`;
  await store.setJson<LibrarySnapshot>(
    libKey,
    {
      account: { name: "User A" },
      albums: [],
      artists: [],
      playlists: [],
      likedSongsPlaylist: { id: "LM", title: "Liked Songs", owner: "YouTube Music", kind: "liked-songs" },
      likedSongs: [oldLiked],
      librarySongs: [],
      recentlyPlayed: [],
    },
    { category: "library" },
  );

  const refreshed = await ds.getPlaylistTrackPage(
    { id: "LM", title: "Liked Songs", owner: "YouTube Music", kind: "liked-songs" },
    undefined,
    undefined,
    { forceRefresh: true },
  );
  equal(
    refreshed.tracks.map((t: Track) => t.id).join(","),
    "vid_rem_lk2,vid_old_lk1",
    "returns remote liked tracks",
  );
  const syncedLib = await store.getJson<LibrarySnapshot>(libKey, { category: "library" });
  equal(
    syncedLib?.likedSongs.map((t) => t.id).join(","),
    "vid_rem_lk2,vid_old_lk1",
    "refreshing LM updates cached library.likedSongs on disk",
  );
}

// 15. Expired-session VLLM stub (with structure) throws AuthExpiredError instead of wiping Liked Songs.
{
  const mem = createMemoryBackend(() => 10_000_000);
  const store = new CacheStore(mem.backend, () => 10_000_000, { registerWithGlobalTrim: false });
  const keepLiked = makeTrack("vid_keep_lk1");
  let browseCalls = 0;

  const emptyFactory = buildMockPages([[]]);
  const ds = new TestableDataSource(
    store,
    async () => emptyFactory(),
    {
      actionsExecute: async () => {
        browseCalls += 1;
        return { contents: { singleColumnBrowseResultsRenderer: {} } };
      },
      isSignedInSessionRejected: async () => true,
    },
  );
  setLiveCookie("cookie-stale");
  ds.setAccountState("slotA", 0);

  const lmPlaylist: Playlist = { id: "LM", title: "Liked Songs", owner: "YouTube Music", kind: "liked-songs" };
  const lmKey = `${ds.getScopePrefix()}youtube-music:playlist-tracks:v7:LM`;
  const libKey = `${ds.getScopePrefix()}youtube-music:library:v11`;
  await store.setJson(lmKey, [keepLiked], { category: "liked-songs" });
  await store.setJson<LibrarySnapshot>(
    libKey,
    {
      account: { name: "User A" },
      albums: [],
      artists: [],
      playlists: [],
      likedSongsPlaylist: lmPlaylist,
      likedSongs: [keepLiked],
      librarySongs: [],
      recentlyPlayed: [],
    },
    { category: "library" },
  );

  let authErrorThrown = false;
  try {
    await ds.getPlaylistTrackPage(lmPlaylist, undefined, undefined, { forceRefresh: true });
  } catch (error) {
    authErrorThrown = error instanceof AuthExpiredError;
  }
  equal(authErrorThrown, true, "stale VLLM stub surfaces AuthExpiredError");
  equal(browseCalls, 1, "stale VLLM stub stops after first empty attempt without burning retries");
  const preservedLm = await store.getJson<Track[]>(lmKey, { category: "liked-songs" });
  equal(preservedLm?.length, 1, "stale VLLM stub preserves cached LM tracks");
  const preservedLib = await store.getJson<LibrarySnapshot>(libKey, { category: "library" });
  equal(preservedLib?.likedSongs.length, 1, "stale VLLM stub preserves cached library.likedSongs");
}

// 16. Concurrent ensureAccountContext() calls coalesce until slot and channel scope settle.
{
  const mem = createMemoryBackend(() => 11_000_000);
  const store = new CacheStore(mem.backend, () => 11_000_000, { registerWithGlobalTrim: false });
  let releaseAccounts!: () => void;
  const accountsGate = new Promise<void>((resolve) => {
    releaseAccounts = resolve;
  });
  let listCalls = 0;

  const prevWindow = (globalThis as { window?: unknown }).window;
  Object.assign(globalThis, {
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (command: string) => {
          if (command === "list_youtube_music_accounts") {
            listCalls += 1;
            await accountsGate;
            return [{ slotId: "slotConcurrent", name: "User", isActive: true }];
          }
          if (command === "app_settings_get") return null;
          return null;
        },
      },
    },
  });

  class AccountContextCheckDataSource extends YouTubeMusicDataSource {
    async resolveAndReadScope(): Promise<string> {
      await this.ensureAccountContext();
      return this.getActiveCacheScope();
    }
  }

  try {
    const ds = new AccountContextCheckDataSource({ store, paceContinuation: async () => {} });
    const first = ds.resolveAndReadScope();
    const second = ds.resolveAndReadScope();
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 10));
    releaseAccounts();
    const [scopeA, scopeB] = await Promise.all([first, second]);
    equal(listCalls, 1, "concurrent ensureAccountContext() shares one IPC lookup");
    check(
      scopeA.startsWith("slotConcurrent--"),
      `first caller sees resolved account scope (got ${scopeA})`,
    );
    equal(scopeB, scopeA, "second caller waits instead of reading unresolved scope");
  } finally {
    Object.assign(globalThis, { window: prevWindow });
  }
}

clearCacheInvalidationListeners();
setLiveCookie(null);
console.log("YouTubeMusicDataSource.cacheMatrix: ok");
