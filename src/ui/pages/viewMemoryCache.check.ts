/**
 * Self-check for ArtistView and HomePage bounded memory caches, exact key parsing,
 * reactive scope notifications, low-memory caps, and in-flight account-switch race guards.
 */
export {};

import type { ArtistPage, Track } from "../../datasource/types";
import {
  clearAllRegisteredMemoryCaches,
  emitCacheInvalidation,
  setActiveCacheScope,
  setCacheLowMemoryMode,
  subscribeActiveCacheScope,
} from "../../internal/cache";
import {
  ARTIST_PAGE_LOW_MEMORY_ENTRIES,
  ARTIST_PAGE_MAX_ENTRIES,
  PLAYLIST_RESUME_LOW_MEMORY_BYTES,
  PLAYLIST_RESUME_LOW_MEMORY_ENTRIES,
  PLAYLIST_RESUME_MAX_BYTES,
  PLAYLIST_RESUME_MAX_ENTRIES,
  SUGGESTION_LOW_MEMORY_ENTRIES,
  SUGGESTION_MAX_ENTRIES,
  canCommitSuggestionLoad,
  canCommitScopedResult,
  createArtistPageMemoryStore,
  createPlaylistResumeMemoryStore,
  createSuggestionMemoryStore,
  estimatePlaylistResumeBytes,
  makeScopedArtistKey,
  makeSuggestionCacheKey,
  parseScopedArtistKey,
} from "./viewMemoryCache";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

const makeArtistPage = (id: string, name: string): ArtistPage => ({
  artist: { id, name },
  subscribed: false,
  popularSongs: [],
  allSongs: [],
  releases: [],
  playlists: [],
});

const makeTrack = (id: string): Track => ({
  id,
  source: "youtube",
  title: id,
  artist: "Artist",
});

// --- 1. Reactive scope subscriptions -------------------------------------------------------

let scopeChanges = 0;
const unsubScope = subscribeActiveCacheScope(() => {
  scopeChanges += 1;
});
setActiveCacheScope("guest");
equal(scopeChanges, 0, "setting same scope does not fire listeners");
setActiveCacheScope("slot1--aaa");
equal(scopeChanges, 1, "changing scope fires reactive listeners");
setActiveCacheScope("slot1--aaa");
equal(scopeChanges, 1, "redundant scope update does not re-fire");
unsubScope();

// --- 2. Exact artist key encoding & invalidation (no false-positive suffix matches) --------

const artistStore = createArtistPageMemoryStore();
setActiveCacheScope("slot1--UCtarget");
const scopeWithColonKey = makeScopedArtistKey("UCother", "slot:with:colon::UCtarget");
const parsed = parseScopedArtistKey(scopeWithColonKey);
equal(parsed?.scope, "slot:with:colon::UCtarget", "parses scope with colons intact");
equal(parsed?.artistId, "UCother", "parses artistId intact");

artistStore.setIfScopeCurrent("UCother", "slot1--UCtarget", makeArtistPage("UCother", "Other"));
artistStore.setIfScopeCurrent("UCtarget", "slot1--UCtarget", makeArtistPage("UCtarget", "Target"));

emitCacheInvalidation({ type: "artist", artistId: "UCtarget" }, "mutation");
equal(
  artistStore.has("UCtarget", "slot1--UCtarget"),
  false,
  "matching artistId entry invalidated",
);
equal(
  artistStore.has("UCother", "slot1--UCtarget"),
  true,
  "unrelated artist whose scope contains target ID is NOT invalidated",
);

// --- 3. Simultaneous account-switch, low-memory mode, and in-flight artist load ------------

setCacheLowMemoryMode(false);
artistStore.clear();
setActiveCacheScope("acct-a");

const artistRequestScope = "acct-a";
let resolveInFlightArtist!: (page: ArtistPage) => void;
const inFlightArtist = new Promise<ArtistPage>((resolve) => {
  resolveInFlightArtist = resolve;
});

// While Artist A is in flight, toggle low-memory mode and switch accounts to acct-b.
setCacheLowMemoryMode(true);
setActiveCacheScope("acct-b");
emitCacheInvalidation({ type: "account", accountId: "acct-b" }, "account-switch");

resolveInFlightArtist(makeArtistPage("UC1", "Old Account Artist"));
const resolvedArtist = await inFlightArtist;

