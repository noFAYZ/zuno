import type { CacheInvalidationEvent, CacheInvalidationScope } from "./types";

export type CacheInvalidationListener = (event: CacheInvalidationEvent) => void;

const listeners = new Set<CacheInvalidationListener>();

export function subscribeCacheInvalidation(listener: CacheInvalidationListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitCacheInvalidation(
  scope: CacheInvalidationScope,
  reason: CacheInvalidationEvent["reason"] = "mutation",
  timestampMs = Date.now(),
): void {
  const event: CacheInvalidationEvent = { scope, reason, timestampMs };
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // One subscriber error must never prevent remaining views from invalidating.
    }
  }
}

export function clearCacheInvalidationListeners(): void {
  listeners.clear();
}
