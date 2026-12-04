export {};

import { parseRetryAfterMs, RateLimitCooldownError, RequestGuard } from "./requestGuard";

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

  const backoff1 = guard.recordRateLimit(null);
  const backoff2 = guard.recordRateLimit(null);
  check(backoff2 >= backoff1, "backoff grows across consecutive 429s");
  guard.recordSuccess();
  equal(guard.isRateLimited(), false, "recordSuccess clears rate limit");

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
}

await main();
