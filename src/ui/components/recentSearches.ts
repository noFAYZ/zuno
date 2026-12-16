import { cacheStore, subscribeCacheInvalidation } from "../../internal/cache";

export const RECENT_SEARCHES_KEY = "yt-music-dock:recent-searches";
const RECENT_SEARCHES_CLEARED_EVENT = "zuno:recent-searches-cleared";
const RECENT_SEARCHES_CHANGED_EVENT = "zuno:recent-searches-changed";
const MAX_RECENT_SEARCHES = 5;

let memoryRecentSearches: string[] = [];

function normalizeRecentList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MAX_RECENT_SEARCHES) break;
  }
  return result;
}

function dispatchRecentEvent(name: string, detail?: string[]): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  if (typeof CustomEvent === "function" && detail !== undefined) {
    window.dispatchEvent(new CustomEvent(name, { detail }));
    return;
  }
  if (typeof Event === "function") {
    window.dispatchEvent(new Event(name));
  }
}

export function clearRecentSearches(): void {
  memoryRecentSearches = [];
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(RECENT_SEARCHES_KEY);
  } catch {
    // Ignore storage quota/privacy mode failures.
  }
  dispatchRecentEvent(RECENT_SEARCHES_CLEARED_EVENT);
  dispatchRecentEvent(RECENT_SEARCHES_CHANGED_EVENT, []);
}

export function loadRecentSearches(): string[] {
  if (cacheStore.isCategoryDisabled("search")) {
    memoryRecentSearches = [];
    return [];
  }
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (raw === null) {
      return [...memoryRecentSearches];
    }
    const parsed = normalizeRecentList(JSON.parse(raw));
    memoryRecentSearches = parsed;
    return parsed;
  } catch {
    return [...memoryRecentSearches];
  }
}

export function rememberRecentSearch(value: string): string[] {
  if (cacheStore.isCategoryDisabled("search")) {
    clearRecentSearches();
    return [];
  }
  const normalized = value.trim();
  if (!normalized) return loadRecentSearches();

  const current = loadRecentSearches();
  const next = [normalized, ...current.filter((item) => item !== normalized)].slice(
    0,
    MAX_RECENT_SEARCHES,
  );
  memoryRecentSearches = next;
  try {
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota/privacy mode failures; session subscribers still stay in sync.
  }
  dispatchRecentEvent(RECENT_SEARCHES_CHANGED_EVENT, next);
  return next;
}

export function removeRecentSearch(value: string): string[] {
  if (cacheStore.isCategoryDisabled("search")) {
    clearRecentSearches();
    return [];
  }
  const current = loadRecentSearches();
  const next = current.filter((item) => item !== value);
  memoryRecentSearches = next;
  try {
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota/privacy mode failures.
  }
  dispatchRecentEvent(RECENT_SEARCHES_CHANGED_EVENT, next);
  return next;
}

export function subscribeRecentSearches(onUpdate: (items: string[]) => void): () => void {
  const handleCleared = () => {
    memoryRecentSearches = [];
    onUpdate([]);
  };

  const handleChanged = (event: Event) => {
    if (cacheStore.isCategoryDisabled("search")) {
      memoryRecentSearches = [];
      onUpdate([]);
      return;
    }
    const detail = (event as CustomEvent<unknown>).detail;
    if (Array.isArray(detail)) {
      const normalized = normalizeRecentList(detail);
      memoryRecentSearches = normalized;
      onUpdate(normalized);
      return;
    }
    onUpdate(loadRecentSearches());
  };

  const handleStorage = (event: StorageEvent) => {
    if (
      event.key !== null
      && event.key !== RECENT_SEARCHES_KEY
      && event.key !== "cache-settings-v1"
    ) {
      return;
    }
    if (cacheStore.isCategoryDisabled("search")) {
      memoryRecentSearches = [];
      onUpdate([]);
      return;
    }
    onUpdate(loadRecentSearches());
  };

  const unsubInvalidation = subscribeCacheInvalidation((event) => {
    if (
      (event.reason === "privacy" || event.reason === "clear")
      && (event.scope.type === "all"
        || (event.scope.type === "category" && event.scope.category === "search"))
    ) {
      memoryRecentSearches = [];
      onUpdate([]);
    }
  });

  const canListen =
    typeof window !== "undefined"
    && typeof window.addEventListener === "function"
    && typeof window.removeEventListener === "function";

  if (canListen) {
    window.addEventListener(RECENT_SEARCHES_CLEARED_EVENT, handleCleared);
    window.addEventListener(RECENT_SEARCHES_CHANGED_EVENT, handleChanged);
    window.addEventListener("storage", handleStorage);
  }

  return () => {
    unsubInvalidation();
    if (canListen) {
      window.removeEventListener(RECENT_SEARCHES_CLEARED_EVENT, handleCleared);
      window.removeEventListener(RECENT_SEARCHES_CHANGED_EVENT, handleChanged);
      window.removeEventListener("storage", handleStorage);
    }
  };
}
