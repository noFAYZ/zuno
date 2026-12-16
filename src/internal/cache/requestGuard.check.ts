export {};

import {
  MAX_TIMEOUT_CHUNK_MS,
  parseRetryAfterMs,
  RateLimitCooldownError,
  RequestGuard,
} from "./requestGuard";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function main() {
  let fakeNow = 10_000;
  const guard = new RequestGuard({
    maxConcurrent: 2,
    maxBackgroundConcurrent: 1,
    baseBackoffMs: 5_000,
    maxBackoffMs: 60_000,
    now: () => fakeNow,
  });

  // In-flight deduplication: two callers share one task invocation.
  let callCount = 0;
  const d1 = deferred<string>();
  const p1 = guard.run("key:1", () => {
    callCount += 1;
    return d1.promise;
  });
  const p2 = guard.run("key:1", () => {
    callCount += 1;
    return Promise.resolve("should-not-run");
  });
  equal(callCount, 1, "deduped key only launches once");
  d1.resolve("ok");
  equal(JSON.stringify(await Promise.all([p1, p2])), JSON.stringify(["ok", "ok"]), "both callers resolve");

  // Background concurrency cap (1) + foreground jumps ahead of queued background tasks.
  const order: string[] = [];
  const bg1 = deferred<void>();
  const bg2 = deferred<void>();
  const fg = deferred<void>();

  const tBg1 = guard.run("bg:1", () => {
    order.push("bg:1");
    return bg1.promise;
  }, { priority: "background" });

  const tBg2 = guard.run("bg:2", () => {
    order.push("bg:2");
    return bg2.promise;
  }, { priority: "background" });

  const tFg = guard.run("fg:1", () => {
    order.push("fg:1");
    return fg.promise;
  }, { priority: "foreground" });

  equal(JSON.stringify(order), JSON.stringify(["bg:1", "fg:1"]), "bg:2 queued while foreground starts");
  equal(guard.getActiveCounts().queued, 1, "queued count is 1");

  fg.resolve();
  bg1.resolve();
  await Promise.all([tBg1, tFg]);
  equal(JSON.stringify(order), JSON.stringify(["bg:1", "fg:1", "bg:2"]), "bg:2 runs once slot frees");
  bg2.resolve();
  await tBg2;

  // Rate-limit Retry-After parsing and exponential backoff.
  equal(parseRetryAfterMs("12", fakeNow), 12_000, "Retry-After seconds parsed");
  const dRetry = guard.recordRateLimit("10");
  equal(dRetry, 10_000, "rate limit honors Retry-After");
  equal(guard.isRateLimited(), true, "rate-limited inside window");

  fakeNow += 10_000;
  equal(guard.isRateLimited(), false, "rate-limit expires");

  // Server Retry-After exceeding local maxBackoffMs (60s) must still be honored.
  const serverLongDelay = guard.recordRateLimit("300");
  equal(serverLongDelay, 300_000, "Retry-After above maxBackoffMs is not truncated");
  fakeNow += 300_000;
  guard.reset();

  const backoff1 = guard.recordRateLimit(null);
  const backoff2 = guard.recordRateLimit(null);
  check(backoff2 >= backoff1, "backoff grows across consecutive 429s");
  // Concurrent in-flight 2xx while still inside cooldown must NOT lift the cooldown.
  guard.recordSuccess();
  equal(guard.isRateLimited(), true, "concurrent recordSuccess does not clear active cooldown");
  // Once deadline passes, recordSuccess resets consecutive backoff count.
  fakeNow += backoff2;
  guard.recordSuccess();
  equal(guard.isRateLimited(), false, "cooldown ends after deadline");
  equal(guard.recordRateLimit(null), 5_000, "backoff resets to base after post-cooldown success");
  guard.reset();

  // Operation-level dedupe + transport-level schedule compose without deadlocking.
  let transportCalls = 0;
  const step1 = deferred<string>();
  const step2 = deferred<string>();
  const opA = guard.dedupe("op:playlist:PL1", async () => {
    const a = await guard.schedule(() => {
      transportCalls += 1;
      return step1.promise;
    });
    const b = await guard.schedule(() => {
      transportCalls += 1;
      return step2.promise;
    });
    return `${a}+${b}`;
  });
  const opB = guard.dedupe("op:playlist:PL1", () => Promise.resolve("never"));
  step1.resolve("p1");
  await Promise.resolve();
  step2.resolve("p2");
  equal(JSON.stringify(await Promise.all([opA, opB])), JSON.stringify(["p1+p2", "p1+p2"]), "dedupe + schedule compose cleanly");
  equal(transportCalls, 2, "transport ran twice across pages for one deduped operation");

  // Rate-limit cooldown blocks queued/new background work and defers queued foreground work.
  const active1 = deferred<void>();
  const active2 = deferred<void>();
  let bgRan = false;
  let fgRan = false;
  const slot1 = guard.schedule(() => active1.promise, { priority: "foreground" });
  const slot2 = guard.schedule(() => active2.promise, { priority: "foreground" });
  const queuedBg = guard.schedule(async () => {
    bgRan = true;
  }, { priority: "background" });
  const queuedFg = guard.schedule(async () => {
    fgRan = true;
  }, { priority: "foreground" });

  // Active slot 1 reports 429; queued background rejects immediately, queued foreground stays held.
  guard.recordRateLimit(8_000);
  let bgCooldownRejected = false;
  try {
    await queuedBg;
  } catch (error) {
    bgCooldownRejected = error instanceof RateLimitCooldownError;
  }
  equal(bgCooldownRejected, true, "queued background task rejected on 429 cooldown");
  equal(bgRan, false, "queued background task never dispatched");

  // Even after active slots free up, queued foreground task must NOT dispatch during cooldown.
  active1.resolve();
  active2.resolve();
  await Promise.all([slot1, slot2]);
  await Promise.resolve();
  equal(fgRan, false, "queued foreground task blocked during rate-limit cooldown");

  // New background requests also reject fast during cooldown.
  let newBgRejected = false;
  try {
    await guard.schedule(async () => {}, { priority: "background" });
  } catch (error) {
    newBgRejected = error instanceof RateLimitCooldownError;
  }
  equal(newBgRejected, true, "new background task rejected during cooldown");

  // Once cooldown expires, queued foreground task dispatches cleanly.
  fakeNow += 8_000;
  guard.flushCooldownIfReady();
  await queuedFg;
  equal(fgRan, true, "queued foreground task dispatches once cooldown expires");

  const cancellableGuard = new RequestGuard({ maxConcurrent: 1, maxBackgroundConcurrent: 1 });
  const heldSlot = deferred<void>();
  const activeRequest = cancellableGuard.schedule(() => heldSlot.promise);
  const controller = new AbortController();
  let cancelledTaskRan = false;
  const queuedRequest = cancellableGuard.schedule(async () => {
    cancelledTaskRan = true;
  }, { signal: controller.signal });
  const queuedRejected = queuedRequest.then(() => false, () => true);
  controller.abort();
  equal(await queuedRejected, true, "canceling a waiting request stops it immediately");
  equal(cancellableGuard.getActiveCounts().queued, 0, "The canceled request leaves the queue");
  heldSlot.resolve();
  await activeRequest;
  equal(cancelledTaskRan, false, "cancelled request does not start when a slot opens");

  // Cancelling a foreground request while waiting on rate-limit cooldown drops it immediately.
  guard.recordRateLimit(5_000);
  const cooldownController = new AbortController();
  let cooldownCancelledRan = false;
  const cooldownQueued = guard.schedule(async () => {
    cooldownCancelledRan = true;
  }, { priority: "foreground", signal: cooldownController.signal });
  const cooldownRejected = cooldownQueued.then(() => false, () => true);
  cooldownController.abort();
  equal(await cooldownRejected, true, "canceling a cooldown-waiting request rejects immediately");
  equal(guard.getActiveCounts().queued, 0, "canceled cooldown request leaves queue");
  fakeNow += 6_000;
  guard.flushCooldownIfReady();
  await Promise.resolve();
  equal(cooldownCancelledRan, false, "canceled cooldown request never dispatches after cooldown");

  // Overflow / multi-week Retry-After validation and chunked timer scheduling.
  equal(parseRetryAfterMs("9".repeat(400), fakeNow), null, "numeric overflow Retry-After returns null");
  const scheduledDelays: number[] = [];
  let timerCb: (() => void) | null = null;
  let chunkNow = 50_000;
  const chunkedGuard = new RequestGuard({
    now: () => chunkNow,
    setTimer(cb, delayMs) {
      scheduledDelays.push(delayMs);
      timerCb = cb;
      return scheduledDelays.length;
    },
    clearTimer() {
      timerCb = null;
    },
  });
  // 3,000,000 seconds (~34.7 days) exceeds 32-bit signed int32 max (~24.85 days).
  const multiWeekMs = chunkedGuard.recordRateLimit("3000000");
  equal(multiWeekMs, 3_000_000_000, "full 34.7d deadline recorded");
  let longFgRan = false;
  const longFg = chunkedGuard.schedule(async () => {
    longFgRan = true;
  }, { priority: "foreground" });
  equal(scheduledDelays[0], MAX_TIMEOUT_CHUNK_MS, "timer delay clamped to 32-bit int max");
  // Simulate first chunk firing -> re-arms remaining delay instead of running early.
  chunkNow += MAX_TIMEOUT_CHUNK_MS;
  timerCb!();
  equal(longFgRan, false, "task must not dispatch before full multi-week deadline");
  equal(scheduledDelays[1], 3_000_000_000 - MAX_TIMEOUT_CHUNK_MS, "remaining delay re-armed cleanly");
  chunkNow += scheduledDelays[1];
  timerCb!();
  await longFg;
  equal(longFgRan, true, "task dispatches once full deadline elapses");

  // Rate-limit subscriber notifications fire on recordRateLimit, recordSuccess, and on natural
  // cooldown expiry even when no requests are queued.
  let notifications = 0;
  const unsub = guard.subscribeRateLimit(() => {
    notifications += 1;
  });
  guard.recordRateLimit(2_000);
  equal(notifications, 1, "notifies listener when cooldown starts");
  fakeNow += 5_000;
  guard.recordSuccess();
  equal(notifications, 2, "notifies listener when cooldown clears");
  unsub();

  let unqueuedNow = 100_000;
  let unqueuedCb: (() => void) | null = null;
  const unqueuedDelays: number[] = [];
  const listenerOnlyGuard = new RequestGuard({
    now: () => unqueuedNow,
    setTimer(cb, delayMs) {
      unqueuedDelays.push(delayMs);
      unqueuedCb = cb;
      return unqueuedDelays.length;
    },
    clearTimer() {
      unqueuedCb = null;
    },
  });
  let expiryCount = 0;
  const unsubListenerOnly = listenerOnlyGuard.subscribeRateLimit(() => {
    expiryCount += 1;
  });
  listenerOnlyGuard.recordRateLimit(5_000);
  equal(unqueuedDelays.length, 1, "schedules expiry timer for listener even with empty queue");
  equal(expiryCount, 1, "notifies listener on cooldown start");
  unqueuedNow += 5_000;
  unqueuedCb!();
  equal(expiryCount, 2, "notifies listener when cooldown expires with empty queue");
  unsubListenerOnly();
}

await main();
