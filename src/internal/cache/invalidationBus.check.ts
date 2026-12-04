export {};

import {
  clearCacheInvalidationListeners,
  emitCacheInvalidation,
  subscribeCacheInvalidation,
} from "./invalidationBus";
import type { CacheInvalidationEvent } from "./types";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

clearCacheInvalidationListeners();

const received: CacheInvalidationEvent[] = [];
const unsubA = subscribeCacheInvalidation(() => {
  throw new Error("subscriber error must be isolated");
});
const unsubB = subscribeCacheInvalidation((event) => {
  received.push(event);
});

emitCacheInvalidation({ type: "playlist", playlistId: "PL1" }, "mutation", 1234);
equal(received.length, 1, "subscriber B still received event despite subscriber A throwing");
equal(
  JSON.stringify(received[0]),
  JSON.stringify({
    scope: { type: "playlist", playlistId: "PL1" },
    reason: "mutation",
    timestampMs: 1234,
  }),
  "event payload matches",
);

unsubA();
unsubB();
emitCacheInvalidation({ type: "library" }, "refresh", 2000);
equal(received.length, 1, "unsubscribed listener receives nothing");
clearCacheInvalidationListeners();
