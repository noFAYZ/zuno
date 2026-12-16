/**
 * Self-check for SearchOverlay recent-search privacy and multi-instance synchronization.
 */
export {};

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

const storage = new Map<string, string>();
const listeners = new Map<string, Set<(event: unknown) => void>>();

class MockCustomEvent {
  type: string;
  detail: unknown;
  constructor(type: string, init?: { detail?: unknown }) {
    this.type = type;
    this.detail = init?.detail;
  }
}

class MockEvent {
  type: string;
  constructor(type: string) {
    this.type = type;
  }
}

const dispatchEvent = (event: { type: string }) => {
  const set = listeners.get(event.type);
  if (!set) return true;
  for (const listener of [...set]) {
    listener(event);
  }
  return true;
};

Object.assign(globalThis, {
  Event: MockEvent,
  CustomEvent: MockCustomEvent,
  window: {
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent,
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === "cache_set_disabled_categories") {
          if (args.categories && (args as { categories: string[] }).categories.includes("__fail__")) {
            throw new Error("Simulated backend error");
          }
          return {
            maxBytes: 512 * 1024 * 1024,
            usedBytes: 0,
            entryCount: 0,
            writable: true,
            writeError: null,
          };
        }
        return undefined;
      },
    },
  },
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  },
});

const { cacheStore } = await import("../../internal/cache.ts");
const {
  RECENT_SEARCHES_KEY,
  clearRecentSearches,
  loadRecentSearches,
  rememberRecentSearch,
  removeRecentSearch,
  subscribeRecentSearches,
} = await import("./recentSearches.ts");

// 1. Two SearchOverlay subscribers stay synchronized when one writes or deletes.
let instanceA = loadRecentSearches();
let instanceB = loadRecentSearches();
const unsubA = subscribeRecentSearches((items) => {
  instanceA = items;
});
const unsubB = subscribeRecentSearches((items) => {
  instanceB = items;
});

rememberRecentSearch("yoasobi");
check(JSON.stringify(instanceA) === '["yoasobi"]', "instance A receives remembered query");
check(JSON.stringify(instanceB) === '["yoasobi"]', "instance B receives remembered query");

rememberRecentSearch("ado");
removeRecentSearch("yoasobi");
check(JSON.stringify(instanceA) === '["ado"]', "instance A receives removal");
check(JSON.stringify(instanceB) === '["ado"]', "instance B receives removal");

// 2. Disabling search caching clears every subscribed SearchOverlay instance and ignores stale storage.
await cacheStore.setDisabledCategories(["search"]);
check(instanceA.length === 0 && instanceB.length === 0, "privacy invalidation clears all instances");
storage.set(RECENT_SEARCHES_KEY, JSON.stringify(["leaked-query"]));
check(
  loadRecentSearches().length === 0,
  "loadRecentSearches ignores leftover storage when search caching is disabled",
);
rememberRecentSearch("private-query");
check(
  !storage.has(RECENT_SEARCHES_KEY),
  "rememberRecentSearch does not persist when search caching is disabled",
);
check(instanceA.length === 0 && instanceB.length === 0, "all instances remain empty under privacy mode");

// 3. Cross-window storage clear also clears instances when search caching is re-enabled.
await cacheStore.setDisabledCategories([]);
// Verify failed backend persistence rolls back disabledCategories cleanly.
const win = (globalThis as unknown as {
  window: { __TAURI_INTERNALS__: { invoke: (c: string, a?: Record<string, unknown>) => Promise<unknown> } };
}).window;
const origInvoke = win.__TAURI_INTERNALS__.invoke;
win.__TAURI_INTERNALS__.invoke = async () => {
  throw new Error("disk locked");
};
let rejected = false;
try {
  await cacheStore.setDisabledCategories(["search"]);
} catch {
  rejected = true;
}
check(rejected && !cacheStore.isCategoryDisabled("search"), "rolls back disabled category on IPC failure");
win.__TAURI_INTERNALS__.invoke = origInvoke;

rememberRecentSearch("re-enabled-query");
check(instanceA.length === 1 && instanceB.length === 1, "resumes remembering after re-enabling");
storage.delete(RECENT_SEARCHES_KEY);
dispatchEvent(new MockCustomEvent("storage", {}) as unknown as { type: string });
clearRecentSearches();
check(instanceA.length === 0 && instanceB.length === 0, "clearRecentSearches clears all instances");

// 4. Privacy-mode throwing Storage APIs do not crash recent searches.
(globalThis as Record<string, unknown>).localStorage = {
  getItem: () => {
    throw new Error("SecurityError: storage denied");
  },
  setItem: () => {
    throw new Error("QuotaExceededError: storage denied");
  },
  removeItem: () => {
    throw new Error("SecurityError: storage denied");
  },
};

rememberRecentSearch("fallback-safe");
check(
  JSON.stringify(instanceA) === '["fallback-safe"]'
    && JSON.stringify(instanceB) === '["fallback-safe"]',
  "storage errors in privacy mode keep overlays working without throwing",
);
clearRecentSearches();
check(instanceA.length === 0 && instanceB.length === 0, "clearRecentSearches handles throwing storage");

unsubA();
unsubB();
console.log("recentSearches: ok");