equal(
  canCommitScopedResult(artistRequestScope),
  false,
  "stale artist load cannot commit UI state after account switch",
);
equal(
  artistStore.setIfScopeCurrent("UC1", artistRequestScope, resolvedArtist),
  false,
  "stale artist load cannot write to memory cache after account switch",
);
equal(artistStore.has("UC1", "acct-a"), false, "acct-a artist cache stays empty");

// Low-memory cap holds at 5 entries, then expands back to 20 when disabled.
for (let i = 0; i < ARTIST_PAGE_LOW_MEMORY_ENTRIES + 3; i += 1) {
  artistStore.setIfScopeCurrent(`UC-low-${i}`, "acct-b", makeArtistPage(`UC-low-${i}`, `A${i}`));
}
equal(
  artistStore.map.size,
  ARTIST_PAGE_LOW_MEMORY_ENTRIES,
  "artist store enforces low-memory cap (5)",
);

setCacheLowMemoryMode(false);
artistStore.clear();
for (let i = 0; i < ARTIST_PAGE_MAX_ENTRIES + 3; i += 1) {
  artistStore.setIfScopeCurrent(`UC-hi-${i}`, "acct-b", makeArtistPage(`UC-hi-${i}`, `A${i}`));
}
equal(
  artistStore.map.size,
  ARTIST_PAGE_MAX_ENTRIES,
  "artist store enforces default cap (20)",
);

// --- 4. Simultaneous account-switch, low-memory mode, and in-flight Home suggestions -------

const suggestionStore = createSuggestionMemoryStore();
setCacheLowMemoryMode(false);
setActiveCacheScope("acct-1");

const oldHomeScope = "acct-1";
const oldHomeKey = makeSuggestionCacheKey(oldHomeScope, "tab-1", ["t1", "t2"], "ready");
let resolveHomeLoad!: (tracks: Track[]) => void;
const homeLoad = new Promise<Track[]>((resolve) => {
  resolveHomeLoad = resolve;
});
suggestionStore.loads.set(oldHomeKey, homeLoad);

// Simultaneously shrink to low-memory mode and switch to acct-2 before loadId changes.
setCacheLowMemoryMode(true);
setActiveCacheScope("acct-2");
emitCacheInvalidation({ type: "account", accountId: "acct-2" }, "account-switch");

equal(suggestionStore.loads.size, 0, "account switch clears pending suggestionLoads map");
const accountInvalidationEpoch = suggestionStore.getEpoch();
suggestionStore.loads.set(oldHomeKey, homeLoad);
emitCacheInvalidation({ type: "category", category: "recommendations" }, "clear");
equal(
  suggestionStore.getEpoch(),
  accountInvalidationEpoch + 1,
  "recommendation invalidation advances the suggestion epoch",
);
equal(suggestionStore.loads.size, 0, "recommendation invalidation clears pending loads");

resolveHomeLoad([makeTrack("old-rec-1")]);
const oldTracks = await homeLoad;
equal(
  canCommitScopedResult(oldHomeScope),
  false,
  "Home UI guard rejects stale-scope setSuggestions even if loadId has not bumped yet",
);
equal(
  canCommitSuggestionLoad(1, 2, "acct-2"),
  false,
  "Home UI and memory guards reject a stale load id before committing",
);
const preClearEpoch = suggestionStore.getEpoch();
const preClearKey = makeSuggestionCacheKey("acct-2", "tab-clear", ["t9"], "ready");
suggestionStore.clear();
equal(
  canCommitSuggestionLoad(1, 1, "acct-2", "acct-2", preClearEpoch, suggestionStore.getEpoch()),
  false,
  "Home UI guard rejects stale epoch even before React bumps loadIdRef",
);
equal(
  suggestionStore.setIfScopeCurrent(preClearKey, "acct-2", oldTracks, true, preClearEpoch),
  false,
  "Home memory cache rejects stale-epoch write after clear before loadIdRef bumps",
);
equal(suggestionStore.has(preClearKey), false, "cleared memory cache is not refilled by stale epoch");
const beforeRegisteredClearEpoch = suggestionStore.getEpoch();
clearAllRegisteredMemoryCaches();
equal(
  suggestionStore.getEpoch(),
  beforeRegisteredClearEpoch + 1,
  "clearing registered memory caches advances the suggestion epoch",
);
equal(
  suggestionStore.setIfScopeCurrent(preClearKey, "acct-2", oldTracks, true, beforeRegisteredClearEpoch),
  false,
  "Home memory cache rejects stale writes after a registered-cache clear",
);
equal(
  suggestionStore.setIfScopeCurrent(oldHomeKey, oldHomeScope, oldTracks, true),
  false,
  "Home memory cache rejects stale-scope write",
);
equal(suggestionStore.has(oldHomeKey), false, "old account suggestions are not stored");

