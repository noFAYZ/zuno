import type { CacheInvalidationEvent, CacheInvalidationScope } from "./types";
import { logInternalError } from "../logging";

export type CacheInvalidationListener = (event: CacheInvalidationEvent) => void;

/**
 * Renderer-local invalidation bus synchronizing Zuno's in-renderer multi-tab views
 * (`App.tsx` tabs, `Sidebar`, and page views in the `"main"` WebView). Secondary WebViews
 * (`mini-player`, `login-bar`) do not host library/cache views and bridge actions via Tauri IPC.
 */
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
    } catch (error) {
      logInternalError("cache.invalidation listener failed", error, {
        scope: scope.type,
        reason,
      });
      // One subscriber error must never prevent remaining views from invalidating.
    }
  }
}

export function clearCacheInvalidationListeners(): void {
  listeners.clear();
}
