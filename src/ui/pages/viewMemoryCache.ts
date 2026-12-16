import type { ArtistPage, Track } from "../../datasource/types";
import {
  BoundedMemoryMap,
  getActiveCacheScope,
  registerMemoryCache,
  subscribeCacheInvalidation,
} from "../../internal/cache";

export const ARTIST_PAGE_MAX_ENTRIES = 20;
export const ARTIST_PAGE_LOW_MEMORY_ENTRIES = 5;

export const SUGGESTION_MAX_ENTRIES = 20;
export const SUGGESTION_LOW_MEMORY_ENTRIES = 8;

export const PLAYLIST_RESUME_MAX_ENTRIES = 6;
export const PLAYLIST_RESUME_LOW_MEMORY_ENTRIES = 2;
export const PLAYLIST_RESUME_MAX_BYTES = 4 * 1024 * 1024;
export const PLAYLIST_RESUME_LOW_MEMORY_BYTES = 1 * 1024 * 1024;

export interface PlaylistResumeEntry {
  tracks: Track[];
  hasMore: boolean;
  nextPageKey?: string;
}

export function estimatePlaylistResumeBytes(entry: PlaylistResumeEntry): number {
  let bytes = (entry.nextPageKey?.length ?? 0) * 2 + 64;
  for (const track of entry.tracks) {
    bytes += 256
      + track.id.length * 2
      + track.title.length * 2
      + track.artist.length * 2
      + (track.album?.length ?? 0) * 2
      + (track.artworkUrl?.length ?? 0) * 2
      + (track.playlistItemId?.length ?? 0) * 2;
  }
  return bytes;
}

export function normalizePlaylistScopeId(playlistId: string): string {
  return playlistId.replace(/^VL/, "");
}

/** Encodes `scope` and an entity id unambiguously so scopes with `:` or IDs never collide. */
function makeScopedEntityKey(id: string, scope = getActiveCacheScope()): string {
  return `${encodeURIComponent(scope)}::${encodeURIComponent(id)}`;
}

function parseScopedEntityKey(
  key: string,
): { scope: string; id: string } | null {
  const separator = key.indexOf("::");
  if (separator <= 0) return null;
  try {
    return {
      scope: decodeURIComponent(key.slice(0, separator)),
      id: decodeURIComponent(key.slice(separator + 2)),
    };
  } catch {
    return null;
  }
}

export function makeScopedArtistKey(artistId: string, scope = getActiveCacheScope()): string {
  return makeScopedEntityKey(artistId, scope);
}

export function parseScopedArtistKey(
  key: string,
): { scope: string; artistId: string } | null {
  const parsed = parseScopedEntityKey(key);
  return parsed ? { scope: parsed.scope, artistId: parsed.id } : null;
}

export function makeScopedPlaylistKey(playlistId: string, scope = getActiveCacheScope()): string {
  return makeScopedEntityKey(normalizePlaylistScopeId(playlistId), scope);
}

export function makeSuggestionCacheKey(
  accountScope: string,
  tabId: string,
  recentTrackIds: readonly string[],
  libraryStatus: string,
): string {
  const encodedScope = encodeURIComponent(accountScope);
  if (recentTrackIds.length > 0) {
    return `${encodedScope}::${tabId}:recent:${recentTrackIds.join(":")}`;
  }
  return `${encodedScope}::${tabId}:${libraryStatus}:empty`;
}

export function canCommitScopedResult(requestScope: string, currentScope = getActiveCacheScope()): boolean {
  return currentScope === requestScope;
}

export function canCommitSuggestionLoad(
  requestId: number,
  currentRequestId: number,
  requestScope: string,
  currentScope = getActiveCacheScope(),
  expectedEpoch?: number,
  currentEpoch?: number,
): boolean {
  if (expectedEpoch !== undefined && currentEpoch !== undefined && expectedEpoch !== currentEpoch) {
    return false;
  }
  return requestId === currentRequestId && canCommitScopedResult(requestScope, currentScope);
}

export function createArtistPageMemoryStore() {
  const map = new BoundedMemoryMap<ArtistPage>({
    maxEntries: ARTIST_PAGE_MAX_ENTRIES,
    lowMemoryMaxEntries: ARTIST_PAGE_LOW_MEMORY_ENTRIES,
  });
  registerMemoryCache(map);

  const unsubscribe = subscribeCacheInvalidation((event) => {
    if (
      event.scope.type === "all"
      || event.scope.type === "account"
      || (event.scope.type === "category" && event.scope.category === "artist")
    ) {
      map.clear();
      return;
    }
    if (event.scope.type === "artist") {
      const targetArtistId = event.scope.artistId;
      map.deleteWhere((key) => parseScopedArtistKey(key)?.artistId === targetArtistId);
    }
  });

  return {
    map,
    get(artistId: string, scope = getActiveCacheScope()): ArtistPage | null {
      return map.get(makeScopedArtistKey(artistId, scope)) ?? null;
    },
    has(artistId: string, scope = getActiveCacheScope()): boolean {
      return map.has(makeScopedArtistKey(artistId, scope));
    },
    setIfScopeCurrent(artistId: string, requestScope: string, page: ArtistPage): boolean {
      if (!canCommitScopedResult(requestScope)) return false;
      map.set(makeScopedArtistKey(artistId, requestScope), page);
      return true;
    },
    clear(): void {
      map.clear();
    },
    dispose(): void {
      unsubscribe();
    },
  };
}

