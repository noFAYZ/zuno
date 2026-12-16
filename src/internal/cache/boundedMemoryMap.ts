export interface BoundedMemoryMapOptions<T> {
  maxEntries: number;
  maxWeight?: number;
  estimateWeight?: (value: T, key: string) => number;
  /** Smaller cap applied automatically when `trim({ aggressive: true })` / low-RAM mode runs. */
  lowMemoryMaxEntries?: number;
  lowMemoryMaxWeight?: number;
}

interface StoredEntry<T> {
  value: T;
  weight: number;
}

/**
 * Bounded LRU `Map` with optional byte/weight budgeting and prefix clearing.
 *
 * Uses `Map` insertion order so `get` and `set` refresh recency in O(1) without extra wrappers.
 */
export class BoundedMemoryMap<T> {
  private readonly map = new Map<string, StoredEntry<T>>();
  private totalWeight = 0;
  private maxEntries: number;
  private maxWeight: number;
  private readonly estimateWeight: (value: T, key: string) => number;
  private readonly defaultMaxEntries: number;
  private readonly defaultMaxWeight: number;
  private readonly lowMemoryMaxEntries: number;
  private readonly lowMemoryMaxWeight: number;

  constructor(options: BoundedMemoryMapOptions<T>) {
    this.defaultMaxEntries = Math.max(0, options.maxEntries);
    this.defaultMaxWeight = Math.max(0, options.maxWeight ?? Number.POSITIVE_INFINITY);
    this.lowMemoryMaxEntries = Math.max(
      0,
      options.lowMemoryMaxEntries ?? Math.min(this.defaultMaxEntries, Math.max(1, Math.floor(this.defaultMaxEntries / 3))),
    );
    this.lowMemoryMaxWeight = Math.max(
      0,
      options.lowMemoryMaxWeight ?? (Number.isFinite(this.defaultMaxWeight) ? Math.floor(this.defaultMaxWeight / 3) : Number.POSITIVE_INFINITY),
    );
    this.maxEntries = this.defaultMaxEntries;
    this.maxWeight = this.defaultMaxWeight;
    this.estimateWeight = options.estimateWeight ?? (() => 1);
  }

  get size(): number {
    return this.map.size;
  }

  get weight(): number {
    return this.totalWeight;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  get(key: string): T | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    const existing = this.map.get(key);
    if (existing) {
      this.totalWeight -= existing.weight;
      this.map.delete(key);
    }

    if (this.maxEntries <= 0 || this.maxWeight <= 0) {
      return;
    }

    const weight = Math.max(0, this.estimateWeight(value, key));
    if (weight > this.maxWeight) {
      return;
    }

    this.map.set(key, { value, weight });
    this.totalWeight += weight;
    this.evictToBounds(key);
  }

  delete(key: string): boolean {
    const existing = this.map.get(key);
    if (!existing) return false;
    this.totalWeight -= existing.weight;
    this.map.delete(key);
    return true;
  }

  deleteByPrefix(prefix: string): number {
    if (!prefix) return 0;
    let removed = 0;
    for (const key of [...this.map.keys()]) {
      if (key.startsWith(prefix) && this.delete(key)) {
        removed += 1;
      }
    }
    return removed;
  }

  deleteWhere(predicate: (key: string, value: T) => boolean): number {
    let removed = 0;
    for (const [key, entry] of [...this.map.entries()]) {
      if (predicate(key, entry.value) && this.delete(key)) {
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.map.clear();
    this.totalWeight = 0;
  }

  setLowMemoryMode(enabled: boolean): void {
    this.maxEntries = enabled ? this.lowMemoryMaxEntries : this.defaultMaxEntries;
    this.maxWeight = enabled ? this.lowMemoryMaxWeight : this.defaultMaxWeight;
    this.evictToBounds();
  }

  trim(aggressive = false): void {
    if (aggressive) {
      this.clear();
      return;
    }
    this.evictToBounds();
  }

  private evictToBounds(protectedKey?: string): void {
    for (const oldestKey of [...this.map.keys()]) {
      if (this.map.size <= this.maxEntries && this.totalWeight <= this.maxWeight) {
        break;
      }
      if (protectedKey !== undefined && oldestKey === protectedKey && this.map.size > 1) {
        continue;
      }
      this.delete(oldestKey);
    }
  }
}

interface RegisteredMemoryCache {
  clear: () => void;
  deleteByPrefix: (prefix: string) => number;
  setLowMemoryMode: (enabled: boolean) => void;
  trim: (aggressive?: boolean) => void;
}

const registeredCaches = new Set<RegisteredMemoryCache>();
let globalLowMemoryMode = false;

export function registerMemoryCache(cache: RegisteredMemoryCache): () => void {
  registeredCaches.add(cache);
  if (globalLowMemoryMode) {
    cache.setLowMemoryMode(true);
  }
  return () => {
    registeredCaches.delete(cache);
  };
}

export function clearAllRegisteredMemoryCaches(prefix?: string): void {
  for (const cache of registeredCaches) {
    if (prefix) cache.deleteByPrefix(prefix);
    else cache.clear();
  }
}

export function setRegisteredMemoryCachesLowMemoryMode(enabled: boolean): void {
  globalLowMemoryMode = enabled;
  for (const cache of registeredCaches) {
    cache.setLowMemoryMode(enabled);
  }
}

export function trimAllRegisteredMemoryCaches(aggressive = false): void {
  for (const cache of registeredCaches) {
    cache.trim(aggressive);
  }
}
