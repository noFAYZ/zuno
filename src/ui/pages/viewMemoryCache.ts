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

/** Encodes `scope` and `artistId` unambiguously so scopes with `:` or IDs never collide. */
export function makeScopedArtistKey(artistId: string, scope = getActiveCacheScope()): string {
  return `${encodeURIComponent(scope)}::${encodeURIComponent(artistId)}`;
}

export function parseScopedArtistKey(
  key: string,
): { scope: string; artistId: string } | null {
  const separator = key.indexOf("::");
  if (separator <= 0) return null;
  try {
    return {
      scope: decodeURIComponent(key.slice(0, separator)),
      artistId: decodeURIComponent(key.slice(separator + 2)),
    };
  } catch {
    return null;
  }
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
  registerMemoryCache(cache);
  const loads = new Map<string, Promise<Track[]>>();

  const unsubscribe = subscribeCacheInvalidation((event) => {
    if (event.scope.type === "all" || event.scope.type === "account") {
      cache.clear();
      loads.clear();
      return;
    }
    if (event.scope.type === "category" && event.scope.category === "recommendations") {
      cache.clear();
    }
  });

  return {
    cache,
    loads,
    get(key: string): Track[] | undefined {
      return cache.get(key);
    },
    has(key: string): boolean {
      return cache.has(key);
    },
    setIfScopeCurrent(key: string, requestScope: string, tracks: Track[], online: boolean): boolean {
      if (!online || !canCommitScopedResult(requestScope)) return false;
      cache.set(key, tracks);
      return true;
    },
    clear(): void {
      cache.clear();
      loads.clear();
    },
    dispose(): void {
      unsubscribe();
    },
  };
}

export const artistPageMemoryStore = createArtistPageMemoryStore();
export const suggestionMemoryStore = createSuggestionMemoryStore();