export function createSuggestionMemoryStore() {
  const cache = new BoundedMemoryMap<Track[]>({
    maxEntries: SUGGESTION_MAX_ENTRIES,
    lowMemoryMaxEntries: SUGGESTION_LOW_MEMORY_ENTRIES,
  });
  const loads = new Map<string, Promise<Track[]>>();
  let invalidationEpoch = 0;

  const clearAll = () => {
    invalidationEpoch += 1;
    cache.clear();
    loads.clear();
  };

  const unregister = registerMemoryCache({
    clear: clearAll,
    deleteByPrefix: (prefix) => {
      invalidationEpoch += 1;
      for (const key of [...loads.keys()]) {
        if (key.startsWith(prefix)) loads.delete(key);
      }
      return cache.deleteByPrefix(prefix);
    },
    setLowMemoryMode: (enabled) => cache.setLowMemoryMode(enabled),
    trim: (aggressive) => cache.trim(aggressive),
  });

  const unsubscribe = subscribeCacheInvalidation((event) => {
    if (
      event.scope.type === "all"
      || event.scope.type === "account"
      || (event.scope.type === "category" && event.scope.category === "recommendations")
    ) {
      clearAll();
    }
  });

  return {
    cache,
    loads,
    getEpoch(): number {
      return invalidationEpoch;
    },
    get(key: string): Track[] | undefined {
      return cache.get(key);
    },
    has(key: string): boolean {
      return cache.has(key);
    },
    setIfScopeCurrent(
      key: string,
      requestScope: string,
      tracks: Track[],
      online: boolean,
      expectedEpoch?: number,
    ): boolean {
      if (expectedEpoch !== undefined && expectedEpoch !== invalidationEpoch) return false;
      if (!online || !canCommitScopedResult(requestScope)) return false;
      cache.set(key, tracks);
      return true;
    },
    clear(): void {
      clearAll();
    },
    dispose(): void {
      unsubscribe();
      unregister();
    },
  };
}

export function createPlaylistResumeMemoryStore() {
  const map = new BoundedMemoryMap<PlaylistResumeEntry>({
    maxEntries: PLAYLIST_RESUME_MAX_ENTRIES,
    maxWeight: PLAYLIST_RESUME_MAX_BYTES,
    lowMemoryMaxEntries: PLAYLIST_RESUME_LOW_MEMORY_ENTRIES,
    lowMemoryMaxWeight: PLAYLIST_RESUME_LOW_MEMORY_BYTES,
    estimateWeight: (entry) => estimatePlaylistResumeBytes(entry),
  });
  registerMemoryCache(map);

  const unsubscribe = subscribeCacheInvalidation((event) => {
    if (event.scope.type === "all" || event.scope.type === "account") {
      map.clear();
      return;
    }
    if (event.scope.type === "liked-songs") {
      map.deleteWhere((key) => parseScopedEntityKey(key)?.id === "LM");
      return;
    }
    if (event.scope.type === "playlist") {
      const targetId = normalizePlaylistScopeId(event.scope.playlistId);
      map.deleteWhere((key) => parseScopedEntityKey(key)?.id === targetId);
      return;
    }
    if (event.scope.type === "category") {
      if (event.scope.category === "playlist") {
        map.deleteWhere((key) => parseScopedEntityKey(key)?.id !== "LM");
      } else if (event.scope.category === "liked-songs") {
        map.deleteWhere((key) => parseScopedEntityKey(key)?.id === "LM");
      }
    }
  });

  return {
    map,
    get(playlistId: string, scope = getActiveCacheScope()): PlaylistResumeEntry | null {
      return map.get(makeScopedPlaylistKey(playlistId, scope)) ?? null;
    },
    has(playlistId: string, scope = getActiveCacheScope()): boolean {
      return map.has(makeScopedPlaylistKey(playlistId, scope));
    },
    setIfScopeCurrent(
      playlistId: string,
      requestScope: string,
      entry: PlaylistResumeEntry,
    ): boolean {
      if (
        !canCommitScopedResult(requestScope)
        || !entry.hasMore
        || !entry.nextPageKey
        || entry.tracks.length === 0
      ) {
        return false;
      }
      const key = makeScopedPlaylistKey(playlistId, requestScope);
      map.set(key, {
        tracks: entry.tracks,
        hasMore: entry.hasMore,
        nextPageKey: entry.nextPageKey,
      });
      return map.has(key);
    },
    delete(playlistId: string, scope = getActiveCacheScope()): boolean {
      return map.delete(makeScopedPlaylistKey(playlistId, scope));
    },
    clear(): void {
      map.clear();
    },
    dispose(): void {
      unsubscribe();
    },
  };
}

export const artistPageMemoryStore = createArtistPageMemoryStore();
export const suggestionMemoryStore = createSuggestionMemoryStore();
export const playlistResumeMemoryStore = createPlaylistResumeMemoryStore();