// Low-memory cap holds at 8 entries, then restores to 20 when disabled.
for (let i = 0; i < SUGGESTION_LOW_MEMORY_ENTRIES + 4; i += 1) {
  const k = makeSuggestionCacheKey("acct-2", `tab-${i}`, [`seed-${i}`], "ready");
  suggestionStore.setIfScopeCurrent(k, "acct-2", [makeTrack(`s-${i}`)], true);
}
equal(
  suggestionStore.cache.size,
  SUGGESTION_LOW_MEMORY_ENTRIES,
  "suggestion store enforces low-memory cap (8)",
);

setCacheLowMemoryMode(false);
suggestionStore.clear();
for (let i = 0; i < SUGGESTION_MAX_ENTRIES + 4; i += 1) {
  const k = makeSuggestionCacheKey("acct-2", `tab-${i}`, [`seed-${i}`], "ready");
  suggestionStore.setIfScopeCurrent(k, "acct-2", [makeTrack(`s-${i}`)], true);
}
equal(
  suggestionStore.cache.size,
  SUGGESTION_MAX_ENTRIES,
  "suggestion store enforces default cap (20)",
);

// --- 5. Bounded (accountScope, playlistId) resume buffer across tabs -----------------------

const resumeStore = createPlaylistResumeMemoryStore();
setCacheLowMemoryMode(false);
setActiveCacheScope("acct-a");

equal(
  resumeStore.setIfScopeCurrent("PL1", "acct-a", {
    tracks: [makeTrack("t1")],
    hasMore: false,
    nextPageKey: "PL1:1",
  }),
  false,
  "resume buffer skips complete playlists (hasMore=false)",
);

equal(
  resumeStore.setIfScopeCurrent("VLPL1", "acct-a", {
    tracks: [makeTrack("t1"), makeTrack("t2")],
    hasMore: true,
    nextPageKey: "PL1:1",
  }),
  true,
  "resume buffer accepts mid-pagination playlist slice",
);
equal(
  resumeStore.get("PL1", "acct-a")?.tracks.length,
  2,
  "VL-prefixed and bare playlist IDs share the same scoped resume slot",
);
equal(
  resumeStore.get("PL1", "acct-b"),
  null,
  "resume buffer isolates playlists by accountScope",
);

resumeStore.setIfScopeCurrent("LM", "acct-a", {
  tracks: [makeTrack("liked-1")],
  hasMore: true,
  nextPageKey: "LM:1",
});

// Playlist invalidation removes only that playlist, leaving LM intact.
emitCacheInvalidation({ type: "playlist", playlistId: "PL1" }, "mutation");
equal(resumeStore.has("PL1", "acct-a"), false, "playlist invalidation clears matching resume buffer");
equal(resumeStore.has("LM", "acct-a"), true, "playlist invalidation preserves unrelated LM buffer");

// Liked-songs invalidation removes LM only.
emitCacheInvalidation({ type: "liked-songs" }, "mutation");
equal(resumeStore.has("LM", "acct-a"), false, "liked-songs invalidation clears LM resume buffer");

// Stale-scope guard prevents writing after account switch, and account switch clears entries.
resumeStore.setIfScopeCurrent("PL2", "acct-a", {
  tracks: [makeTrack("t3")],
  hasMore: true,
  nextPageKey: "PL2:1",
});
setActiveCacheScope("acct-b");
emitCacheInvalidation({ type: "account", accountId: "acct-b" }, "account-switch");
equal(resumeStore.has("PL2", "acct-a"), false, "account switch clears resume buffer");
equal(
  resumeStore.setIfScopeCurrent("PL2", "acct-a", {
    tracks: [makeTrack("t3")],
    hasMore: true,
    nextPageKey: "PL2:1",
  }),
  false,
  "resume buffer rejects stale-scope write after account switch",
);

// Enforces default (6) and low-memory (2) caps.
for (let i = 0; i < PLAYLIST_RESUME_MAX_ENTRIES + 3; i += 1) {
  resumeStore.setIfScopeCurrent(`PL-${i}`, "acct-b", {
    tracks: [makeTrack(`t-${i}`)],
    hasMore: true,
    nextPageKey: `PL-${i}:1`,
  });
}
equal(
  resumeStore.map.size,
  PLAYLIST_RESUME_MAX_ENTRIES,
  "resume buffer enforces default cap (6)",
);
setCacheLowMemoryMode(true);
equal(
  resumeStore.map.size,
  PLAYLIST_RESUME_LOW_MEMORY_ENTRIES,
  "resume buffer shrinks to low-memory cap (2)",
);

// Byte-weight budget rejects oversized entries and evicts oldest entries to stay within limit.
setCacheLowMemoryMode(false);
resumeStore.clear();
const heavyTrack = (id: string): Track => ({
  id,
  source: "youtube",
  title: "T".repeat(1_000),
  artist: "A".repeat(1_000),
  album: "L".repeat(1_000),
});
const makeHeavySlice = (prefix: string, count: number): Track[] =>
  Array.from({ length: count }, (_, idx) => heavyTrack(`${prefix}-${idx}`));

// Each heavy track is ~6.3 KB, so 240 tracks is ~1.5 MB: 3 entries (~4.5 MB > 4 MB) evicts oldest.
const slice1 = makeHeavySlice("h1", 240);
const slice2 = makeHeavySlice("h2", 240);
const slice3 = makeHeavySlice("h3", 240);
const expectedSliceBytes = estimatePlaylistResumeBytes({
  tracks: slice1,
  hasMore: true,
  nextPageKey: "PL:1",
});
check(expectedSliceBytes > 1_000_000 && expectedSliceBytes < PLAYLIST_RESUME_MAX_BYTES, "heavy slice fits individually");

equal(
  resumeStore.setIfScopeCurrent("PL-H1", "acct-b", { tracks: slice1, hasMore: true, nextPageKey: "PL-H1:1" }),
  true,
  "first heavy slice accepted",
);
equal(
  resumeStore.setIfScopeCurrent("PL-H2", "acct-b", { tracks: slice2, hasMore: true, nextPageKey: "PL-H2:1" }),
  true,
  "second heavy slice accepted",
);
equal(
  resumeStore.setIfScopeCurrent("PL-H3", "acct-b", { tracks: slice3, hasMore: true, nextPageKey: "PL-H3:1" }),
  true,
  "third heavy slice accepted and evicts oldest by byte budget",
);
check(
  resumeStore.map.weight <= PLAYLIST_RESUME_MAX_BYTES,
  "resume buffer weight stays within PLAYLIST_RESUME_MAX_BYTES",
);
equal(resumeStore.has("PL-H1", "acct-b"), false, "oldest heavy slice evicted by byte budget");

// Oversized single entry exceeding PLAYLIST_RESUME_MAX_BYTES is rejected outright.
const oversizedSlice = makeHeavySlice("huge", 750);
equal(
  resumeStore.setIfScopeCurrent("PL-HUGE", "acct-b", {
    tracks: oversizedSlice,
    hasMore: true,
    nextPageKey: "PL-HUGE:1",
  }),
  false,
  "oversized playlist slice exceeding byte budget is rejected",
);
equal(resumeStore.has("PL-HUGE", "acct-b"), false, "oversized playlist slice is not stored");

// Low-memory mode enforces PLAYLIST_RESUME_LOW_MEMORY_BYTES (1 MB).
setCacheLowMemoryMode(true);
check(
  resumeStore.map.weight <= PLAYLIST_RESUME_LOW_MEMORY_BYTES,
  "low-memory mode evicts heavy slices down to PLAYLIST_RESUME_LOW_MEMORY_BYTES",
);
resumeStore.dispose();

// Clean up shared global state.
artistStore.dispose();
suggestionStore.dispose();
setCacheLowMemoryMode(false);
setActiveCacheScope("guest");

console.log("viewMemoryCache: ok");
